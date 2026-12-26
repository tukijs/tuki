//! Shared JavaScript value inspection and formatting for Console and Node utilities.

use tuki_core::extension;
use tuki_core::op;
use tuki_core::values;

// Terminal columns, not UTF-16 units. Ignore C0/C1 controls without joining
// Unicode sequences across them. ANSI escape sequences are stripped in JS.
#[op]
fn util_string_width(value: String) -> u32 {
    terminal_columns(&value)
}

fn terminal_columns(value: &str) -> u32 {
    use unicode_width::UnicodeWidthStr;

    value
        .split(char::is_control)
        .map(UnicodeWidthStr::width)
        .sum::<usize>() as u32
}

#[op]
fn util_type_brand(value: values::Value<'_>, kind: String) -> bool {
    value.has_util_brand(&kind)
}

/// `[state, result]` for a promise, where state is 0 pending, 1 fulfilled or 2 rejected.
/// Empty for other values. Reads the internal slots without running user code.
#[op]
fn util_promise_details<'js>(value: values::Value<'js>) -> Vec<values::Value<'js>> {
    let Some(promise) = values::Promise::from_value(value.clone()) else {
        return Vec::new();
    };
    let ctx = value.ctx();

    match promise.status() {
        values::PromiseStatus::Pending => vec![ctx.number(0.0)],
        values::PromiseStatus::Fulfilled => vec![ctx.number(1.0), promise.result()],
        values::PromiseStatus::Rejected => vec![ctx.number(2.0), promise.result()],
    }
}

/// `[target, handler]` for a proxy and an empty list for other values.
#[op]
fn util_proxy_details<'js>(value: values::Value<'js>) -> Vec<values::Value<'js>> {
    value
        .proxy_details()
        .map(|(target, handler)| vec![target, handler])
        .unwrap_or_default()
}

/// `[isKeyValue, ...entries]` for a Map or Set iterator, with the entries V8's previewEntries
/// reports, and an empty list for other values. The iterator does not advance.
#[op]
fn util_preview_entries<'js>(value: values::Value<'js>) -> Vec<values::Value<'js>> {
    let Some((entries, is_key_value)) = value.collection_iterator_preview() else {
        return Vec::new();
    };

    let mut result = Vec::with_capacity(entries.len() + 1);
    result.push(value.ctx().boolean(is_key_value));
    result.extend(entries);
    result
}

extension! {
    name = "inspect",
    grants = ["console", "node"],
    ops = [
        util_type_brand,
        util_string_width,
        util_promise_details,
        util_proxy_details,
        util_preview_entries,
    ],
    modules = {
        tuki {
            Private "inspect/inspect" => ts("inspect.ts"),
            Private "inspect/errors" => ts("errors.ts"),
            Private "inspect/types" => ts("types.ts"),
            Private "inspect/brands" => ts("brands.ts"),
            Private "inspect/config" => ts("config.ts"),
        }
    },
}

#[cfg(test)]
mod tests {
    use super::terminal_columns;

    #[test]
    fn unicode_terminal_columns() {
        for (text, width) in [
            ("ASCII", 5),
            ("界", 2),
            ("e\u{301}", 1),
            ("🚀", 2),
            ("👩‍💻", 2),
            ("🇳🇵", 2),
            ("1️⃣", 2),
            ("\u{1b}a\n\u{85}", 1),
        ] {
            assert_eq!(terminal_columns(text), width, "{text:?}");
        }
    }
}
