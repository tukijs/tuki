//! Source maps and structured stack frames.
//!
//! LibJS records a traceback when an error is created. Tuki reads those saved frames
//! through `ErrorData`, converts their positions to the UTF-16 columns that source maps
//! and V8-style CallSites use, and maps them back to the original source. Formatting
//! lives in the `tuki:core/stack` built-in.

use std::{
    cell::{Cell, OnceCell, RefCell},
    collections::HashMap,
    ops::{ControlFlow, Range},
    rc::Rc,
};

use base64::{
    Engine,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use libjs_sys::libjs_rust::api::{self, ErrorDataCell, Gc};
use oxc_sourcemap::SourceMap;
use tuki_url_native::Url;

use crate::{
    module_loader::identity,
    runtime::host,
    values::{Array, Ctx, Object, Result, Value},
};

struct PreparedMap {
    map: SourceMap<'static>,
    lines: HashMap<u32, Range<u32>>,
}

impl PreparedMap {
    fn new(map: SourceMap<'static>) -> Self {
        let mut lines: HashMap<u32, Range<u32>> = HashMap::new();

        // Oxc stores tokens in generated position order. Cache ranges rather
        // than copying the token array or retaining a self-referential lookup table.
        for (index, token) in map.get_tokens().enumerate() {
            let index = index as u32;

            lines
                .entry(token.get_dst_line())
                .and_modify(|range| range.end = index + 1)
                .or_insert(index..index + 1);
        }

        Self { map, lines }
    }

    /// Look up a zero-based generated line and UTF-16 column.
    fn lookup(&self, line: u32, column: u32) -> Option<(&str, u32, u32)> {
        let range = self.lines.get(&line)?;
        let mut lower = range.start;
        let mut upper = range.end;

        while lower < upper {
            let middle = lower + (upper - lower) / 2;

            if self.map.get_token(middle)?.get_dst_col() <= column {
                lower = middle + 1;
            } else {
                upper = middle;
            }
        }

        if lower == range.start {
            return None;
        }

        let token = self.map.get_token(lower - 1)?;
        let source = self.map.get_source(token.get_source_id()?)?;

        Some((source, token.get_src_line(), token.get_src_col()))
    }
}

enum MapRecord {
    // Built-in maps remain encoded until a stack actually visits that module.
    Embedded {
        json: &'static str,
        prepared: OnceCell<Option<PreparedMap>>,
    },
    // Maps that Tuki produced while transpiling TypeScript.
    Runtime {
        id: u32,
        map: PreparedMap,
    },
    // Maps that a `sourceMappingURL` comment links to.
    External {
        id: u32,
        map: ExternalMap,
    },
}

impl MapRecord {
    fn prepared(&self, identity: &str, support: SourceMapSupport) -> Option<&PreparedMap> {
        match self {
            Self::Runtime { map, .. } => Some(map),
            Self::Embedded { json, prepared } => prepared
                .get_or_init(|| {
                    let map = SourceMap::from_json_string(json).ok()?.into_owned();

                    Some(PreparedMap::new(map))
                })
                .as_ref(),
            Self::External { map, .. } if support.enabled => {
                map.decoded(identity)?.prepared.as_ref()
            }
            Self::External { .. } => None,
        }
    }
}

struct DecodedMap {
    // The payload with absolute `sources`, as `findSourceMap()` exposes it.
    json: String,
    prepared: Option<PreparedMap>,
}

/// A linked source map. It is read and decoded the first time a stack or
/// `findSourceMap()` needs it.
struct ExternalMap {
    url: String,
    vfs: Option<std::sync::Arc<crate::vfs::Vfs>>,
    line_lengths: Vec<u32>,
    decoded: OnceCell<Option<DecodedMap>>,
}

impl ExternalMap {
    fn decoded(&self, identity: &str) -> Option<&DecodedMap> {
        self.decoded
            .get_or_init(|| {
                let json = linked_map_json(self.vfs.as_deref(), identity, &self.url)?;
                let prepared = SourceMap::from_json_string(&json)
                    .ok()
                    .map(|map| PreparedMap::new(map.into_owned()));

                Some(DecodedMap { json, prepared })
            })
            .as_ref()
    }
}

/// Which source maps Tuki applies, as `module.setSourceMapsSupport()` configures them.
/// TypeScript maps that Tuki creates itself always apply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SourceMapSupport {
    /// Whether modules compiled from now on record their `sourceMappingURL`, and whether
    /// recorded maps apply to stack traces.
    pub enabled: bool,
    /// Whether modules under `node_modules` record their maps too.
    pub node_modules: bool,
    /// Recorded for `module.getSourceMapsSupport()`. Code from `eval()` and
    /// `new Function()` is never source mapped.
    pub generated_code: bool,
}

impl Default for SourceMapSupport {
    fn default() -> Self {
        Self {
            enabled: true,
            node_modules: false,
            generated_code: false,
        }
    }
}

const KEY: &str = "sourceMappingURL=";

fn is_js_whitespace(character: char) -> bool {
    (character.is_whitespace() && character != '\u{85}') || character == '\u{feff}'
}

/// The URL of the last `//# sourceMappingURL=` or `/*# sourceMappingURL=` comment, as
/// Node's `/\/[*/]#\s+sourceMappingURL=([^\s]+)/g` finds it.
fn source_mapping_url(source: &str) -> Option<&str> {
    let mut end = source.len();

    while let Some(index) = source[..end].rfind(KEY) {
        end = index;

        let before = source[..index].trim_end_matches(is_js_whitespace);
        let url = &source[index + KEY.len()..];
        let url = &url[..url.find(is_js_whitespace).unwrap_or(url.len())];

        if before.len() < index
            && (before.ends_with("//#") || before.ends_with("/*#"))
            && !url.is_empty()
        {
            return Some(url);
        }
    }

    None
}

/// Lengths of each line in UTF-16 code units, as Node reports them in
/// `SourceMap.prototype.lineLengths`.
fn line_lengths(source: &str) -> Vec<u32> {
    source
        .split(['\n', '\u{2028}', '\u{2029}'])
        .map(|line| line.encode_utf16().count() as u32)
        .collect()
}

fn is_under_node_modules(identity: &str) -> bool {
    identity.contains("/node_modules/")
}

/// Read the map that `url` links to from the module at `identity`. Like Node, only
/// `data:` URLs and relative file references are supported.
fn linked_map_json(vfs: Option<&crate::vfs::Vfs>, identity: &str, url: &str) -> Option<String> {
    if let Ok(absolute) = Url::parse(url, None) {
        if absolute.protocol() != "data:" {
            return None;
        }

        let data = data_url_json(absolute.pathname())?;

        return absolute_sources(identity, &data);
    }

    let map_url = Url::parse(url, Some(identity)).ok()?;
    let path = identity::file_path(map_url.as_str()).ok()?;
    let data = crate::vfs::read_to_string(vfs, &path).ok()?;

    absolute_sources(map_url.as_str(), &data)
}

fn data_url_json(path: &str) -> Option<String> {
    let (format, data) = path.split_once(',')?;
    let mut parameters = format.split(';');

    if parameters.next() != Some("application/json") {
        return None;
    }

    if format.rsplit(';').next() != Some("base64") {
        return Some(data.to_owned());
    }

    // Buffer.from(data, 'base64') accepts missing padding.
    let engine = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let bytes = engine.decode(data).ok()?;

    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Resolve `sourceRoot` and every source against `base`, as Node's `sourcesToAbsolute`
/// does. Index maps have no `sources`, so they are not supported, as in Node.
fn absolute_sources(base: &str, data: &str) -> Option<String> {
    let mut payload: serde_json::Value = serde_json::from_str(data).ok()?;
    let object = payload.as_object_mut()?;
    let root = match object.get("sourceRoot") {
        Some(serde_json::Value::String(root)) => root.clone(),
        _ => String::new(),
    };
    let sources = object.get_mut("sources")?.as_array_mut()?;

    for source in sources {
        let Some(text) = source.as_str() else {
            continue;
        };
        let joined = format!("{root}{text}");
        let absolute = std::path::Path::new(&joined).is_absolute()
            || joined.starts_with('/')
            || (cfg!(windows) && joined.starts_with('\\'));
        let url = if absolute {
            identity::file_url(std::path::Path::new(&joined)).ok()?
        } else {
            Url::parse(&joined, Some(base)).ok()?
        };

        *source = serde_json::Value::String(url.as_str().to_owned());
    }

    object.insert(
        "sourceRoot".into(),
        serde_json::Value::String(String::new()),
    );

    serde_json::to_string(&payload).ok()
}

/// One-based code point columns of the characters outside the Basic Multilingual Plane,
/// by one-based line. LibJS counts columns in code points, while source maps and CallSites
/// count UTF-16 code units, so only these characters make the two differ.
#[derive(Default)]
struct AstralColumns(HashMap<u32, Vec<u32>>);

impl AstralColumns {
    fn scan(source: &str) -> Option<Self> {
        // Only four-byte UTF-8 sequences encode astral characters.
        if !source.bytes().any(|byte| byte >= 0xF0) {
            return None;
        }

        let mut lines: HashMap<u32, Vec<u32>> = HashMap::new();

        for (index, text) in source.split('\n').enumerate() {
            if !text.bytes().any(|byte| byte >= 0xF0) {
                continue;
            }

            let columns = text
                .chars()
                .enumerate()
                .filter(|(_, character)| character.len_utf16() == 2)
                .map(|(column, _)| column as u32 + 1)
                .collect();

            lines.insert(index as u32 + 1, columns);
        }

        Some(Self(lines))
    }

    fn utf16_column(&self, line: u32, column: u32) -> u32 {
        let Some(columns) = self.0.get(&line) else {
            return column;
        };

        column + columns.partition_point(|astral| *astral < column) as u32
    }
}

#[derive(Default)]
pub(crate) struct SourceMapState {
    maps: RefCell<HashMap<String, MapRecord>>,
    // CommonJS sources share their first line with the wrapper header.
    first_line_offsets: RefCell<HashMap<String, u32>>,
    astral_columns: RefCell<HashMap<String, AstralColumns>>,
    support: Cell<SourceMapSupport>,
    next_id: Cell<u32>,
}

/// A saved frame with a UTF-16, one-based position.
struct Frame {
    file: Option<String>,
    name: Option<String>,
    position: Option<(u32, u32)>,
}

/// The name LibJS gives the async function that runs the body of a module with
/// top-level await. Saved frames keep only names, so this is the only way to show that
/// frame as module code, as other frames of module code are shown.
const TOP_LEVEL_AWAIT_WRAPPER: &str = "module code with top-level await";

impl SourceMapState {
    fn frame(&self, function_name: &str, filename: &str, line: u32, column: u32) -> Frame {
        let name = (!function_name.is_empty() && function_name != TOP_LEVEL_AWAIT_WRAPPER)
            .then(|| function_name.to_owned());

        if filename.is_empty() {
            return Frame {
                file: None,
                name,
                position: None,
            };
        }

        let position = (line > 0 && column > 0).then(|| {
            let column = self
                .astral_columns
                .borrow()
                .get(filename)
                .map_or(column, |columns| columns.utf16_column(line, column));

            match self.first_line_offsets.borrow().get(filename) {
                Some(offset) if line == 1 => (line, column.saturating_sub(*offset).max(1)),
                _ => (line, column),
            }
        });

        Frame {
            file: Some(filename.to_owned()),
            name,
            position,
        }
    }

    fn map(&self, file: &str, line: u32, column: u32) -> Option<(String, u32, u32)> {
        let maps = self.maps.borrow();
        let record = maps.get(file)?;
        let (source, line, column) = record
            .prepared(file, self.support.get())?
            .lookup(line - 1, column - 1)?;

        Some((source.to_owned(), line + 1, column + 1))
    }

    fn next_id(&self) -> u32 {
        let id = self.next_id.get().wrapping_add(1);

        self.next_id.set(id);

        id
    }
}

/// Registration entrypoints for the current runtime's source maps.
pub struct SourceMaps;

impl SourceMaps {
    pub fn register(ctx: Ctx<'_>, identity: &str, map: SourceMap<'static>) -> Result<()> {
        let state = host::source_maps(ctx)?;
        let record = MapRecord::Runtime {
            id: state.next_id(),
            map: PreparedMap::new(map),
        };

        state.maps.borrow_mut().insert(identity.into(), record);

        Ok(())
    }

    pub fn register_builtin(ctx: Ctx<'_>, identity: &str, json: &'static str) -> Result<()> {
        host::source_maps(ctx)?
            .maps
            .borrow_mut()
            .entry(identity.into())
            .or_insert_with(|| MapRecord::Embedded {
                json,
                prepared: OnceCell::new(),
            });

        Ok(())
    }

    /// Record that `identity` was compiled after `columns` ASCII characters of wrapper
    /// code on its first line, so reported first-line columns refer to the original source.
    pub(crate) fn register_first_line_offset(
        ctx: Ctx<'_>,
        identity: &str,
        columns: u32,
    ) -> Result<()> {
        host::source_maps(ctx)?
            .first_line_offsets
            .borrow_mut()
            .insert(identity.into(), columns);

        Ok(())
    }

    /// Record the generated text LibJS compiles for `identity`, for column conversion.
    pub(crate) fn register_source(ctx: Ctx<'_>, identity: &str, javascript: &str) -> Result<()> {
        let state = host::source_maps(ctx)?;
        let mut astral_columns = state.astral_columns.borrow_mut();

        match AstralColumns::scan(javascript) {
            Some(columns) => astral_columns.insert(identity.into(), columns),
            None => astral_columns.remove(identity),
        };

        Ok(())
    }

    /// Record the map that a `sourceMappingURL` comment in `content`, the text of a file
    /// module, links to. The map is read only when it is needed. A TypeScript map that
    /// Tuki created for the module takes precedence.
    pub(crate) fn register_linked_map(ctx: Ctx<'_>, identity: &str, content: &str) -> Result<()> {
        let state = host::source_maps(ctx)?;
        let support = state.support.get();
        let mut maps = state.maps.borrow_mut();

        if matches!(
            maps.get(identity),
            Some(MapRecord::Runtime { .. } | MapRecord::Embedded { .. })
        ) {
            return Ok(());
        }

        let applies = support.enabled
            && identity::is_file_url(identity)
            && (support.node_modules || !is_under_node_modules(identity));

        match source_mapping_url(content).filter(|_| applies) {
            Some(url) => {
                let map = ExternalMap {
                    url: url.to_owned(),
                    vfs: crate::vfs::current(ctx)?,
                    line_lengths: line_lengths(content),
                    decoded: OnceCell::new(),
                };

                maps.insert(
                    identity.into(),
                    MapRecord::External {
                        id: state.next_id(),
                        map,
                    },
                );
            }
            None => {
                maps.remove(identity);
            }
        }

        Ok(())
    }

    pub fn support(ctx: Ctx<'_>) -> Result<SourceMapSupport> {
        Ok(host::source_maps(ctx)?.support.get())
    }

    pub fn set_support(ctx: Ctx<'_>, support: SourceMapSupport) -> Result<()> {
        host::source_maps(ctx)?.support.set(support);

        Ok(())
    }
}

/// The id of the map that `findSourceMap()` returns for a module URL. A new id means the
/// module was compiled again with a different map.
pub(crate) fn public_map_id(ctx: Ctx<'_>, url: &str) -> Result<Option<u32>> {
    let state = host::source_maps(ctx)?;
    let maps = state.maps.borrow();

    Ok(match maps.get(url) {
        Some(MapRecord::Runtime { id, .. }) => Some(*id),
        Some(MapRecord::External { id, map }) => map.decoded(url).map(|_| *id),
        _ => None,
    })
}

/// The payload JSON and generated line lengths of the map that `findSourceMap()` returns.
pub(crate) fn public_map_payload(
    ctx: Ctx<'_>,
    url: &str,
) -> Result<Option<(String, Option<Vec<u32>>)>> {
    let state = host::source_maps(ctx)?;
    let maps = state.maps.borrow();

    Ok(match maps.get(url) {
        Some(MapRecord::Runtime { map, .. }) => Some((map.map.to_json_string(), None)),
        Some(MapRecord::External { map, .. }) => map
            .decoded(url)
            .map(|decoded| (decoded.json.clone(), Some(map.line_lengths.clone()))),
        _ => None,
    })
}

fn frames_object<'js>(ctx: Ctx<'js>, frames: impl Iterator<Item = Frame>) -> Result<Object<'js>> {
    let array = Array::from_iter(ctx, std::iter::empty::<Value<'js>>())?;

    for (index, frame) in frames.enumerate() {
        let object = Object::new(ctx)?;
        let native = frame.file.is_none();

        let nullable = |value: Option<Value<'js>>| value.unwrap_or_else(|| ctx.null());

        object.define("file", nullable(frame.file.map(|file| ctx.string(&file))))?;
        object.define("name", nullable(frame.name.map(|name| ctx.string(&name))))?;
        object.define(
            "line",
            nullable(frame.position.map(|(line, _)| ctx.number(f64::from(line)))),
        )?;
        object.define(
            "column",
            nullable(
                frame
                    .position
                    .map(|(_, column)| ctx.number(f64::from(column))),
            ),
        )?;
        // A frame without a source range is a native function.
        object.define("native", native)?;
        array.define_index(index as u32, object)?;
    }

    Ok(array)
}

fn saved_frames<'js>(
    ctx: Ctx<'js>,
    error_data: &api::ErrorData,
    skip: usize,
    limit: usize,
) -> Result<Object<'js>> {
    let state = host::source_maps(ctx)?;
    let frames = error_data
        .script_visible_traceback()
        .iter()
        // `skip` counts the VM's stack frames, so it applies before the filter below.
        .skip(skip)
        // The execution context that the host pushes to evaluate a module or call a
        // callback has neither a source range nor a name. It is not a call frame.
        .filter(|frame| frame.cached_source_range.is_some() || !frame.function_name.is_empty())
        .take(limit)
        .map(|frame| {
            let (filename, line, column) = frame.source_position();
            let name = api::Utf16View::of_string(&frame.function_name).to_utf8();

            state.frame(&name, &filename.to_utf8(), line, column)
        })
        // Collect so that no state borrow remains while creating JavaScript objects.
        .collect::<Vec<_>>();

    frames_object(ctx, frames.into_iter())
}

/// The unmapped frames LibJS saved for `error`, or `undefined` for an object without
/// error data.
pub(crate) fn error_frames<'js>(ctx: Ctx<'js>, error: Value<'js>) -> Result<Value<'js>> {
    let Some(object) = error.as_object() else {
        return Ok(ctx.undefined());
    };
    let raw = object.raw();
    let Some(error_data) = raw.error_data() else {
        return Ok(ctx.undefined());
    };

    if !error_data.has_stack() {
        return Ok(ctx.undefined());
    }

    Ok(saved_frames(ctx, error_data, 0, usize::MAX)?.as_value())
}

/// Capture the current stack for `Error.captureStackTrace`. Frames up to and including
/// the innermost call of `constructor` are omitted. Without such a frame, only the frames
/// of this operation and of its caller are omitted, which hides the JavaScript wrapper.
pub(crate) fn capture_frames<'js>(
    ctx: Ctx<'js>,
    constructor: Value<'js>,
    limit: usize,
) -> Result<Object<'js>> {
    let vm = ctx.vm();
    let target = constructor
        .as_function()
        .map(|function| function.raw())
        .filter(|function| !function.is_bound_function() && !function.is_proxy_object());
    let mut depth = 0;
    let mut found = None;

    vm.for_each_stack_frame_top_to_bottom(|frame| {
        depth += 1;

        let matches = match (target, frame.function) {
            (Some(target), Some(function)) => function.upcast::<api::Object>() == target,
            _ => false,
        };

        if matches {
            found = Some(depth);
            return ControlFlow::Break(());
        }

        ControlFlow::Continue(())
    });

    let skip = found.unwrap_or(2);
    let cell: Gc<ErrorDataCell> = ErrorDataCell::capture_whole_stack(vm);

    saved_frames(ctx, cell.error_data(), skip, limit)
}

/// Map unmapped frames through registered source maps. Unmapped positions stay unchanged.
pub(crate) fn map_frames<'js>(ctx: Ctx<'js>, frames: Object<'js>) -> Result<Object<'js>> {
    let state = host::source_maps(ctx)?;
    let length = Array::length(&frames)?;
    let mut mapped = Vec::with_capacity(length as usize);

    for index in 0..length as u32 {
        let frame: Object = frames.get_index(index)?;
        let file: Option<String> = frame.get("file")?;
        let name: Option<String> = frame.get("name")?;
        let line: Option<u32> = frame.get("line")?;
        let column: Option<u32> = frame.get("column")?;
        let position = line.zip(column);
        let result = file
            .as_deref()
            .zip(position)
            .and_then(|(file, (line, column))| state.map(file, line, column));

        mapped.push(match result {
            Some((source, line, column)) => Frame {
                file: Some(source),
                name,
                position: Some((line, column)),
            },
            None => Frame {
                file,
                name,
                position,
            },
        });
    }

    frames_object(ctx, mapped.into_iter())
}

/// Capture owned, source-mapped permission frames without running user code or
/// consulting Error.prepareStackTrace.
pub(crate) fn permission_frames(ctx: Ctx<'_>) -> Result<Vec<tuki_permissions::PermissionFrame>> {
    let state = host::source_maps(ctx)?;
    let cell: Gc<ErrorDataCell> = ErrorDataCell::capture_whole_stack(ctx.vm());
    Ok(cell
        .error_data()
        .script_visible_traceback()
        .iter()
        .filter(|frame| frame.cached_source_range.is_some())
        .take(32)
        .map(|frame| {
            let (filename, line, column) = frame.source_position();
            let name = api::Utf16View::of_string(&frame.function_name).to_utf8();
            let frame = state.frame(&name, &filename.to_utf8(), line, column);
            let mapped = frame
                .file
                .as_deref()
                .zip(frame.position)
                .and_then(|(file, (line, column))| state.map(file, line, column));
            let (file, position) = match mapped {
                Some((file, line, column)) => (Some(file), Some((line, column))),
                None => (frame.file, frame.position),
            };
            tuki_permissions::PermissionFrame {
                file,
                function: frame.name,
                line: position.map(|(line, _)| line),
                column: position.map(|(_, column)| column),
            }
        })
        .collect())
}

pub(crate) fn new_state() -> Rc<SourceMapState> {
    Rc::default()
}

#[cfg(test)]
mod tests {
    use oxc_sourcemap::SourceMapBuilder;

    use super::{AstralColumns, PreparedMap};

    #[test]
    fn astral_characters_add_one_utf16_column_each() {
        let columns = AstralColumns::scan("plain\n😀x 😀y\n").expect("astral text");

        assert_eq!(columns.utf16_column(1, 3), 3);
        assert_eq!(columns.utf16_column(2, 1), 1);
        assert_eq!(columns.utf16_column(2, 2), 3);
        assert_eq!(columns.utf16_column(2, 5), 7);
        assert!(AstralColumns::scan("é and ü stay in the BMP").is_none());
    }

    #[test]
    fn unmapped_segments_do_not_inherit_the_previous_source_location() {
        let mut builder = SourceMapBuilder::default();
        let source = builder.add_source_and_content("original.ts", "");

        builder.add_token(0, 0, 1, 2, Some(source), None);
        builder.add_token(0, 4, 0, 0, None, None);

        let map = PreparedMap::new(builder.into_owned_sourcemap().into());

        assert_eq!(map.lookup(0, 0), Some(("original.ts", 1, 2)));
        assert_eq!(map.lookup(0, 4), None);
        assert_eq!(map.lookup(1, 0), None);
    }
}
