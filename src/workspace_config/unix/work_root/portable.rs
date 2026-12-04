use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::cli::is_slug;
use crate::dolt::is_uuid;

use super::{
    Candidate, ErrorCode, HiveError, ScopedDirectory, ensure_directory, invalid, json_path,
    parse_strict_yaml, publish_file, read_explicit, require_version, untagged, validate_path,
};
use crate::local_path::xdg_base;

const BINDINGS: &str = "scope-bindings.yml";
const ATTACHMENTS: &str = "work-roots";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Portable {
    #[serde(deserialize_with = "untagged")]
    version: Value,
    #[serde(deserialize_with = "untagged")]
    pub(super) workspace_id: String,
    #[serde(deserialize_with = "untagged")]
    pub(super) area_id: String,
    #[serde(deserialize_with = "untagged")]
    pub(super) project_id: String,
}

impl Portable {
    pub(super) fn new(workspace_id: String, area_id: String, project_id: String) -> Self {
        Self {
            version: json!(1),
            workspace_id,
            area_id,
            project_id,
        }
    }

    pub(super) fn parse(bytes: &[u8]) -> Result<Self, HiveError> {
        let value: Self = parse_strict_yaml(bytes, "Portable work scope")?;
        require_version(&value.version, 1, "Portable work scope version")?;
        if !is_uuid(&value.workspace_id) {
            return Err(invalid(
                "Portable work scope requires an exact workspace UUID.",
            ));
        }
        super::validate_scope_ids(
            Some(&value.area_id),
            Some(&value.project_id),
            ErrorCode::InvalidConfig,
            "portable",
        )?;
        Ok(value)
    }

    pub(super) fn read(path: &Path) -> Result<Self, HiveError> {
        let (parent, name) = file_parts(path)?;
        let bytes = ScopedDirectory::open_absolute(parent)?
            .read(name)?
            .ok_or_else(|| {
                HiveError::new(
                    ErrorCode::NotFound,
                    "The portable work scope file is missing.",
                )
            })?;
        Self::parse(&bytes)
    }

    pub(super) fn export(&self, path: &Path) -> Result<(), HiveError> {
        let (parent, name) = file_parts(path)?;
        self.publish(&ScopedDirectory::open_absolute(parent)?, name)
    }

    fn publish(&self, parent: &ScopedDirectory, name: &OsStr) -> Result<(), HiveError> {
        // JSON is a YAML subset; only the version and canonical IDs are emitted.
        let bytes = serde_json::to_vec_pretty(self)
            .map_err(|_| invalid("Could not encode the portable scope."))?;
        publish_file(parent, name, &bytes)
    }
}

fn file_parts(path: &Path) -> Result<(&Path, &OsStr), HiveError> {
    validate_path(path)?;
    path.parent()
        .zip(path.file_name())
        .ok_or_else(|| invalid("Select a file path for the portable work scope."))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bindings {
    #[serde(deserialize_with = "untagged")]
    version: Value,
    workspaces: Vec<Binding>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    pub(super) alias: String,
    pub(super) workspace_id: String,
    pub(super) root: String,
    #[serde(default)]
    projects: HashMap<String, String>,
}

impl Binding {
    pub(super) fn verify(&self, candidate: &Candidate) -> Result<(), HiveError> {
        if candidate.root.path.as_os_str() != OsStr::new(&self.root)
            || candidate.workspace_id() != self.workspace_id
        {
            return Err(HiveError::new(
                ErrorCode::AuthorityUnverified,
                "The local scope binding does not match the canonical data root and descriptor UUID. Check hive/scope-bindings.yml and workspace status.",
            ).with_input("workspace", "scope-binding"));
        }
        Ok(())
    }

    pub(super) fn candidate(&self) -> Result<Candidate, HiveError> {
        let candidate = read_explicit(Path::new(&self.root)).map_err(|mut error| {
            error.add_hint("Check the bound data root in hive/scope-bindings.yml.");
            error.with_input("workspace", "scope-binding")
        })?;
        self.verify(&candidate)?;
        Ok(candidate)
    }

    pub(super) fn project(&self, selector: &str) -> Result<String, HiveError> {
        self.projects.get(selector).cloned().ok_or_else(|| {
            HiveError::new(
                ErrorCode::NotFound,
                "Unknown Project alias. Check the selected workspace's projects in hive/scope-bindings.yml or use its exact UUID.",
            ).with_input("project", "cli")
        })
    }

    pub(super) fn project_alias(&self, id: &str) -> Option<&str> {
        self.projects
            .iter()
            .find_map(|(alias, uuid)| (uuid == id).then_some(alias.as_str()))
    }
}

pub(super) struct Store(PathBuf);

impl Store {
    pub(super) fn discover(home: Option<&Path>) -> Option<Self> {
        xdg_base("XDG_CONFIG_HOME", home, ".config").map(|base| Self(base.join("hive")))
    }

    pub(super) fn required(home: Option<&Path>) -> Result<Self, HiveError> {
        Self::discover(home).ok_or_else(|| {
            invalid("Set an absolute XDG_CONFIG_HOME or HOME for portable work scopes.")
        })
    }

    pub(super) fn binding(&self, key: &str, by_uuid: bool) -> Result<Binding, HiveError> {
        if !by_uuid && !valid_alias(key) {
            return Err(HiveError::new(
                ErrorCode::InvalidArgument,
                "Use a lowercase kebab-case workspace alias.",
            )
            .with_input("workspace", "cli"));
        }
        let bytes = self.read(&self.0, OsStr::new(BINDINGS))?.ok_or_else(|| {
            invalid("Local scope bindings are missing. Define the workspace in hive/scope-bindings.yml.")
        })?;
        let bindings: Bindings = parse_strict_yaml(&bytes, "Local scope bindings")?;
        require_version(&bindings.version, 1, "Local scope bindings version")?;
        let mut aliases = HashSet::new();
        let mut uuids = HashSet::new();
        let mut roots = HashSet::new();
        for binding in &bindings.workspaces {
            let root = Path::new(&binding.root);
            validate_path(root)?;
            if !root.is_absolute()
                || root.components().any(|part| part == Component::ParentDir)
                || root.components().collect::<PathBuf>().as_os_str() != root.as_os_str()
                || !valid_alias(&binding.alias)
                || !is_uuid(&binding.workspace_id)
            {
                return Err(invalid(
                    "Each scope binding requires a canonical absolute root, workspace UUID and lowercase kebab-case alias.",
                ));
            }
            if !aliases.insert(&binding.alias)
                || !uuids.insert(&binding.workspace_id)
                || !roots.insert(root)
            {
                return Err(invalid(
                    "Duplicate workspace alias, UUID or root in hive/scope-bindings.yml. Use a single binding per workspace.",
                ));
            }
            let mut projects = HashSet::new();
            if binding.projects.iter().any(|(alias, uuid)| {
                !valid_alias(alias) || !super::is_uuid_v7(uuid) || !projects.insert(uuid)
            }) {
                return Err(invalid(
                    "Project aliases must be lowercase kebab-case and map one-to-one to UUIDv7 IDs within each workspace.",
                ));
            }
        }
        bindings.workspaces.into_iter().find(|binding| {
            key == if by_uuid { &binding.workspace_id } else { &binding.alias }
        }).ok_or_else(|| HiveError::new(
            ErrorCode::NotFound,
            "No local scope binding matches the selected workspace. Check the aliases and canonical UUIDs in hive/scope-bindings.yml.",
        ).with_input("workspace", "scope-binding"))
    }

    pub(super) fn attachment_path(&self, root: &Path) -> Result<PathBuf, HiveError> {
        let digest = Sha256::digest(json_path(root)?.as_bytes());
        Ok(self.0.join(ATTACHMENTS).join(format!("{digest:x}.yml")))
    }

    pub(super) fn attachment(&self, root: &Path) -> Result<Option<Portable>, HiveError> {
        let path = self.attachment_path(root)?;
        let (parent, name) = file_parts(&path)?;
        self.read(parent, name)?
            .as_deref()
            .map(Portable::parse)
            .transpose()
    }

    pub(super) fn attach(&self, root: &Path, selection: &Portable) -> Result<(), HiveError> {
        let dir = ScopedDirectory::open_absolute(&self.0)?;
        let attachments = ensure_directory(&dir, OsStr::new(ATTACHMENTS))?;
        let path = self.attachment_path(root)?;
        let (_, name) = file_parts(&path)?;
        selection.publish(&attachments, name)?;
        dir.directory_file().sync_all().map_err(|_| HiveError::new(
            ErrorCode::UnknownWriteOutcome,
            "The work-root attachment may have been saved. Inspect it with hive config show --scope work-root.",
        ))
    }

    fn read(&self, parent: &Path, name: &OsStr) -> Result<Option<Vec<u8>>, HiveError> {
        match std::fs::symlink_metadata(parent.join(name)) {
            Ok(_) => ScopedDirectory::open_absolute(parent)?.read(name),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(HiveError::new(
                ErrorCode::IoError,
                "Could not inspect the local portable scope store.",
            )),
        }
    }
}

fn valid_alias(value: &str) -> bool {
    value.len() <= 100 && is_slug(value) && !is_uuid(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_scope_accepts_only_the_version_and_canonical_ids() {
        let source = concat!(
            "version: 1\n",
            "workspace_id: 01900000-0000-4000-8000-000000000001\n",
            "area_id: 01900000-0000-7000-8000-000000000002\n",
            "project_id: 01900000-0000-7000-8000-000000000003\n",
        );
        let scope = Portable::parse(source.as_bytes()).unwrap();
        let serialized = serde_json::to_vec(&scope).unwrap();
        let loaded = Portable::parse(&serialized).unwrap();
        assert_eq!(loaded.workspace_id, scope.workspace_id);
        for invalid in [
            format!("{source}workspace_alias: unexpected\n"),
            format!("{source}root: /tmp/unexpected\n"),
            format!("{source}version: 1\n"),
            source.replace("version: 1", "version: '1'"),
            source.replace("7000", "4000"),
        ] {
            assert!(Portable::parse(invalid.as_bytes()).is_err(), "{invalid}");
        }
    }
}
