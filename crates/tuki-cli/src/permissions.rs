//! CLI permissions are opt-in. The terminal only prompts when both stdin and
//! stderr are interactive. Configuration paths are relative to their file.
use std::{
    io::{self, IsTerminal, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use clap::Args;
use serde::Deserialize;
use tuki_runtime::permissions::{
    PermissionDecision, PermissionDescriptor, PermissionKind, PermissionPrompter,
    PermissionRequest, PermissionsBuilder, PermissionsContainer,
};

#[derive(Args, Debug, Default)]
pub struct PermissionFlags {
    /// Enable the permission model
    #[arg(long, short = 'P', alias = "permission")]
    permissions: bool,
    /// Grant all permissions except explicit denials
    #[arg(long, short = 'A')]
    allow_all: bool,
    /// Deny all permissions
    #[arg(long)]
    deny_all: bool,
    /// Do not prompt for permission
    #[arg(long)]
    no_prompt: bool,
    /// Allow read permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_read: Vec<String>,
    /// Deny read permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_read: Vec<String>,
    /// Allow write permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_write: Vec<String>,
    /// Deny write permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_write: Vec<String>,
    /// Allow net permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_net: Vec<String>,
    /// Deny net permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_net: Vec<String>,
    /// Allow env permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_env: Vec<String>,
    /// Deny env permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_env: Vec<String>,
    /// Allow run permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_run: Vec<String>,
    /// Deny run permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_run: Vec<String>,
    /// Allow sys permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_sys: Vec<String>,
    /// Deny sys permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_sys: Vec<String>,
    /// Allow ffi permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_ffi: Vec<String>,
    /// Deny ffi permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_ffi: Vec<String>,
    /// Allow addons permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_addons: Vec<String>,
    /// Deny addons permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_addons: Vec<String>,
    /// Allow import permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    allow_import: Vec<String>,
    /// Deny import permission, optionally scoped to comma-separated resources
    #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "")]
    deny_import: Vec<String>,
    /// Allow worker permission
    #[arg(long)]
    allow_worker: bool,
    /// Deny worker permission
    #[arg(long)]
    deny_worker: bool,
    /// Allow inspector permission
    #[arg(long)]
    allow_inspector: bool,
    /// Deny inspector permission
    #[arg(long)]
    deny_inspector: bool,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Scope {
    All(bool),
    Resources(Vec<String>),
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Rule {
    Scope(Scope),
    Combined {
        allow: Option<Scope>,
        deny: Option<Scope>,
    },
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionConfig {
    pub prompt: Option<bool>,
    pub allow_all: Option<bool>,
    pub deny_all: Option<bool>,
    pub read: Option<Rule>,
    pub write: Option<Rule>,
    pub net: Option<Rule>,
    pub env: Option<Rule>,
    pub run: Option<Rule>,
    pub sys: Option<Rule>,
    pub ffi: Option<Rule>,
    pub addons: Option<Rule>,
    pub import: Option<Rule>,
    pub worker: Option<Rule>,
    pub inspector: Option<Rule>,
}

fn descriptor(
    kind: PermissionKind,
    value: &str,
    base: &Path,
) -> Result<PermissionDescriptor, String> {
    if value.is_empty() {
        return Ok(PermissionDescriptor::category(kind));
    }
    let path = match kind {
        PermissionKind::Read
        | PermissionKind::Write
        | PermissionKind::Run
        | PermissionKind::Ffi
        | PermissionKind::Addons
        | PermissionKind::Import => {
            if let Some(rest) = value.strip_prefix("~/") {
                let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                    .ok_or("Cannot expand ~ without a home directory")?;
                Some(PathBuf::from(home).join(rest))
            } else {
                None
            }
        }
        _ => None,
    };
    let value = match &path {
        Some(path) => path.to_str().ok_or("Permission path must be Unicode")?,
        None => value,
    };
    PermissionDescriptor::new_at(kind, value, base)
        .map_err(|error| format!("Invalid {} permission: {error}", kind.as_str()))
}

fn rule(
    builder: PermissionsBuilder,
    descriptor: PermissionDescriptor,
    deny: bool,
) -> PermissionsBuilder {
    if deny {
        builder.deny(descriptor)
    } else {
        builder.allow(descriptor)
    }
}

fn add_scope(
    mut builder: PermissionsBuilder,
    kind: PermissionKind,
    scope: &Scope,
    deny: bool,
    base: &Path,
) -> Result<PermissionsBuilder, String> {
    match scope {
        Scope::All(true) => builder = rule(builder, PermissionDescriptor::category(kind), deny),
        Scope::All(false) => {}
        Scope::Resources(values) => {
            for value in values {
                if value.is_empty() {
                    return Err("Empty permission resource".into());
                }
                builder = rule(builder, descriptor(kind, value, base)?, deny);
            }
        }
    };
    Ok(builder)
}

fn add_cli(
    mut builder: PermissionsBuilder,
    kind: PermissionKind,
    values: &[String],
    deny: bool,
    base: &Path,
) -> Result<PermissionsBuilder, String> {
    for values in values {
        if values.is_empty() {
            builder = rule(builder, PermissionDescriptor::category(kind), deny);
        } else {
            for value in values.split(',') {
                if value.is_empty() {
                    return Err("Empty permission resource".into());
                }
                builder = rule(builder, descriptor(kind, value, base)?, deny);
            }
        }
    }
    Ok(builder)
}

impl PermissionFlags {
    pub fn enabled(&self) -> bool {
        self.permissions
            || self.allow_all
            || self.deny_all
            || self.no_prompt
            || !self.allow_read.is_empty()
            || !self.deny_read.is_empty()
            || !self.allow_write.is_empty()
            || !self.deny_write.is_empty()
            || !self.allow_net.is_empty()
            || !self.deny_net.is_empty()
            || !self.allow_env.is_empty()
            || !self.deny_env.is_empty()
            || !self.allow_run.is_empty()
            || !self.deny_run.is_empty()
            || !self.allow_sys.is_empty()
            || !self.deny_sys.is_empty()
            || !self.allow_ffi.is_empty()
            || !self.deny_ffi.is_empty()
            || !self.allow_addons.is_empty()
            || !self.deny_addons.is_empty()
            || !self.allow_import.is_empty()
            || !self.deny_import.is_empty()
            || self.allow_worker
            || self.deny_worker
            || self.allow_inspector
            || self.deny_inspector
    }

    pub fn build(
        &self,
        config: Option<(&PermissionConfig, &Path)>,
    ) -> Result<PermissionsContainer, String> {
        if !self.enabled() && config.is_none() {
            return Ok(PermissionsContainer::default());
        }
        let mut builder = PermissionsContainer::builder();
        if let Some((config, base)) = config {
            if config.allow_all == Some(true) {
                builder = builder.allow_all();
            }
            if config.deny_all == Some(true) {
                builder = builder.deny_all();
            }
            let base = std::path::absolute(base).map_err(|error| error.to_string())?;
            for (kind, value) in [
                (PermissionKind::Read, &config.read),
                (PermissionKind::Write, &config.write),
                (PermissionKind::Net, &config.net),
                (PermissionKind::Env, &config.env),
                (PermissionKind::Run, &config.run),
                (PermissionKind::Sys, &config.sys),
                (PermissionKind::Ffi, &config.ffi),
                (PermissionKind::Addons, &config.addons),
                (PermissionKind::Import, &config.import),
                (PermissionKind::Worker, &config.worker),
                (PermissionKind::Inspector, &config.inspector),
            ] {
                match value {
                    Some(Rule::Scope(Scope::All(false))) => {
                        builder = builder.deny(PermissionDescriptor::category(kind))
                    }
                    Some(Rule::Scope(scope)) => {
                        builder = add_scope(builder, kind, scope, false, &base)?
                    }
                    Some(Rule::Combined { allow, deny }) => {
                        if let Some(allow) = allow {
                            builder = add_scope(builder, kind, allow, false, &base)?;
                        }
                        if let Some(deny) = deny {
                            builder = add_scope(builder, kind, deny, true, &base)?;
                        }
                    }
                    None => {}
                }
            }
        }
        if self.allow_all {
            builder = builder.allow_all();
        }
        if self.deny_all {
            builder = builder.deny_all();
        }
        let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
        builder = add_cli(builder, PermissionKind::Read, &self.allow_read, false, &cwd)?;
        builder = add_cli(builder, PermissionKind::Read, &self.deny_read, true, &cwd)?;
        builder = add_cli(
            builder,
            PermissionKind::Write,
            &self.allow_write,
            false,
            &cwd,
        )?;
        builder = add_cli(builder, PermissionKind::Write, &self.deny_write, true, &cwd)?;
        builder = add_cli(builder, PermissionKind::Net, &self.allow_net, false, &cwd)?;
        builder = add_cli(builder, PermissionKind::Net, &self.deny_net, true, &cwd)?;
        builder = add_cli(builder, PermissionKind::Env, &self.allow_env, false, &cwd)?;
        builder = add_cli(builder, PermissionKind::Env, &self.deny_env, true, &cwd)?;
        builder = add_cli(builder, PermissionKind::Run, &self.allow_run, false, &cwd)?;
        builder = add_cli(builder, PermissionKind::Run, &self.deny_run, true, &cwd)?;
        builder = add_cli(builder, PermissionKind::Sys, &self.allow_sys, false, &cwd)?;
        builder = add_cli(builder, PermissionKind::Sys, &self.deny_sys, true, &cwd)?;
        builder = add_cli(builder, PermissionKind::Ffi, &self.allow_ffi, false, &cwd)?;
        builder = add_cli(builder, PermissionKind::Ffi, &self.deny_ffi, true, &cwd)?;
        builder = add_cli(
            builder,
            PermissionKind::Addons,
            &self.allow_addons,
            false,
            &cwd,
        )?;
        builder = add_cli(
            builder,
            PermissionKind::Addons,
            &self.deny_addons,
            true,
            &cwd,
        )?;
        builder = add_cli(
            builder,
            PermissionKind::Import,
            &self.allow_import,
            false,
            &cwd,
        )?;
        builder = add_cli(
            builder,
            PermissionKind::Import,
            &self.deny_import,
            true,
            &cwd,
        )?;
        if self.allow_worker {
            builder = rule(
                builder,
                PermissionDescriptor::category(PermissionKind::Worker),
                false,
            );
        }
        if self.deny_worker {
            builder = rule(
                builder,
                PermissionDescriptor::category(PermissionKind::Worker),
                true,
            );
        }
        if self.allow_inspector {
            builder = rule(
                builder,
                PermissionDescriptor::category(PermissionKind::Inspector),
                false,
            );
        }
        if self.deny_inspector {
            builder = rule(
                builder,
                PermissionDescriptor::category(PermissionKind::Inspector),
                true,
            );
        }

        if !self.no_prompt
            && config.is_none_or(|(config, _)| config.prompt != Some(false))
            && io::stdin().is_terminal()
            && io::stderr().is_terminal()
        {
            builder = builder.prompter(TerminalPrompter(Mutex::new(())));
        }
        Ok(builder.build())
    }
}

/// Shared by workers through the parent policy. Render untrusted strings with
/// debug escaping so module names cannot inject terminal control sequences.
struct TerminalPrompter(Mutex<()>);
impl PermissionPrompter for TerminalPrompter {
    fn prompt(&self, request: &PermissionRequest) -> PermissionDecision {
        let _guard = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let mut stderr = io::stderr().lock();
        let result = (|| -> io::Result<PermissionDecision> {
            writeln!(stderr, "Tuki requests {:?}", request.descriptor.to_string())?;
            if let Some(api) = &request.api_name {
                writeln!(stderr, "  requested by {api:?}")?;
            }
            for frame in &request.stack {
                if let Some(file) = &frame.file {
                    writeln!(
                        stderr,
                        "  at {:?} ({file:?}:{}:{})",
                        frame.function.as_deref().unwrap_or("<anonymous>"),
                        frame.line.unwrap_or(0),
                        frame.column.unwrap_or(0)
                    )?;
                }
            }
            write!(
                stderr,
                "[y] allow, [A] allow category, [n] deny, [N] deny category: "
            )?;
            stderr.flush()?;
            let mut line = String::new();
            io::stdin().read_line(&mut line)?;
            Ok(match line.trim() {
                "y" | "Y" => PermissionDecision::Allow,
                "A" => PermissionDecision::AllowAll,
                "N" => PermissionDecision::DenyAll,
                _ => PermissionDecision::Deny,
            })
        })();
        result.unwrap_or(PermissionDecision::Deny)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Cli {
        #[command(flatten)]
        flags: PermissionFlags,
        script: Option<String>,
    }

    #[test]
    fn repeated_flags_and_denials() {
        let cli = Cli::try_parse_from([
            "tuki",
            "-A",
            "--deny-env=SECRET",
            "--deny-env=TOKEN,OTHER",
            "main.js",
        ])
        .unwrap();
        let permissions = cli.flags.build(None).unwrap();
        assert!(permissions.is_enabled());
        for name in ["SECRET", "TOKEN", "OTHER"] {
            let descriptor = PermissionDescriptor::new(PermissionKind::Env, name).unwrap();
            assert!(!permissions.query(&descriptor).granted());
        }
        assert!(permissions.allows_all(PermissionKind::Read));
        assert_eq!(cli.script.as_deref(), Some("main.js"));
    }

    #[test]
    fn default_is_unrestricted_and_scoped_flags_enable_policy() {
        let cli = Cli::try_parse_from(["tuki", "main.js"]).unwrap();
        assert!(!cli.flags.build(None).unwrap().is_enabled());
        let cli = Cli::try_parse_from([
            "tuki",
            "--no-prompt",
            "--allow-net=example.com:443",
            "main.js",
        ])
        .unwrap();
        let policy = cli.flags.build(None).unwrap();
        assert!(
            policy
                .query(&PermissionDescriptor::new(PermissionKind::Net, "example.com:443").unwrap())
                .granted()
        );
        assert!(
            !policy
                .query(&PermissionDescriptor::new(PermissionKind::Net, "example.com:80").unwrap())
                .granted()
        );
    }
}
