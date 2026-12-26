use std::io::{self, BufRead, Write};
use std::sync::OnceLock;
use std::time::Instant;

use tuki_core::stdio::{self, StdioStream};
use tuki_core::values::{Ctx, Result};
use tuki_core::{extension, op};

/// Writes a formatted console chunk. Like Node's console, write failures such as a closed pipe
/// are ignored, so `tuki script.js | head -1` does not abort the runtime.
#[op]
fn print(ctx: Ctx<'_>, value: String, error: bool) {
    if let Some(redirect) = stdio::redirected(ctx) {
        let stream = if error {
            StdioStream::Stderr
        } else {
            StdioStream::Stdout
        };

        redirect.write(stream, value.as_bytes());

        return;
    }

    let _ = if error {
        write_chunk(io::stderr().lock(), &value)
    } else {
        write_chunk(io::stdout().lock(), &value)
    };
}

fn write_chunk(mut stream: impl Write, value: &str) -> io::Result<()> {
    stream.write_all(value.as_bytes())?;
    stream.flush()
}

/// Milliseconds on a monotonic clock for `console.time()`. Only differences between two
/// readings are meaningful, so every runtime can share the same immutable origin.
#[op(fast)]
fn monotonic_now() -> f64 {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();

    ORIGIN.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

#[op]
fn read_line(message: String) -> Result<Option<String>> {
    {
        let mut stdout = io::stdout().lock();
        stdout.write_all(message.as_bytes())?;
        stdout.flush()?;
    }

    let mut line = String::new();
    if io::stdin().lock().read_line(&mut line)? == 0 {
        return Ok(None);
    }

    if line.ends_with('\n') {
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
    }

    Ok(Some(line))
}

extension! {
    name = "console",
    dependencies = ["inspect"],
    grants = ["node-console"],
    ops = [print, monotonic_now, read_line],
    modules = {
        tuki {
            Private "console/bootstrap" => ts("bootstrap.ts"),
            Private "console/console" => ts("console.ts"),
        }
        node { "console" => ts("mod.ts") }
    },
    bootstrap = ["tuki:console/bootstrap"],
}
