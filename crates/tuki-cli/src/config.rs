//! Project configuration from `tuki.json` or `tuki.jsonc`.
//!
//! The file is found in the working directory or the nearest parent directory that has
//! one. Both names accept comments and trailing commas. The file is validated against
//! the JSON schema published with the documentation before it is used.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use serde::Deserialize;
use serde_json::Value;

pub const FILE_NAMES: [&str; 2] = ["tuki.json", "tuki.jsonc"];
pub const SCHEMA: &str = include_str!("../../../apps/website/public/schemas/tuki.json");

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// The file the configuration was read from.
    #[serde(skip)]
    pub path: PathBuf,
    #[serde(default)]
    pub runtime: RuntimeConfig,
    #[serde(default)]
    pub compile: CompileConfig,
    pub permissions: Option<crate::permissions::PermissionConfig>,
}

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeConfig {
    pub sloppy_imports: Option<bool>,
    pub tsconfig_path: Option<String>,
    pub enable_source_maps: Option<bool>,
    pub jitless: Option<bool>,
    pub expose_gc: Option<bool>,
    pub no_warnings: Option<bool>,
    pub trace_warnings: Option<bool>,
    pub no_deprecation: Option<bool>,
    pub throw_deprecation: Option<bool>,
    pub trace_deprecation: Option<bool>,
    pub pending_deprecation: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileConfig {
    pub entrypoint: Option<String>,
    pub output: Option<String>,
    pub target: Option<String>,
    pub include: Option<Vec<String>>,
    pub exclude: Option<Vec<String>>,
    pub assets: Option<Assets>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Assets {
    /// Paths, directories or glob patterns. Each file's path is its key.
    List(Vec<String>),
    /// Keys and the files they name.
    Map(BTreeMap<String, String>),
}

impl Config {
    /// The directory relative paths in the file are relative to.
    pub fn directory(&self) -> &Path {
        self.path.parent().unwrap_or(Path::new("."))
    }

    pub fn resolve(&self, path: &str) -> PathBuf {
        self.directory().join(path)
    }
}

/// Which configuration file to use.
pub enum Selection {
    /// Look for a file in the working directory and its parents.
    Discover,
    /// Use this file. It must exist.
    File(PathBuf),
    /// Use no file.
    Disabled,
}

impl Selection {
    pub fn new(path: Option<&str>, disabled: bool) -> Self {
        match (path, disabled) {
            (_, true) => Self::Disabled,
            (Some(path), false) => Self::File(PathBuf::from(path)),
            (None, false) => Self::Discover,
        }
    }
}

pub fn load(selection: &Selection) -> Result<Option<Config>, String> {
    let path = match selection {
        Selection::Disabled => return Ok(None),
        Selection::File(path) => path.clone(),
        Selection::Discover => {
            let directory = std::env::current_dir()
                .map_err(|error| format!("Cannot read the working directory: {error}"))?;

            match discover(&directory)? {
                Some(path) => path,
                None => return Ok(None),
            }
        }
    };
    let path = std::path::absolute(&path).unwrap_or(path);
    let text = fs::read_to_string(&path)
        .map_err(|error| format!("Cannot read {}: {error}", path.display()))?;

    parse(&path, text).map(Some)
}

/// The configuration file in `directory` or its nearest parent that has one.
fn discover(directory: &Path) -> Result<Option<PathBuf>, String> {
    for directory in directory.ancestors() {
        let found: Vec<PathBuf> = FILE_NAMES
            .iter()
            .map(|name| directory.join(name))
            .filter(|path| path.is_file())
            .collect();

        match found.as_slice() {
            [] => continue,
            [path] => return Ok(Some(path.clone())),
            _ => {
                return Err(format!(
                    "{} has both tuki.json and tuki.jsonc; remove one",
                    directory.display()
                ));
            }
        }
    }

    Ok(None)
}

pub fn parse(path: &Path, mut text: String) -> Result<Config, String> {
    let failed = |message: String| format!("{}: {message}", path.display());

    json_strip_comments::strip(&mut text)
        .map_err(|error| failed(format!("Invalid comment: {error}")))?;

    let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| failed(error.to_string()))?;
    let schema: Value = serde_json::from_str(SCHEMA).map_err(|error| failed(error.to_string()))?;

    validate(&value, &schema, "").map_err(failed)?;

    let mut config: Config =
        serde_json::from_value(value).map_err(|error| failed(error.to_string()))?;

    config.path = path.to_path_buf();
    Ok(config)
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn article(kind: &str) -> &'static str {
    if kind.starts_with(['a', 'e', 'i', 'o', 'u']) {
        "an"
    } else {
        "a"
    }
}

fn child_location(location: &str, key: &str) -> String {
    let plain = !key.is_empty()
        && key
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_');

    match (location.is_empty(), plain) {
        (true, true) => key.to_owned(),
        (false, true) => format!("{location}.{key}"),
        (_, false) => format!("{location}[{}]", Value::from(key)),
    }
}

/// Check `value` against the subset of JSON Schema that the Tuki schema uses: `type`,
/// `enum`, `minLength`, `properties`, `additionalProperties`, `items` and `anyOf`.
fn validate(value: &Value, schema: &Value, location: &str) -> Result<(), String> {
    let Some(schema) = schema.as_object() else {
        return Ok(());
    };
    let name = if location.is_empty() {
        "The configuration"
    } else {
        location
    };

    if let Some(options) = schema.get("anyOf").and_then(Value::as_array) {
        let matching = options
            .iter()
            .find(|option| option.get("type").and_then(Value::as_str) == Some(type_name(value)));

        match matching {
            Some(option) => validate(value, option, location)?,
            None => {
                let kinds: Vec<String> = options
                    .iter()
                    .filter_map(|option| option.get("type").and_then(Value::as_str))
                    .map(|kind| format!("{} {kind}", article(kind)))
                    .collect();

                return Err(format!(
                    "{name} must be {}, not {} {}",
                    kinds.join(" or "),
                    article(type_name(value)),
                    type_name(value)
                ));
            }
        }
    }

    if let Some(kind) = schema.get("type").and_then(Value::as_str)
        && kind != type_name(value)
    {
        return Err(format!(
            "{name} must be {} {kind}, not {} {}",
            article(kind),
            article(type_name(value)),
            type_name(value)
        ));
    }

    if let Some(allowed) = schema.get("enum").and_then(Value::as_array)
        && !allowed.contains(value)
    {
        let allowed: Vec<String> = allowed.iter().map(Value::to_string).collect();

        return Err(format!("{name} must be one of {}", allowed.join(", ")));
    }

    if let (Some(minimum), Some(text)) = (
        schema.get("minLength").and_then(Value::as_u64),
        value.as_str(),
    ) && (text.chars().count() as u64) < minimum
    {
        return Err(format!("{name} must not be empty"));
    }

    if let Some(object) = value.as_object() {
        let properties = schema.get("properties").and_then(Value::as_object);

        for (key, child) in object {
            let location = child_location(location, key);

            match (
                properties.and_then(|properties| properties.get(key)),
                schema.get("additionalProperties"),
            ) {
                (Some(property), _) => validate(child, property, &location)?,
                (None, Some(Value::Bool(false))) => {
                    return Err(format!("{location} is not a known setting"));
                }
                (None, Some(additional)) => validate(child, additional, &location)?,
                (None, None) => {}
            }
        }
    }

    if let (Some(items), Some(array)) = (schema.get("items"), value.as_array()) {
        for (index, item) in array.iter().enumerate() {
            validate(item, items, &format!("{location}[{index}]"))?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_text(text: &str) -> Result<Config, String> {
        parse(Path::new("tuki.json"), text.to_owned())
    }

    #[test]
    fn reads_settings_with_comments() {
        let config = parse_text(
            r#"{
                // Runtime settings
                "$schema": "https://tuki.js.org/schemas/tuki.json",
                "runtime": { "sloppyImports": true, "enableSourceMaps": false, },
                /* Compilation */
                "compile": {
                    "entrypoint": "src/main.ts",
                    "include": ["data/**"],
                    "assets": { "logo": "logo.png" },
                },
            }"#,
        )
        .unwrap();

        assert_eq!(config.runtime.sloppy_imports, Some(true));
        assert_eq!(config.runtime.enable_source_maps, Some(false));
        assert_eq!(config.compile.entrypoint.as_deref(), Some("src/main.ts"));
        assert_eq!(config.compile.include, Some(vec!["data/**".to_owned()]));
        assert!(matches!(config.compile.assets, Some(Assets::Map(_))));
    }

    #[test]
    fn rejects_values_the_schema_does_not_allow() {
        let cases = [
            (r#"[]"#, "The configuration must be an object, not an array"),
            (
                r#"{"runtime": {"sloppy": true}}"#,
                "runtime.sloppy is not a known setting",
            ),
            (
                r#"{"runtime": {"jitless": "yes"}}"#,
                "runtime.jitless must be a boolean, not a string",
            ),
            (
                r#"{"compile": {"include": ["a", 1]}}"#,
                "compile.include[1] must be a string, not a number",
            ),
            (
                r#"{"compile": {"output": ""}}"#,
                "compile.output must not be empty",
            ),
            (
                r#"{"compile": {"target": "riscv"}}"#,
                "compile.target must be one of",
            ),
            (
                r#"{"compile": {"assets": "logo.png"}}"#,
                "compile.assets must be an array or an object, not a string",
            ),
            (
                r#"{"compile": {"assets": {"a b": 1}}}"#,
                r#"compile.assets["a b"] must be a string"#,
            ),
        ];

        for (text, expected) in cases {
            let error = parse_text(text).unwrap_err();

            assert!(error.contains(expected), "{text}: {error}");
        }
    }

    #[test]
    fn reports_syntax_errors_with_positions() {
        let error = parse_text("{\n  \"runtime\": {\"jitless\" true}\n}").unwrap_err();

        assert!(error.starts_with("tuki.json: "), "{error}");
        assert!(error.contains("line 2"), "{error}");
    }

    #[test]
    fn discovers_the_nearest_file() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("a/b");

        fs::create_dir_all(&nested).unwrap();
        assert_eq!(discover(&nested).unwrap(), None);

        fs::write(root.path().join("tuki.jsonc"), "{}").unwrap();
        assert_eq!(
            discover(&nested).unwrap(),
            Some(root.path().join("tuki.jsonc"))
        );

        fs::write(root.path().join("a/tuki.json"), "{}").unwrap();
        assert_eq!(
            discover(&nested).unwrap(),
            Some(root.path().join("a/tuki.json"))
        );

        fs::write(root.path().join("a/tuki.jsonc"), "{}").unwrap();
        assert!(
            discover(&nested)
                .unwrap_err()
                .contains("both tuki.json and tuki.jsonc")
        );
    }

    #[test]
    fn schema_matches_the_settings() {
        let schema: Value = serde_json::from_str(SCHEMA).unwrap();
        let runtime = schema["properties"]["runtime"]["properties"]
            .as_object()
            .unwrap();
        let compile = schema["properties"]["compile"]["properties"]
            .as_object()
            .unwrap();
        let mut text = String::from("{\"runtime\": {");

        for (index, key) in runtime.keys().enumerate() {
            let value = if key == "tsconfigPath" {
                "\"x\""
            } else {
                "true"
            };

            text.push_str(&format!(
                "{}\"{key}\": {value}",
                if index > 0 { "," } else { "" }
            ));
        }

        text.push_str("}, \"compile\": {\"entrypoint\": \"a\", \"output\": \"b\", \"target\": \"x86_64-unknown-linux-gnu\", \"include\": [], \"exclude\": [], \"assets\": []}}");

        // Every setting in the schema deserializes, so none is silently ignored.
        let config: Value = serde_json::from_str(&text).unwrap();
        let typed: RuntimeConfig = serde_json::from_value(config["runtime"].clone()).unwrap();

        assert_eq!(typed.sloppy_imports, Some(true));
        assert_eq!(typed.pending_deprecation, Some(true));
        assert_eq!(runtime.len(), 11);
        assert_eq!(compile.len(), 6);
        assert!(parse_text(&text).is_ok());
    }
}
