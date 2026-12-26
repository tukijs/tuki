//! Runtime-local capability rules and host-controlled permission prompts.
//!
//! A container checks capabilities only at operations that consult it. It is not
//! an operating-system sandbox. In particular, native code and subprocesses can
//! execute outside of this policy.

use std::{
    fmt, io,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

/// Serializes path authorization and path mutation by restricted Tuki runtimes.
/// This is not protection against other host code or external processes.
pub static PATH_GATE: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PermissionKind {
    Read,
    Write,
    Net,
    Env,
    Run,
    Sys,
    Ffi,
    Addons,
    Worker,
    Import,
    Inspector,
}

impl PermissionKind {
    pub const ALL: [Self; 11] = [
        Self::Read,
        Self::Write,
        Self::Net,
        Self::Env,
        Self::Run,
        Self::Sys,
        Self::Ffi,
        Self::Addons,
        Self::Worker,
        Self::Import,
        Self::Inspector,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Net => "net",
            Self::Env => "env",
            Self::Run => "run",
            Self::Sys => "sys",
            Self::Ffi => "ffi",
            Self::Addons => "addons",
            Self::Worker => "worker",
            Self::Import => "import",
            Self::Inspector => "inspector",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == name)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Resource {
    Path { lexical: PathBuf, resolved: PathBuf },
    Net { host: String, port: Option<u16> },
    Name(String),
}

/// A category or a resource within a category. Construction validates the
/// resource and resolves relative paths against the supplied working directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionDescriptor {
    kind: PermissionKind,
    resource: Option<Resource>,
}

impl PermissionDescriptor {
    pub const fn category(kind: PermissionKind) -> Self {
        Self {
            kind,
            resource: None,
        }
    }

    pub fn new(kind: PermissionKind, resource: &str) -> io::Result<Self> {
        Self::new_at(kind, resource, &std::env::current_dir()?)
    }

    pub fn new_at(kind: PermissionKind, resource: &str, base: &Path) -> io::Result<Self> {
        use PermissionKind::*;
        if resource.is_empty() || resource.contains('\0') {
            return Err(invalid("Empty permission resource or embedded NUL"));
        }

        let resource = match kind {
            Read | Write | Run | Ffi | Addons | Import => {
                let path = base.join(resource);
                if !path.is_absolute() {
                    return Err(invalid("Permission base must be an absolute path"));
                }
                Resource::Path {
                    lexical: normalize(&path),
                    resolved: resolve_path(&path)?,
                }
            }
            Net => parse_net(resource)?,
            Env => Resource::Name(if cfg!(windows) {
                resource.to_uppercase()
            } else {
                resource.into()
            }),
            Sys => Resource::Name(resource.into()),
            Worker | Inspector => return Err(invalid("Permission does not accept a resource")),
        };

        Ok(Self {
            kind,
            resource: Some(resource),
        })
    }

    pub fn kind(&self) -> PermissionKind {
        self.kind
    }

    pub fn resource(&self) -> Option<String> {
        match self.resource.as_ref()? {
            Resource::Path { lexical, .. } => Some(lexical.to_string_lossy().into_owned()),
            Resource::Name(name) => Some(name.clone()),
            Resource::Net { host, port: None } => Some(host.clone()),
            Resource::Net {
                host,
                port: Some(port),
            } if host.contains(':') => Some(format!("[{host}]:{port}")),
            Resource::Net {
                host,
                port: Some(port),
            } => Some(format!("{host}:{port}")),
        }
    }

    /// True when this rule covers the requested resource. File rules allow
    /// descendants, not arbitrary string prefixes. Deny rules also match the
    /// lexical path so that an explicitly denied symlink remains denied.
    fn covers(&self, other: &Self, deny: bool) -> bool {
        if self.kind != other.kind {
            return false;
        }
        match (&self.resource, &other.resource) {
            (None, _) => true,
            (
                Some(Resource::Path {
                    lexical: a,
                    resolved: ar,
                }),
                Some(Resource::Path {
                    lexical: b,
                    resolved: br,
                }),
            ) => br.starts_with(ar) || (deny && b.starts_with(a)),
            (
                Some(Resource::Net { host: a, port: ap }),
                Some(Resource::Net { host: b, port: bp }),
            ) => a == b && (ap.is_none() || ap == bp),
            (Some(Resource::Name(a)), Some(Resource::Name(b))) => a == b,
            _ => false,
        }
    }

    fn overlaps(&self, other: &Self) -> bool {
        self.covers(other, true) || other.covers(self, true)
    }
}

impl fmt::Display for PermissionDescriptor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.kind.as_str())?;
        match &self.resource {
            None => Ok(()),
            Some(Resource::Path { lexical, .. }) => write!(f, " access to {}", lexical.display()),
            Some(Resource::Name(name)) => write!(f, " access to {name}"),
            Some(Resource::Net { host, port: None }) => write!(f, " access to {host}"),
            Some(Resource::Net {
                host,
                port: Some(port),
            }) if host.contains(':') => write!(f, " access to [{host}]:{port}"),
            Some(Resource::Net {
                host,
                port: Some(port),
            }) => write!(f, " access to {host}:{port}"),
        }
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

// Resolve existing symlinks before matching a permission. For a new file, use
// the closest existing ancestor. Do not silently treat dangling symlinks as
// nonexistent files. Call sites still need to guard against symlink races.
fn resolve_path(path: &Path) -> io::Result<PathBuf> {
    match path.canonicalize() {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            match path.symlink_metadata() {
                Ok(_) => return Err(error),
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            let parent = path.parent().ok_or(error)?;
            let name = path
                .file_name()
                .ok_or_else(|| invalid("Cannot resolve permission path"))?;
            Ok(resolve_path(parent)?.join(name))
        }
        Err(error) => Err(error),
    }
}

fn parse_net(text: &str) -> io::Result<Resource> {
    // IPv6 without a port is accepted; bracket it when specifying a port.
    let (host, port) = if let Some(rest) = text.strip_prefix('[') {
        let (host, suffix) = rest
            .split_once(']')
            .ok_or_else(|| invalid("Invalid IPv6 host"))?;
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(invalid("Invalid IPv6 host"));
        }
        let port = if suffix.is_empty() {
            None
        } else {
            Some(
                suffix
                    .strip_prefix(':')
                    .ok_or_else(|| invalid("Invalid network port"))?,
            )
        };
        (host, port)
    } else if text.parse::<std::net::Ipv6Addr>().is_ok() {
        (text, None)
    } else if let Some((host, port)) = text.split_once(':') {
        (host, Some(port))
    } else {
        (text, None)
    };
    let host = host.trim_end_matches('.');
    if host.is_empty()
        || host.contains(['/', '\\', '@', '?', '#', '*'])
        || host.chars().any(char::is_whitespace)
    {
        return Err(invalid("Invalid network host"));
    }
    let host = host
        .parse::<std::net::IpAddr>()
        .map_or_else(|_| host.to_ascii_lowercase(), |ip| ip.to_string());
    let port = port
        .map(|port| {
            port.parse::<u16>()
                .map_err(|_| invalid("Invalid network port"))
        })
        .transpose()?;
    Ok(Resource::Net { host, port })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionState {
    Granted,
    Denied,
    Prompt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PermissionStatus {
    pub state: PermissionState,
    /// The descriptor overlaps an explicitly denied resource. It cannot be used
    /// to authorize an operation on the entire descriptor.
    pub partial: bool,
}

impl PermissionStatus {
    const fn new(state: PermissionState, partial: bool) -> Self {
        Self { state, partial }
    }

    pub fn granted(self) -> bool {
        self.state == PermissionState::Granted && !self.partial
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDecision {
    Allow,
    AllowAll,
    Deny,
    DenyAll,
}

#[derive(Debug, Clone)]
pub struct PermissionFrame {
    pub file: Option<String>,
    pub function: Option<String>,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct PermissionRequest {
    pub descriptor: PermissionDescriptor,
    pub api_name: Option<String>,
    pub stack: Vec<PermissionFrame>,
}

/// The host owns the prompt UI. Called without the policy lock held. A prompter
/// may be shared by independent policies and needs to serialize its own UI.
/// Prompts for one policy are serialized. A prompter must not recursively
/// request a new permission on that policy; queries are safe.
pub trait PermissionPrompter: Send + Sync {
    fn prompt(&self, request: &PermissionRequest) -> PermissionDecision;
}

#[derive(Debug)]
pub struct PermissionDenied(pub PermissionDescriptor);

impl fmt::Display for PermissionDenied {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Requires {}", self.0)
    }
}
impl std::error::Error for PermissionDenied {}

#[derive(Default, Clone)]
struct Policy {
    allow: Vec<PermissionDescriptor>,
    deny: Vec<PermissionDescriptor>,
    revision: u64,
}

struct Inner {
    policy: Mutex<Policy>,
    prompter: Option<Arc<dyn PermissionPrompter>>,
    prompt_gate: Mutex<()>,
    parent: Option<PermissionsContainer>,
    enabled: bool,
}

/// One runtime's mutable policy. Cloning the container shares decisions with
/// that runtime; constructing a new container creates an independent policy.
#[derive(Clone)]
pub struct PermissionsContainer {
    inner: Arc<Inner>,
}

impl Default for PermissionsContainer {
    fn default() -> Self {
        Self {
            inner: Arc::new(Inner {
                policy: Mutex::new(Policy::default()),
                prompter: None,
                prompt_gate: Mutex::new(()),
                parent: None,
                enabled: false,
            }),
        }
    }
}

impl PermissionsContainer {
    pub fn allow_all() -> Self {
        Self::builder().allow_all().build()
    }

    pub fn is_enabled(&self) -> bool {
        self.inner.enabled
    }

    pub fn builder() -> PermissionsBuilder {
        PermissionsBuilder::default()
    }

    fn lock(&self) -> MutexGuard<'_, Policy> {
        self.inner
            .policy
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn status(&self, policy: &Policy, descriptor: &PermissionDescriptor) -> PermissionStatus {
        use PermissionState::*;
        if policy.deny.iter().any(|rule| rule.covers(descriptor, true)) {
            return PermissionStatus::new(Denied, false);
        }
        let partial = policy.deny.iter().any(|rule| descriptor.overlaps(rule));
        if policy
            .allow
            .iter()
            .any(|rule| rule.covers(descriptor, false))
        {
            PermissionStatus::new(Granted, partial)
        } else if self.inner.prompter.is_some() {
            PermissionStatus::new(Prompt, partial)
        } else {
            PermissionStatus::new(Denied, partial)
        }
    }

    /// A query never prompts or mutates the policy.
    pub fn query(&self, descriptor: &PermissionDescriptor) -> PermissionStatus {
        if !self.is_enabled() {
            return PermissionStatus::new(PermissionState::Granted, false);
        }
        let local = self.status(&self.lock(), descriptor);
        let Some(parent) = &self.inner.parent else {
            return local;
        };
        if local.state == PermissionState::Denied {
            return local;
        }
        let parent = parent.query(descriptor);
        PermissionStatus::new(parent.state, local.partial || parent.partial)
    }

    /// Inherit the parent's live authorization ceiling with independent local
    /// revocations. Prompts still belong to the parent policy and its host.
    pub fn inherit(&self) -> Self {
        if !self.is_enabled() {
            return Self::default();
        }
        let policy = PermissionsBuilder::default().allow_all().policy;
        Self {
            inner: Arc::new(Inner {
                policy: Mutex::new(policy),
                prompter: None,
                prompt_gate: Mutex::new(()),
                parent: Some(self.clone()),
                enabled: true,
            }),
        }
    }

    /// Whether an entire category is usable, ignoring neither denied subtrees
    /// nor scoped grants. A native op can use this before resource normalization.
    pub fn allows_all(&self, kind: PermissionKind) -> bool {
        self.query(&PermissionDescriptor::category(kind)).granted()
    }

    /// Ask the host to authorize a resource. Stack capture is deferred until a
    /// prompt is actually required. Explicit denial always overrides a grant.
    pub fn request(
        &self,
        descriptor: &PermissionDescriptor,
        context: impl FnOnce() -> (Option<String>, Vec<PermissionFrame>),
    ) -> PermissionStatus {
        let status = self.query(descriptor);
        if status.state != PermissionState::Prompt {
            return status;
        }

        if let Some(parent) = &self.inner.parent {
            parent.request(descriptor, context);
            return self.query(descriptor);
        }
        let Some(prompter) = &self.inner.prompter else {
            return status;
        };
        // A waiting worker must recheck after the previous prompt settles.
        // Never hold the policy lock while invoking host code.
        let _gate = self
            .inner
            .prompt_gate
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let status = self.query(descriptor);
        if status.state != PermissionState::Prompt {
            return status;
        }
        let revision = self.lock().revision;
        let (api_name, stack) = context();
        let decision = prompter.prompt(&PermissionRequest {
            descriptor: descriptor.clone(),
            api_name,
            stack,
        });

        let mut policy = self.lock();
        // Another thread may have decided while the host was prompting.
        let status = self.status(&policy, descriptor);
        if (status.state != PermissionState::Prompt || policy.revision != revision)
            && matches!(
                decision,
                PermissionDecision::Allow | PermissionDecision::AllowAll
            )
        {
            return status;
        }
        match decision {
            PermissionDecision::Allow => policy.allow.push(descriptor.clone()),
            PermissionDecision::AllowAll => policy
                .allow
                .push(PermissionDescriptor::category(descriptor.kind)),
            PermissionDecision::Deny => policy.deny.push(descriptor.clone()),
            PermissionDecision::DenyAll => policy
                .deny
                .push(PermissionDescriptor::category(descriptor.kind)),
        }

        self.status(&policy, descriptor)
    }

    pub fn check(
        &self,
        descriptor: &PermissionDescriptor,
        context: impl FnOnce() -> (Option<String>, Vec<PermissionFrame>),
    ) -> Result<(), PermissionDenied> {
        if self.request(descriptor, context).granted() {
            Ok(())
        } else {
            Err(PermissionDenied(descriptor.clone()))
        }
    }

    /// Irreversibly deny a capability in this container. Unlike revoke, a
    /// subsequent request cannot prompt to restore it.
    pub fn drop_permission(&self, descriptor: &PermissionDescriptor) {
        if self.is_enabled() {
            let mut policy = self.lock();
            if !policy.deny.iter().any(|rule| rule.covers(descriptor, true)) {
                policy.deny.push(descriptor.clone());
            }
        }
    }

    /// Revocation removes overlapping grants. It does not remove explicit
    /// denials, so code cannot use revoke/request to erase the host's policy.
    pub fn revoke(&self, descriptor: &PermissionDescriptor) -> PermissionStatus {
        let mut policy = self.lock();
        policy.revision = policy.revision.wrapping_add(1);
        policy.allow.retain(|rule| !rule.overlaps(descriptor));
        drop(policy);
        self.query(descriptor)
    }
}

#[derive(Default)]
pub struct PermissionsBuilder {
    policy: Policy,
    prompter: Option<Arc<dyn PermissionPrompter>>,
}

impl PermissionsBuilder {
    pub fn allow(mut self, descriptor: PermissionDescriptor) -> Self {
        self.policy.allow.push(descriptor);
        self
    }

    pub fn deny(mut self, descriptor: PermissionDescriptor) -> Self {
        self.policy.deny.push(descriptor);
        self
    }

    pub fn allow_all(mut self) -> Self {
        self.policy
            .allow
            .extend(PermissionKind::ALL.map(PermissionDescriptor::category));
        self
    }

    pub fn deny_all(mut self) -> Self {
        self.policy
            .deny
            .extend(PermissionKind::ALL.map(PermissionDescriptor::category));
        self
    }

    pub fn prompter(mut self, prompter: impl PermissionPrompter + 'static) -> Self {
        self.prompter = Some(Arc::new(prompter));
        self
    }

    /// Derive a restricted child policy from grants the parent already has.
    /// Child configuration cannot trigger a prompt or expand the parent's
    /// authority. The live ceiling also applies after the worker starts.
    pub fn build_child(
        self,
        parent: &PermissionsContainer,
    ) -> Result<PermissionsContainer, PermissionDenied> {
        for descriptor in &self.policy.allow {
            if !parent.query(descriptor).granted() {
                return Err(PermissionDenied(descriptor.clone()));
            }
        }
        Ok(PermissionsContainer {
            inner: Arc::new(Inner {
                policy: Mutex::new(self.policy),
                prompter: None,
                prompt_gate: Mutex::new(()),
                parent: Some(parent.clone()),
                enabled: true,
            }),
        })
    }

    pub fn build(self) -> PermissionsContainer {
        PermissionsContainer {
            inner: Arc::new(Inner {
                policy: Mutex::new(self.policy),
                prompter: self.prompter,
                prompt_gate: Mutex::new(()),
                parent: None,
                enabled: true,
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn desc(kind: PermissionKind, value: &str) -> PermissionDescriptor {
        PermissionDescriptor::new(kind, value).unwrap()
    }

    struct Prompter(Arc<AtomicUsize>);
    impl PermissionPrompter for Prompter {
        fn prompt(&self, request: &PermissionRequest) -> PermissionDecision {
            assert_eq!(request.descriptor.kind(), PermissionKind::Env);
            self.0.fetch_add(1, Ordering::Relaxed);
            PermissionDecision::Allow
        }
    }

    #[test]
    fn deny_precedes_allow_and_partial_is_not_authorization() {
        let secret = desc(PermissionKind::Env, "SECRET");
        let other = desc(PermissionKind::Env, "PUBLIC");
        let permissions = PermissionsContainer::builder()
            .deny(secret.clone())
            .allow_all()
            .build();
        assert_eq!(permissions.query(&secret).state, PermissionState::Denied);
        assert!(permissions.query(&other).granted());
        assert!(
            permissions
                .query(&PermissionDescriptor::category(PermissionKind::Env))
                .partial
        );
        assert!(!permissions.allows_all(PermissionKind::Env));
    }

    #[test]
    fn prompts_are_lazy_and_recorded() {
        let calls = Arc::new(AtomicUsize::new(0));
        let permissions = PermissionsContainer::builder()
            .prompter(Prompter(calls.clone()))
            .build();
        let env = desc(PermissionKind::Env, "KEY");
        assert_eq!(permissions.query(&env).state, PermissionState::Prompt);
        assert_eq!(calls.load(Ordering::Relaxed), 0);
        assert!(permissions.request(&env, || (None, vec![])).granted());
        assert!(
            permissions
                .request(&env, || panic!("already granted"))
                .granted()
        );
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert_eq!(permissions.revoke(&env).state, PermissionState::Prompt);
        assert_eq!(
            PermissionsContainer::builder().build().query(&env).state,
            PermissionState::Denied
        );
    }

    #[test]
    fn simultaneous_worker_requests_prompt_once() {
        let calls = Arc::new(AtomicUsize::new(0));
        let policy = PermissionsContainer::builder()
            .prompter(Prompter(calls.clone()))
            .build();
        let start = Arc::new(std::sync::Barrier::new(8));
        std::thread::scope(|scope| {
            for _ in 0..8 {
                let child = policy.inherit();
                let start = start.clone();
                scope.spawn(move || {
                    start.wait();
                    assert!(
                        child
                            .request(&desc(PermissionKind::Env, "KEY"), || (None, vec![]))
                            .granted()
                    );
                });
            }
        });
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn revoking_during_prompt_discards_stale_grant() {
        struct BlockingPrompt {
            entered: Arc<std::sync::Barrier>,
            finish: Arc<std::sync::Barrier>,
        }
        impl PermissionPrompter for BlockingPrompt {
            fn prompt(&self, _: &PermissionRequest) -> PermissionDecision {
                self.entered.wait();
                self.finish.wait();
                PermissionDecision::Allow
            }
        }
        let entered = Arc::new(std::sync::Barrier::new(2));
        let finish = Arc::new(std::sync::Barrier::new(2));
        let policy = PermissionsContainer::builder()
            .prompter(BlockingPrompt {
                entered: entered.clone(),
                finish: finish.clone(),
            })
            .build();
        let env = desc(PermissionKind::Env, "KEY");
        std::thread::scope(|scope| {
            let request = scope.spawn(|| policy.request(&env, || (None, vec![])));
            entered.wait();
            policy.revoke(&env);
            finish.wait();
            assert!(!request.join().unwrap().granted());
        });
        assert_eq!(policy.query(&env).state, PermissionState::Prompt);
    }

    #[test]
    fn network_hosts_and_ports_are_scoped() {
        let permissions = PermissionsContainer::builder()
            .allow(desc(PermissionKind::Net, "EXAMPLE.COM:443"))
            .allow(desc(PermissionKind::Net, "[::1]:80"))
            .build();
        assert!(
            permissions
                .query(&desc(PermissionKind::Net, "example.com:443"))
                .granted()
        );
        assert!(
            !permissions
                .query(&desc(PermissionKind::Net, "example.com:80"))
                .granted()
        );
        assert!(
            !permissions
                .query(&desc(PermissionKind::Net, "example.com"))
                .granted()
        );
        assert!(
            permissions
                .query(&desc(PermissionKind::Net, "[0:0:0:0:0:0:0:1]:80"))
                .granted()
        );
    }

    #[test]
    fn worker_inheritance_cannot_escalate_or_revoke_the_parent() {
        let env = desc(PermissionKind::Env, "PUBLIC");
        let parent = PermissionsContainer::builder().allow(env.clone()).build();
        let child = parent.inherit();
        assert!(child.query(&env).granted());
        child.revoke(&env);
        assert!(!child.query(&env).granted());
        assert!(parent.query(&env).granted());
        let other = parent.inherit();
        parent.revoke(&env);
        assert!(!other.query(&env).granted());
    }

    #[test]
    fn restricted_children_cannot_add_ungranted_permissions() {
        let parent = PermissionsContainer::builder()
            .allow(desc(PermissionKind::Net, "localhost:3000"))
            .build();
        let allowed = desc(PermissionKind::Net, "localhost:3000");
        let denied = desc(PermissionKind::Net, "localhost:3001");
        assert!(
            PermissionsContainer::builder()
                .allow(denied)
                .build_child(&parent)
                .is_err()
        );
        let child = PermissionsContainer::builder()
            .allow(allowed.clone())
            .build_child(&parent)
            .unwrap();
        assert!(child.query(&allowed).granted());
        parent.drop_permission(&allowed);
        assert!(!child.query(&allowed).granted());
    }

    #[cfg(unix)]
    #[test]
    fn denied_path_matches_symlink_target() {
        let path = std::env::temp_dir().join(format!("tuki-permissions-{}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(path.clone());
        std::fs::create_dir(path.join("secret")).unwrap();
        std::os::unix::fs::symlink(path.join("secret"), path.join("alias")).unwrap();
        let denied = PermissionDescriptor::new_at(PermissionKind::Read, "secret", &path).unwrap();
        let alias = PermissionDescriptor::new_at(PermissionKind::Read, "alias", &path).unwrap();
        let policy = PermissionsContainer::builder()
            .allow_all()
            .deny(denied)
            .build();
        assert!(!policy.query(&alias).granted());
    }

    #[test]
    fn paths_use_components_and_resolve_dot_dot() {
        let cwd = std::env::current_dir().unwrap();
        let allowed = PermissionDescriptor::new_at(PermissionKind::Read, "data", &cwd).unwrap();
        let permissions = PermissionsContainer::builder().allow(allowed).build();
        assert!(
            permissions
                .query(&desc(PermissionKind::Read, "data/a"))
                .granted()
        );
        assert!(
            !permissions
                .query(&desc(PermissionKind::Read, "database"))
                .granted()
        );
        let outside = PermissionDescriptor::new(PermissionKind::Read, "data/../file");
        assert!(outside.is_err() || !permissions.query(&outside.unwrap()).granted());
    }
}
