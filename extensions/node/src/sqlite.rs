//! Synchronous SQLite bindings. Handles and cursors remain on the VM thread.
use libsqlite3_sys as sql;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ffi::{CStr, CString, c_char},
    ptr,
    rc::{Rc, Weak},
};
use tuki_core::{
    bytes::Bytes,
    extension, op,
    values::{Array, Ctx, Error, FromJs, IntoJs, NativeObject, Object, Result, Value},
};

fn invalid(message: impl Into<String>) -> Error {
    Error::message(message).with_code("ERR_INVALID_STATE")
}
fn argument(message: impl Into<String>) -> Error {
    Error::type_error(message).with_code("ERR_INVALID_ARG_VALUE")
}
fn cstring(value: &str) -> Result<CString> {
    CString::new(value).map_err(|_| argument("SQLite strings must not contain NUL bytes"))
}
fn ctext(value: *const c_char) -> Option<String> {
    if value.is_null() {
        None
    } else {
        // SQLite owns this NUL-terminated string; copy it immediately.
        Some(
            unsafe { CStr::from_ptr(value) }
                .to_string_lossy()
                .into_owned(),
        )
    }
}
fn sqlite_error(ctx: Ctx<'_>, db: *mut sql::sqlite3, status: i32) -> Error {
    let (message, extended) = unsafe {
        if db.is_null() {
            (ctext(sql::sqlite3_errstr(status)), status)
        } else {
            (
                ctext(sql::sqlite3_errmsg(db)),
                sql::sqlite3_extended_errcode(db),
            )
        }
    };
    let error = Error::message(message.unwrap_or_else(|| "SQLite error".into()))
        .with_code("ERR_SQLITE_ERROR")
        .into_value(ctx);
    if let Some(object) = error.as_object() {
        let _ = object.define("errcode", extended);
        let _ = object.define(
            "errstr",
            ctext(unsafe { sql::sqlite3_errstr(status) }).unwrap_or_default(),
        );
    }
    Error::throw(error)
}
fn check(ctx: Ctx<'_>, db: *mut sql::sqlite3, status: i32) -> Result<()> {
    if status == sql::SQLITE_OK {
        Ok(())
    } else {
        Err(sqlite_error(ctx, db, status))
    }
}

struct Connection {
    raw: Cell<*mut sql::sqlite3>,
    statements: RefCell<Vec<Weak<Statement>>>,
    policy: tuki_core::permissions::PermissionsContainer,
    allow_extension: bool,
}
impl Connection {
    fn check_policy(&self) -> Result<()> {
        use tuki_core::permissions::PermissionKind;
        for kind in [PermissionKind::Read, PermissionKind::Write] {
            if !self.policy.allows_all(kind) {
                return Err(Error::message(format!(
                    "Requires {} access for SQLite",
                    kind.as_str()
                ))
                .with_code("ERR_ACCESS_DENIED"));
            }
        }
        if self.allow_extension && !self.policy.allows_all(PermissionKind::Ffi) {
            return Err(
                Error::message("Requires ffi access for SQLite extension loading")
                    .with_code("ERR_ACCESS_DENIED"),
            );
        }
        Ok(())
    }
    fn raw(&self) -> Result<*mut sql::sqlite3> {
        self.check_policy()?;
        let raw = self.raw.get();
        if raw.is_null() {
            Err(invalid("database is not open"))
        } else {
            Ok(raw)
        }
    }
    fn close(&self, ctx: Ctx<'_>) -> Result<()> {
        let db = self.raw.get();
        if db.is_null() {
            return Err(invalid("database is not open"));
        }
        for statement in self
            .statements
            .borrow_mut()
            .drain(..)
            .filter_map(|s| s.upgrade())
        {
            statement.finalize();
        }
        check(ctx, db, unsafe { sql::sqlite3_close(db) })?;
        self.raw.set(ptr::null_mut());
        Ok(())
    }
}
impl Drop for Connection {
    fn drop(&mut self) {
        let raw = self.raw.replace(ptr::null_mut());
        if !raw.is_null() {
            // Each live statement owns a strong reference to the connection.
            unsafe {
                sql::sqlite3_close(raw);
            }
        }
    }
}
struct Database {
    connection: Option<Rc<Connection>>,
    path: String,
    read_only: bool,
    foreign_keys: bool,
    double_quoted: bool,
    timeout: i32,
    allow_extension: bool,
    wal: bool,
}
impl Database {
    fn connection(&self) -> Result<Rc<Connection>> {
        self.connection
            .clone()
            .ok_or_else(|| invalid("database is not open"))
    }
    fn open(&mut self, ctx: Ctx<'_>) -> Result<()> {
        if self.connection.is_some() {
            return Err(invalid("database is already open"));
        }
        // SQL can open arbitrary files with ATTACH and VACUUM INTO, even for
        // :memory: databases. Until SQLite's authorizer is integrated, require
        // category-wide filesystem access for a connection.
        use tuki_core::permissions::{PermissionKind, check_category};
        check_category(ctx, PermissionKind::Read, "sqlite")?;
        check_category(ctx, PermissionKind::Write, "sqlite")?;
        if self.allow_extension {
            check_category(ctx, PermissionKind::Ffi, "sqlite.loadExtension")?;
        }
        let path = cstring(&self.path)?;
        let flags = (if self.read_only {
            sql::SQLITE_OPEN_READONLY
        } else {
            sql::SQLITE_OPEN_READWRITE | sql::SQLITE_OPEN_CREATE
        }) | sql::SQLITE_OPEN_FULLMUTEX;
        let mut raw = ptr::null_mut();
        let status = unsafe { sql::sqlite3_open_v2(path.as_ptr(), &mut raw, flags, ptr::null()) };
        if status != sql::SQLITE_OK {
            let error = sqlite_error(ctx, raw, status);
            if !raw.is_null() {
                unsafe {
                    sql::sqlite3_close(raw);
                }
            }
            return Err(error);
        }
        let connection = Rc::new(Connection {
            raw: Cell::new(raw),
            statements: RefCell::new(Vec::new()),
            policy: tuki_core::permissions::current(ctx)?,
            allow_extension: self.allow_extension,
        });
        unsafe {
            check(ctx, raw, sql::sqlite3_extended_result_codes(raw, 1))?;
            check(ctx, raw, sql::sqlite3_busy_timeout(raw, self.timeout))?;
            check(
                ctx,
                raw,
                sql::sqlite3_db_config(
                    raw,
                    sql::SQLITE_DBCONFIG_ENABLE_FKEY,
                    i32::from(self.foreign_keys),
                    ptr::null_mut::<i32>(),
                ),
            )?;
            check(
                ctx,
                raw,
                sql::sqlite3_db_config(
                    raw,
                    sql::SQLITE_DBCONFIG_DQS_DDL,
                    i32::from(self.double_quoted),
                    ptr::null_mut::<i32>(),
                ),
            )?;
            check(
                ctx,
                raw,
                sql::sqlite3_db_config(
                    raw,
                    sql::SQLITE_DBCONFIG_DQS_DML,
                    i32::from(self.double_quoted),
                    ptr::null_mut::<i32>(),
                ),
            )?;
            check(
                ctx,
                raw,
                sql::sqlite3_db_config(
                    raw,
                    sql::SQLITE_DBCONFIG_DEFENSIVE,
                    1_i32,
                    ptr::null_mut::<i32>(),
                ),
            )?;
            check(
                ctx,
                raw,
                sql::sqlite3_enable_load_extension(raw, i32::from(self.allow_extension)),
            )?;
        }
        if self.wal {
            enable_wal(ctx, raw)?;
        }
        self.connection = Some(connection);
        Ok(())
    }
}
// Read the pragma's result: SQLite can succeed without changing journal mode.
fn enable_wal(ctx: Ctx<'_>, db: *mut sql::sqlite3) -> Result<()> {
    let mut stmt = ptr::null_mut();
    let status = unsafe {
        sql::sqlite3_prepare_v3(
            db,
            c"PRAGMA journal_mode = WAL".as_ptr(),
            -1,
            0,
            &mut stmt,
            ptr::null_mut(),
        )
    };
    if status != sql::SQLITE_OK {
        let error = sqlite_error(ctx, db, status);
        if !stmt.is_null() {
            unsafe {
                sql::sqlite3_finalize(stmt);
            }
        }
        return Err(error);
    }
    let status = unsafe { sql::sqlite3_step(stmt) };
    let result = if status == sql::SQLITE_ROW {
        let mode = ctext(unsafe { sql::sqlite3_column_text(stmt, 0) }.cast());
        if mode.as_deref() == Some("wal") {
            Ok(())
        } else {
            Err(argument(format!(
                "Cannot enable WAL mode for this database (journal_mode is \"{}\").",
                mode.as_deref().unwrap_or("unknown")
            )))
        }
    } else {
        Err(sqlite_error(ctx, db, status))
    };
    let finalized = unsafe { sql::sqlite3_finalize(stmt) };
    result?;
    check(ctx, db, finalized)
}

struct Statement {
    db: Rc<Connection>,
    raw: Cell<*mut sql::sqlite3_stmt>,
    iterating: Cell<bool>,
}
impl Statement {
    fn raw(&self) -> Result<*mut sql::sqlite3_stmt> {
        self.db.raw()?;
        let raw = self.raw.get();
        if raw.is_null() {
            Err(invalid("statement has been finalized"))
        } else {
            Ok(raw)
        }
    }
    fn available(&self) -> Result<*mut sql::sqlite3_stmt> {
        let raw = self.raw()?;
        if self.iterating.get() {
            Err(invalid("statement is busy"))
        } else {
            Ok(raw)
        }
    }
    fn finalize(&self) {
        let raw = self.raw.replace(ptr::null_mut());
        self.iterating.set(false);
        if !raw.is_null() {
            unsafe {
                sql::sqlite3_finalize(raw);
            }
        }
    }
}
impl Drop for Statement {
    fn drop(&mut self) {
        self.finalize();
    }
}
struct Reset(*mut sql::sqlite3_stmt);
impl Drop for Reset {
    fn drop(&mut self) {
        unsafe {
            sql::sqlite3_reset(self.0);
        }
    }
}
struct Cursor {
    statement: Rc<Statement>,
    active: bool,
    bigints: bool,
    arrays: bool,
}
impl Cursor {
    fn finish(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        let raw = self.statement.raw.get();
        if !raw.is_null() {
            unsafe {
                sql::sqlite3_reset(raw);
            }
        }
        self.statement.iterating.set(false);
    }
}
impl Drop for Cursor {
    fn drop(&mut self) {
        self.finish();
    }
}

enum Bind {
    Null,
    Integer(i64),
    Number(f64),
    Text(String),
    Blob(Vec<u8>),
}
impl Bind {
    fn from_value<'js>(ctx: Ctx<'js>, value: Value<'js>) -> Result<Self> {
        if value.is_nullish() {
            return Ok(Self::Null);
        }
        if let Some(n) = value.as_number() {
            return Ok(Self::Number(n));
        }
        if let Some(b) = value.as_bool() {
            return Ok(Self::Integer(i64::from(b)));
        }
        if let Some(s) = value.as_string() {
            return Ok(Self::Text(s));
        }
        if let Some((negative, bytes)) = value.bigint_parts() {
            let significant = bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len());
            let bytes = &bytes[significant..];
            if bytes.len() > 8 {
                return Err(argument("BigInt value is too large to bind"));
            }
            let mut word = [0; 8];
            word[8 - bytes.len()..].copy_from_slice(bytes);
            let n = u64::from_be_bytes(word);
            if negative && n <= (1_u64 << 63) {
                return Ok(Self::Integer(n.wrapping_neg() as i64));
            }
            if !negative && n <= i64::MAX as u64 {
                return Ok(Self::Integer(n as i64));
            }
            return Err(argument("BigInt value is too large to bind"));
        }
        if value.is_object() {
            return Ok(Self::Blob(Bytes::from_js(ctx, value)?.0));
        }
        Err(
            Error::type_error("Provided value cannot be bound to SQLite")
                .with_code("ERR_INVALID_ARG_TYPE"),
        )
    }
    fn apply(&self, stmt: *mut sql::sqlite3_stmt, index: i32) -> i32 {
        // SQLITE_TRANSIENT copies text and blob data before the call returns.
        unsafe {
            match self {
                Self::Null => sql::sqlite3_bind_null(stmt, index),
                Self::Integer(n) => sql::sqlite3_bind_int64(stmt, index, *n),
                Self::Number(n) => sql::sqlite3_bind_double(stmt, index, *n),
                Self::Text(s) => sql::sqlite3_bind_text64(
                    stmt,
                    index,
                    s.as_ptr().cast(),
                    s.len() as u64,
                    sql::SQLITE_TRANSIENT(),
                    sql::SQLITE_UTF8 as u8,
                ),
                Self::Blob(b) => sql::sqlite3_bind_blob64(
                    stmt,
                    index,
                    b.as_ptr().cast(),
                    b.len() as u64,
                    sql::SQLITE_TRANSIENT(),
                ),
            }
        }
    }
}

fn bind_values<'js>(ctx: Ctx<'js>, values: &Object<'js>) -> Result<Vec<Bind>> {
    let length =
        u32::try_from(Array::length(values)?).map_err(|_| argument("Too many SQL parameters"))?;
    (0..length)
        .map(|i| Bind::from_value(ctx, values.get_index(i)?))
        .collect()
}

#[allow(clippy::too_many_arguments)] // Mirrors the private JavaScript call.
fn bind(
    ctx: Ctx<'_>,
    statement: &Statement,
    names: &[String],
    named: &[Bind],
    positional: &[Bind],
    bare: bool,
    unknown: bool,
    tagged: bool,
) -> Result<*mut sql::sqlite3_stmt> {
    let stmt = statement.available()?;
    let db = statement.db.raw()?;
    let count = unsafe { sql::sqlite3_bind_parameter_count(stmt) };
    let parameters: Vec<_> = (1..=count)
        .map(|i| ctext(unsafe { sql::sqlite3_bind_parameter_name(stmt, i) }))
        .collect();
    if tagged && (count as usize != positional.len() || parameters.iter().any(Option::is_some)) {
        return Err(argument(
            "sql templates cannot contain additional SQL parameters",
        ));
    }
    let mut bare_names = HashMap::new();
    if bare && !names.is_empty() {
        for (i, name) in parameters.iter().enumerate() {
            if let Some(name) = name
                && let Some(key) = name.get(1..)
                && bare_names.insert(key, i as i32 + 1).is_some()
            {
                return Err(invalid(format!("Ambiguous bare named parameter '{key}'")));
            }
        }
    }
    check(ctx, db, unsafe { sql::sqlite3_clear_bindings(stmt) })?;
    for (name, value) in names.iter().zip(named) {
        let name_c = cstring(name)?;
        let mut index = unsafe { sql::sqlite3_bind_parameter_index(stmt, name_c.as_ptr()) };
        if index == 0 && bare {
            index = *bare_names.get(name.as_str()).unwrap_or(&0);
        }
        if index == 0 {
            if unknown {
                continue;
            }
            return Err(invalid(format!("Unknown named parameter '{name}'")));
        }
        check(ctx, db, value.apply(stmt, index))?;
    }
    let mut index = 1;
    for value in positional {
        while index <= count
            && parameters[(index - 1) as usize]
                .as_ref()
                .is_some_and(|name| !name.starts_with('?'))
        {
            index += 1;
        }
        check(ctx, db, value.apply(stmt, index))?;
        index += 1;
    }
    Ok(stmt)
}

fn int_value<'js>(ctx: Ctx<'js>, n: i64, bigints: bool) -> Result<Value<'js>> {
    if bigints {
        return Ok(ctx.bigint(n < 0, &n.unsigned_abs().to_be_bytes()));
    }
    if n.unsigned_abs() > 9_007_199_254_740_991 {
        return Err(
            Error::range_error("SQLite integer is outside the safe integer range")
                .with_code("ERR_OUT_OF_RANGE"),
        );
    }
    Ok(ctx.number(n as f64))
}

fn column<'js>(
    ctx: Ctx<'js>,
    stmt: *mut sql::sqlite3_stmt,
    index: i32,
    bigints: bool,
) -> Result<Value<'js>> {
    // Column pointers are only valid until the next step/reset. Copy into owned
    // memory before allocating JS values. A zero-length value may have a null pointer.
    unsafe {
        match sql::sqlite3_column_type(stmt, index) {
            sql::SQLITE_INTEGER => int_value(ctx, sql::sqlite3_column_int64(stmt, index), bigints),
            sql::SQLITE_FLOAT => Ok(ctx.number(sql::sqlite3_column_double(stmt, index))),
            sql::SQLITE_TEXT => {
                let ptr = sql::sqlite3_column_text(stmt, index);
                let len = sql::sqlite3_column_bytes(stmt, index) as usize;
                if ptr.is_null() && len != 0 {
                    return Err(Error::message("SQLite text allocation failed"));
                }
                let text = if len == 0 {
                    String::new()
                } else {
                    String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len)).into_owned()
                };
                Ok(ctx.string(&text))
            }
            sql::SQLITE_BLOB => {
                let ptr = sql::sqlite3_column_blob(stmt, index);
                let len = sql::sqlite3_column_bytes(stmt, index) as usize;
                if ptr.is_null() && len != 0 {
                    return Err(Error::message("SQLite blob allocation failed"));
                }
                let data = if len == 0 {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(ptr.cast::<u8>(), len).to_vec()
                };
                Bytes(data).into_js(ctx)
            }
            _ => Ok(ctx.null()),
        }
    }
}
fn row<'js>(
    ctx: Ctx<'js>,
    stmt: *mut sql::sqlite3_stmt,
    bigints: bool,
    arrays: bool,
) -> Result<Value<'js>> {
    let count = unsafe { sql::sqlite3_column_count(stmt) };
    if arrays {
        let values = (0..count)
            .map(|i| column(ctx, stmt, i, bigints))
            .collect::<Result<Vec<_>>>()?;
        return values.into_js(ctx);
    }
    let object = Object::new_null_prototype(ctx)?;
    for index in 0..count {
        let name = ctext(unsafe { sql::sqlite3_column_name(stmt, index) })
            .ok_or_else(|| Error::message("SQLite column name unavailable"))?;
        object.define(&name, column(ctx, stmt, index, bigints)?)?;
    }
    Ok(object.as_value())
}

#[allow(clippy::too_many_arguments)] // Mirrors the private JavaScript call.
#[op]
fn sqlite_create<'js>(
    ctx: Ctx<'js>,
    path: String,
    open: bool,
    read_only: bool,
    foreign_keys: bool,
    double_quoted: bool,
    timeout: i32,
    allow_extension: bool,
    wal: bool,
) -> Result<NativeObject<'js, Database>> {
    if read_only && wal {
        return Err(argument(
            "The \"options.wal\" option cannot be true when \"options.readOnly\" is true.",
        ));
    }
    let mut db = Database {
        connection: None,
        path,
        read_only,
        foreign_keys,
        double_quoted,
        timeout,
        allow_extension,
        wal,
    };
    if open {
        db.open(ctx)?;
    }
    NativeObject::new(ctx, db)
}
#[op]
fn sqlite_open(ctx: Ctx<'_>, db: NativeObject<'_, Database>) -> Result<()> {
    db.borrow_mut()?.open(ctx)
}
#[op]
fn sqlite_close(ctx: Ctx<'_>, db: NativeObject<'_, Database>) -> Result<()> {
    let mut db = db.borrow_mut()?;
    db.connection()?.close(ctx)?;
    db.connection = None;
    Ok(())
}
#[op]
fn sqlite_is_open(db: NativeObject<'_, Database>) -> Result<bool> {
    Ok(db.borrow()?.connection.is_some())
}
#[op]
fn sqlite_is_transaction(db: NativeObject<'_, Database>) -> Result<bool> {
    let db = db.borrow()?;
    Ok(db
        .connection
        .as_ref()
        .is_some_and(|c| unsafe { sql::sqlite3_get_autocommit(c.raw.get()) == 0 }))
}
#[op]
fn sqlite_exec(ctx: Ctx<'_>, db: NativeObject<'_, Database>, source: String) -> Result<()> {
    let connection = db.borrow()?.connection()?;
    let raw = connection.raw()?;
    let source = cstring(&source)?;
    check(ctx, raw, unsafe {
        sql::sqlite3_exec(raw, source.as_ptr(), None, ptr::null_mut(), ptr::null_mut())
    })
}
#[op]
fn sqlite_location<'js>(
    ctx: Ctx<'js>,
    db: NativeObject<'js, Database>,
    name: String,
) -> Result<Value<'js>> {
    let raw = db.borrow()?.connection()?.raw()?;
    let name = cstring(&name)?;
    let location = ctext(unsafe { sql::sqlite3_db_filename(raw, name.as_ptr()) });
    Ok(location
        .filter(|s| !s.is_empty())
        .map_or_else(|| ctx.null(), |s| ctx.string(&s)))
}
#[op]
fn sqlite_enable_extension(
    ctx: Ctx<'_>,
    db: NativeObject<'_, Database>,
    enabled: bool,
) -> Result<()> {
    let db = db.borrow()?;
    if enabled && !db.allow_extension {
        return Err(invalid("Extension loading is not allowed"));
    }
    let raw = db.connection()?.raw()?;
    check(ctx, raw, unsafe {
        sql::sqlite3_enable_load_extension(raw, i32::from(enabled))
    })
}
#[op(permissions(ffi))]
fn sqlite_load_extension(ctx: Ctx<'_>, db: NativeObject<'_, Database>, path: String) -> Result<()> {
    let db = db.borrow()?;
    if !db.allow_extension {
        return Err(invalid("Extension loading is not allowed"));
    }
    let raw = db.connection()?.raw()?;
    let path = cstring(&path)?;
    let mut error = ptr::null_mut();
    let status =
        unsafe { sql::sqlite3_load_extension(raw, path.as_ptr(), ptr::null(), &mut error) };
    if !error.is_null() {
        let message = ctext(error).unwrap_or_default();
        unsafe {
            sql::sqlite3_free(error.cast());
        }
        if status != sql::SQLITE_OK {
            return Err(Error::message(message).with_code("ERR_SQLITE_ERROR"));
        }
    }
    check(ctx, raw, status)
}
#[op]
fn sqlite_defensive(ctx: Ctx<'_>, db: NativeObject<'_, Database>, enabled: bool) -> Result<()> {
    let raw = db.borrow()?.connection()?.raw()?;
    check(ctx, raw, unsafe {
        sql::sqlite3_db_config(
            raw,
            sql::SQLITE_DBCONFIG_DEFENSIVE,
            i32::from(enabled),
            ptr::null_mut::<i32>(),
        )
    })
}
#[op]
fn sqlite_prepare<'js>(
    ctx: Ctx<'js>,
    db: NativeObject<'js, Database>,
    source: String,
    tagged: bool,
) -> Result<NativeObject<'js, Rc<Statement>>> {
    let connection = db.borrow()?.connection()?;
    let raw = connection.raw()?;
    let source = cstring(&source)?;
    let mut stmt = ptr::null_mut();
    let mut tail = ptr::null();
    let status =
        unsafe { sql::sqlite3_prepare_v3(raw, source.as_ptr(), -1, 0, &mut stmt, &mut tail) };
    check(ctx, raw, status)?;
    if stmt.is_null() {
        return Err(argument("SQL does not contain a statement"));
    }
    let statement = Rc::new(Statement {
        db: connection.clone(),
        raw: Cell::new(stmt),
        iterating: Cell::new(false),
    });
    if tagged {
        // A tag describes one statement. Reject trailing SQL rather than silently
        // discarding it; SQLite parses comments and whitespace in the tail.
        let mut extra = ptr::null_mut();
        let status =
            unsafe { sql::sqlite3_prepare_v3(raw, tail, -1, 0, &mut extra, ptr::null_mut()) };
        if !extra.is_null() {
            unsafe {
                sql::sqlite3_finalize(extra);
            }
            return Err(argument("sql templates must contain exactly one statement"));
        }
        check(ctx, raw, status)?;
    }
    let mut statements = connection.statements.borrow_mut();
    statements.retain(|s| s.strong_count() != 0);
    statements.push(Rc::downgrade(&statement));
    NativeObject::new(ctx, statement)
}
#[op]
fn sqlite_statement_close(statement: NativeObject<'_, Rc<Statement>>) -> Result<()> {
    let statement = statement.borrow()?;
    statement.available()?;
    statement.finalize();
    Ok(())
}
#[op]
fn sqlite_statement_sql(
    statement: NativeObject<'_, Rc<Statement>>,
    expanded: bool,
) -> Result<String> {
    let statement = statement.borrow()?;
    let raw = statement.raw()?;
    if expanded {
        let text = unsafe { sql::sqlite3_expanded_sql(raw) };
        let result = ctext(text).ok_or_else(|| Error::message("Cannot expand SQL"));
        unsafe {
            sql::sqlite3_free(text.cast());
        }
        result
    } else {
        ctext(unsafe { sql::sqlite3_sql(raw) })
            .ok_or_else(|| invalid("statement has been finalized"))
    }
}
#[op]
fn sqlite_columns<'js>(
    ctx: Ctx<'js>,
    statement: NativeObject<'js, Rc<Statement>>,
) -> Result<Vec<Value<'js>>> {
    let raw = statement.borrow()?.raw()?;
    let mut columns = Vec::new();
    for i in 0..unsafe { sql::sqlite3_column_count(raw) } {
        let column = Object::new(ctx)?;
        let fields = unsafe {
            [
                ("name", sql::sqlite3_column_name(raw, i)),
                ("column", sql::sqlite3_column_origin_name(raw, i)),
                ("table", sql::sqlite3_column_table_name(raw, i)),
                ("database", sql::sqlite3_column_database_name(raw, i)),
                ("type", sql::sqlite3_column_decltype(raw, i)),
            ]
        };
        for (key, text) in fields {
            column.define(
                key,
                ctext(text).map_or_else(|| ctx.null(), |s| ctx.string(&s)),
            )?;
        }
        columns.push(column.as_value());
    }
    Ok(columns)
}
#[allow(clippy::too_many_arguments)] // Mirrors the private JavaScript call.
#[op]
fn sqlite_execute<'js>(
    ctx: Ctx<'js>,
    statement: NativeObject<'js, Rc<Statement>>,
    names: Vec<String>,
    named: Object<'js>,
    positional: Object<'js>,
    bare: bool,
    unknown: bool,
    tagged: bool,
    bigints: bool,
    arrays: bool,
    mode: i32,
) -> Result<Value<'js>> {
    // Convert all JavaScript arguments before touching a statement pointer.
    let named = bind_values(ctx, &named)?;
    let positional = bind_values(ctx, &positional)?;
    if names.len() != named.len() {
        return Err(argument("Invalid named parameters"));
    }
    let statement = statement.borrow()?.clone();
    let raw = bind(
        ctx,
        &statement,
        &names,
        &named,
        &positional,
        bare,
        unknown,
        tagged,
    )?;
    let _reset = Reset(raw);
    let db = statement.db.raw()?;
    let mut rows = Vec::new();
    loop {
        match unsafe { sql::sqlite3_step(raw) } {
            sql::SQLITE_ROW if mode == 1 => return row(ctx, raw, bigints, arrays),
            sql::SQLITE_ROW if mode == 0 => rows.push(row(ctx, raw, bigints, arrays)?),
            sql::SQLITE_ROW => {}
            sql::SQLITE_DONE => break,
            status => return Err(sqlite_error(ctx, db, status)),
        }
    }
    match mode {
        0 => rows.into_js(ctx),
        1 => Ok(ctx.undefined()),
        _ => {
            let result = Object::new(ctx)?;
            result.define(
                "changes",
                int_value(ctx, unsafe { sql::sqlite3_changes64(db) }, bigints)?,
            )?;
            result.define(
                "lastInsertRowid",
                int_value(ctx, unsafe { sql::sqlite3_last_insert_rowid(db) }, bigints)?,
            )?;
            Ok(result.as_value())
        }
    }
}
#[allow(clippy::too_many_arguments)] // Mirrors the private JavaScript call.
#[op]
fn sqlite_iterate<'js>(
    ctx: Ctx<'js>,
    statement: NativeObject<'js, Rc<Statement>>,
    names: Vec<String>,
    named: Object<'js>,
    positional: Object<'js>,
    bare: bool,
    unknown: bool,
    tagged: bool,
    bigints: bool,
    arrays: bool,
) -> Result<NativeObject<'js, Cursor>> {
    let named = bind_values(ctx, &named)?;
    let positional = bind_values(ctx, &positional)?;
    if names.len() != named.len() {
        return Err(argument("Invalid named parameters"));
    }
    let statement = statement.borrow()?.clone();
    bind(
        ctx,
        &statement,
        &names,
        &named,
        &positional,
        bare,
        unknown,
        tagged,
    )?;
    statement.iterating.set(true);
    NativeObject::new(
        ctx,
        Cursor {
            statement,
            active: true,
            bigints,
            arrays,
        },
    )
}
#[op]
fn sqlite_next<'js>(ctx: Ctx<'js>, cursor: NativeObject<'js, Cursor>) -> Result<Value<'js>> {
    let mut cursor = cursor.borrow_mut()?;
    if !cursor.active {
        return Ok(ctx.undefined());
    }
    let raw = cursor.statement.raw()?;
    let result = match unsafe { sql::sqlite3_step(raw) } {
        sql::SQLITE_ROW => row(ctx, raw, cursor.bigints, cursor.arrays),
        sql::SQLITE_DONE => Ok(ctx.undefined()),
        status => Err(sqlite_error(ctx, cursor.statement.db.raw()?, status)),
    };
    if result.as_ref().map_or(true, Value::is_undefined) {
        cursor.finish();
    }
    result
}
#[op]
fn sqlite_iterator_close(cursor: NativeObject<'_, Cursor>) -> Result<()> {
    cursor.borrow_mut()?.finish();
    Ok(())
}
extension! {
    name = "node-sqlite",
    dependencies = ["node", "encoding"],
    ops = [sqlite_create, sqlite_open, sqlite_close, sqlite_is_open, sqlite_is_transaction,
        sqlite_exec, sqlite_location, sqlite_enable_extension, sqlite_load_extension, sqlite_defensive,
        sqlite_prepare, sqlite_statement_close, sqlite_statement_sql, sqlite_columns,
        sqlite_execute, sqlite_iterate, sqlite_next, sqlite_iterator_close],
    modules = {
        tuki {
            Private "node-sqlite/storage" => ts("sqlite/storage.ts"),
            Private "node-sqlite/storage-bootstrap" => ts("sqlite/storage_bootstrap.ts"),
        }
        node { Strict "sqlite" => ts("sqlite/mod.ts"), }
    },
    bootstrap = ["tuki:node-sqlite/storage-bootstrap"],
}
