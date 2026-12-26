use std::collections::{BTreeMap, HashMap};

use crate::values::{self, Ctx};
use crate::{
    error::TukiError,
    module_loader::registry::{Access, BuiltinModule},
    types::Result,
};

#[derive(Clone, Copy)]
pub struct Extension {
    pub name: &'static str,
    pub dependencies: &'static [&'static str],
    /// Extension names allowed to import private modules, when they also declare a dependency.
    pub grants: &'static [&'static str],
    pub modules: &'static [BuiltinModule],
    pub bootstrap: &'static [&'static str],
    pub initialize: Option<for<'js> fn(Ctx<'js>) -> values::Result<()>>,
}

impl Extension {
    pub const fn new(name: &'static str) -> Self {
        Self {
            name,
            dependencies: &[],
            grants: &[],
            modules: &[],
            bootstrap: &[],
            initialize: None,
        }
    }
}

struct RegisteredModule {
    descriptor: &'static BuiltinModule,
    owner: usize,
}

pub(crate) struct Registry {
    modules: HashMap<&'static str, RegisteredModule>,
    aliases: HashMap<&'static str, &'static str>,
    pub extensions: Vec<Extension>,
}

fn invalid(message: impl Into<String>) -> TukiError {
    TukiError::Module(message.into())
}

impl Registry {
    pub fn new(core: Extension, installed: Vec<Extension>) -> Result<Self> {
        let mut available = BTreeMap::new();

        for extension in installed {
            if extension.name == "core"
                || extension.name.is_empty()
                || !extension
                    .name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
            {
                return Err(invalid(format!(
                    "Invalid or reserved extension name: {}",
                    extension.name
                )));
            }

            if available.insert(extension.name, extension).is_some() {
                return Err(invalid(format!("Duplicate extension: {}", extension.name)));
            }
        }

        fn visit(
            name: &'static str,
            available: &BTreeMap<&'static str, Extension>,
            marks: &mut HashMap<&'static str, bool>,
            ordered: &mut Vec<Extension>,
        ) -> Result<()> {
            match marks.get(name) {
                Some(true) => return Ok(()),
                Some(false) => {
                    return Err(invalid(format!("Circular extension dependency: {name}")));
                }
                None => {}
            }

            let extension = *available
                .get(name)
                .ok_or_else(|| invalid(format!("Missing extension dependency: {name}")))?;
            marks.insert(name, false);
            let mut dependencies = extension.dependencies.to_vec();
            dependencies.sort_unstable();

            for dependency in dependencies {
                if dependency != "core" {
                    visit(dependency, available, marks, ordered)?;
                }
            }

            marks.insert(name, true);
            ordered.push(extension);

            Ok(())
        }

        let mut ordered = vec![core];
        let mut marks = HashMap::new();

        for name in available.keys() {
            visit(name, &available, &mut marks, &mut ordered)?;
        }

        let mut registry = Self {
            modules: HashMap::new(),
            aliases: HashMap::new(),
            extensions: ordered,
        };

        for (owner, extension) in registry.extensions.iter().enumerate() {
            for module in extension.modules {
                if module.name.split_once(':').is_none_or(|(namespace, path)| {
                    namespace.is_empty()
                        || (namespace.len() == 1 && namespace.as_bytes()[0].is_ascii_alphabetic())
                        || path.is_empty()
                        || path.starts_with('/')
                }) || module.name.starts_with('/')
                    || module.name.starts_with("npm:")
                    || module.name == "tuki:main"
                    || module.name.contains(['\\', '\0'])
                    || (owner != 0
                        && module.name.starts_with("tuki:")
                        && !module
                            .name
                            .starts_with(&format!("tuki:{}/", extension.name))
                        && !(module.access == Access::Strict
                            && module.name == format!("tuki:{}", extension.name)))
                {
                    return Err(invalid(format!(
                        "Invalid or reserved module name: {}",
                        module.name
                    )));
                }

                if registry
                    .modules
                    .insert(
                        module.name,
                        RegisteredModule {
                            descriptor: module,
                            owner,
                        },
                    )
                    .is_some()
                {
                    return Err(invalid(format!("Conflicting module name: {}", module.name)));
                }
            }
        }

        for extension in &registry.extensions {
            for module in extension.modules {
                if let Some(alias) = module.alias
                    && (module.access == Access::Strict
                        || alias.is_empty()
                        || alias.contains(['\\', '\0'])
                        || alias.contains(':')
                        || alias.starts_with('.')
                        || alias.starts_with('/')
                        || registry.modules.contains_key(alias)
                        || registry.aliases.insert(alias, module.name).is_some())
                {
                    return Err(invalid(format!(
                        "Conflicting or invalid module alias: {alias}"
                    )));
                }
            }

            for bootstrap in extension.bootstrap {
                let module = registry
                    .modules
                    .get(bootstrap)
                    .ok_or_else(|| invalid(format!("Invalid bootstrap module: {bootstrap}")))?;

                if registry.extensions[module.owner].name != extension.name {
                    return Err(invalid(format!(
                        "Bootstrap module belongs to another extension: {bootstrap}"
                    )));
                }
            }
        }

        Ok(registry)
    }

    /// Public `node:` modules. Prefix-only modules keep their `node:` prefix, as in Node.
    pub fn node_builtins(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .modules
            .values()
            .map(|module| module.descriptor)
            .filter(|module| module.access != Access::Private)
            .filter_map(|module| {
                let path = module.name.strip_prefix("node:")?;

                Some(match module.access {
                    Access::Strict => module.name.to_owned(),
                    _ => path.to_owned(),
                })
            })
            .collect();

        names.sort_unstable();

        names
    }

    pub fn is_node_builtin(&self, name: &str) -> bool {
        let canonical = if name.starts_with("node:") {
            name.to_owned()
        } else {
            format!("node:{name}")
        };

        self.modules.get(canonical.as_str()).is_some_and(|module| {
            let access = module.descriptor.access;

            access == Access::Public || (access == Access::Strict && name.starts_with("node:"))
        })
    }

    pub fn get(&self, name: &str) -> Option<&'static BuiltinModule> {
        self.modules.get(name).map(|module| module.descriptor)
    }

    pub fn resolve(&self, base: &str, name: &str) -> Option<Result<&'static str>> {
        let canonical = self.aliases.get(name).copied().unwrap_or(name);
        let target = self.modules.get(canonical)?;

        if target.descriptor.access == Access::Private {
            let allowed = self.modules.get(base).is_some_and(|importer| {
                if importer.owner == target.owner || target.owner == 0 {
                    return true;
                }

                let owner = &self.extensions[target.owner];
                let requester = &self.extensions[importer.owner];

                requester.dependencies.contains(&owner.name)
                    && owner.grants.contains(&requester.name)
            });

            if !allowed {
                return Some(Err(invalid(format!(
                    "Private module access denied: {canonical}"
                ))));
            }
        }

        Some(Ok(target.descriptor.name))
    }
}
