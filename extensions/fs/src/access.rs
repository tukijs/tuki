//! Authorize paths before scheduling work and revalidate under a process-wide
//! gate immediately before touching the filesystem. The gate covers restricted
//! runtimes' own path mutations; external processes are not under Tuki's control.
use std::path::Path;

use tuki_core::{
    permissions::{self, PermissionDescriptor, PermissionKind, PermissionsContainer},
    values::{Ctx, Result},
};

use crate::path_ops::{FsError, FsResult};

pub(crate) struct Access {
    policy: PermissionsContainer,
    paths: Vec<(PermissionKind, String)>,
}

impl Access {
    pub(crate) fn new(ctx: Ctx<'_>) -> Result<Self> {
        Ok(Self {
            policy: permissions::current(ctx)?,
            paths: Vec::new(),
        })
    }

    // Snapshot cwd on the runtime thread, rather than allowing an asynchronous
    // operation to resolve a different path after process.chdir().
    pub(crate) fn path(&self, path: String) -> Result<String> {
        if !self.policy.is_enabled() || path.is_empty() {
            return Ok(path);
        }
        std::path::absolute(path)?
            .into_os_string()
            .into_string()
            .map_err(|_| {
                tuki_core::values::Error::message("Cannot authorize a non-Unicode path")
                    .with_code("ERR_ACCESS_DENIED")
            })
    }

    pub(crate) fn check(
        &mut self,
        ctx: Ctx<'_>,
        kind: PermissionKind,
        path: &str,
        api: &str,
    ) -> Result<()> {
        permissions::check_resource(ctx, kind, path, api)?;
        if self.policy.is_enabled() {
            self.paths.push((kind, path.to_owned()));
        }
        Ok(())
    }

    pub(crate) fn check_current(&self, kind: PermissionKind, path: &Path) -> FsResult<()> {
        if self.policy.allows_all(kind) {
            return Ok(());
        }
        let text = path
            .to_str()
            .ok_or_else(|| FsError::denied("Invalid path".into(), path))?;
        let descriptor = PermissionDescriptor::new(kind, text)
            .map_err(|e| FsError::denied(e.to_string(), path))?;
        if self.policy.query(&descriptor).granted() {
            Ok(())
        } else {
            Err(FsError::denied(format!("Requires {descriptor}"), path))
        }
    }

    pub(crate) fn open<T>(
        &self,
        path: &Path,
        operation: impl FnOnce() -> FsResult<T>,
    ) -> FsResult<T> {
        if !self.policy.is_enabled() {
            return operation();
        }
        let gate = permissions::PATH_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (kind, name) in &self.paths {
            self.check_current(*kind, Path::new(name))?;
        }
        if std::fs::metadata(path).is_ok_and(|metadata| !metadata.is_file() && !metadata.is_dir()) {
            // Special files can block while opening or expose capabilities
            // unrelated to the pathname. Require full grants and do not
            // serialize their potentially blocking open against other opens.
            if self
                .paths
                .iter()
                .any(|(kind, _)| !self.policy.allows_all(*kind))
            {
                return Err(FsError::denied(
                    "Special files require category-wide access".into(),
                    path,
                ));
            }
            drop(gate);
            return operation();
        }
        operation()
    }

    pub(crate) fn run<T>(&self, operation: impl FnOnce() -> FsResult<T>) -> FsResult<T> {
        if !self.policy.is_enabled() {
            return operation();
        }
        let _gate = permissions::PATH_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (kind, path) in &self.paths {
            self.check_current(*kind, Path::new(path))?;
        }
        operation()
    }
}
