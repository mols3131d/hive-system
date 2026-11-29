use std::ffi::OsStr;
use std::io::{self, IsTerminal, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use rustix::fs::{Mode, mkdirat};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::cli::{ConfigSetupArgs, DoltTargetArgs};
use crate::config_file::MAX_FILE_BYTES;
use crate::dolt::{Snapshot, verify_scope_at};
use crate::workspace_status::{
    RuntimeTarget, with_exclusive_owned_snapshot, with_owned_snapshot, with_owned_target,
};

use super::{
    Candidate, CommonOptions, ConfigShowArgs, DoltTarget, ErrorCode, Format, HiveError, ScopeRef,
    ScopedDirectory, UserSource, absolute_env, current_dir, invalid, is_uuid_v7, json_path,
    output_source, parse_strict_yaml, read_explicit, read_user, require_version, resolve_path,
    untagged, validate_path,
};

const FILE: &str = ".local/hive/hive.yml";
const VERSION: u32 = 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    #[serde(deserialize_with = "untagged")]
    version: Value,
    work_root: String,
    workspace: String,
    workspace_id: String,
    area_id: String,
    project_id: String,
}

struct WorkRoot {
    directory: ScopedDirectory,
    source: &'static str,
    settings: Option<Vec<u8>>,
}

impl WorkRoot {
    fn open(path: &Path, source: &'static str) -> Result<Self, HiveError> {
        validate_path(path)?;
        let directory = ScopedDirectory::open_absolute(path)?;
        let settings = directory
            .read_bounded(
                &[
                    OsStr::new(".local"),
                    OsStr::new("hive"),
                    OsStr::new("hive.yml"),
                ],
                MAX_FILE_BYTES,
            )
            .map_err(|error| error.with_input("work_root", source))?;
        Ok(Self {
            directory,
            source,
            settings,
        })
    }

    fn discover(explicit: Option<&Path>, home: Option<&Path>) -> Result<Self, HiveError> {
        let cwd = current_dir()?;
        if let Some(path) = explicit {
            validate_path(path)?;
            let root = Self::open(&resolve_path(path, &cwd, home)?, "cli")?;
            if !cwd.starts_with(&root.directory.path) {
                return Err(invalid(
                    "The selected work root must contain the invocation directory.",
                ));
            }
            return Ok(root);
        }

        // An independent or linked worktree has its own .git entry. Never
        // follow its contents or inherit a setting outside this boundary.
        let mut git_root = None;
        for ancestor in cwd.ancestors() {
            let directory = ScopedDirectory::open_absolute(ancestor)?;
            if directory.contains(c".git")? {
                git_root = Some(ancestor);
                break;
            }
        }
        for ancestor in cwd.ancestors() {
            let source = match git_root {
                Some(_) => "git-worktree",
                None if ancestor == cwd => "current-directory",
                None => "ancestor",
            };
            // Probe the full name for existence only. A candidate is always
            // opened with the descriptor-relative, no-follow checks.
            match std::fs::symlink_metadata(ancestor.join(FILE)) {
                Ok(_) => return Self::open(ancestor, source),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                    ) => {}
                Err(_) => {
                    return Err(HiveError::new(
                        ErrorCode::IoError,
                        "Could not inspect the work-root settings path.",
                    )
                    .with_input("work_root", source));
                }
            }
            if Some(ancestor) == git_root {
                break;
            }
        }
        let (fallback, source) = git_root.map_or((cwd.as_path(), "current-directory"), |root| {
            (root, "git-worktree")
        });
        validate_path(fallback)?;
        Ok(Self {
            directory: ScopedDirectory::open_absolute(fallback)?,
            source,
            settings: None,
        })
    }

    fn saved(&self) -> Result<Saved, HiveError> {
        let Some(bytes) = &self.settings else {
            return Err(setup_required(self));
        };
        let config = parse_strict_yaml::<Saved>(bytes, "Work-root configuration")?;
        require_version(&config.version, VERSION, "Work-root configuration version")?;
        if self.directory.path != Path::new(&config.work_root) {
            return Err(invalid(
                "Work-root configuration belongs to a different canonical work root.",
            ));
        }
        let target = Path::new(&config.workspace);
        validate_path(target)?;
        if !target.is_absolute() {
            return Err(invalid(
                "The saved Hive workspace must be a canonical absolute path.",
            ));
        }
        validate_ids(
            &config.area_id,
            &config.project_id,
            ErrorCode::InvalidConfig,
        )?;
        Ok(config)
    }
}

fn setup_required(root: &WorkRoot) -> HiveError {
    invalid(format!(
        "Work-root setup is required in {}. Run hive config setup with --workspace PATH --area UUID --project UUID --workspace-id UUID --database NAME --port PORT. Use --work-root PATH to select the root explicitly.",
        root.directory.path.display(),
    ))
    .with_input("work_root", root.source)
}

fn validate_ids(area: &str, project: &str, code: ErrorCode) -> Result<(), HiveError> {
    if !is_uuid_v7(area) || !is_uuid_v7(project) {
        return Err(HiveError::new(
            code,
            "Select exact lowercase UUIDv7 Area and Project IDs.",
        ));
    }
    Ok(())
}

fn check_separation(root: &WorkRoot, workspace: &Candidate) -> Result<(), HiveError> {
    if root.directory.path.starts_with(&workspace.root.path)
        || workspace.root.path.starts_with(&root.directory.path)
    {
        return Err(invalid(
            "The work root and Hive data workspace must be separate directories.",
        ));
    }
    Ok(())
}

pub(crate) struct Effective {
    pub(crate) workspace: Candidate,
    workspace_source: &'static str,
    pub(crate) area: Option<String>,
    area_source: &'static str,
    pub(crate) project: Option<String>,
    project_source: &'static str,
}

impl Effective {
    fn select(
        root: &WorkRoot,
        options: &CommonOptions,
        area: Option<&str>,
        needs: ScopeNeeds,
    ) -> Result<Self, HiveError> {
        let saved = root.saved()?;
        let workspace = read_explicit(
            options
                .workspace
                .as_deref()
                .unwrap_or_else(|| Path::new(&saved.workspace)),
        )?;
        check_separation(root, &workspace)?;
        let same_workspace = workspace.root.path == Path::new(&saved.workspace);
        if same_workspace && workspace.workspace_id() != saved.workspace_id {
            return Err(HiveError::new(
                ErrorCode::AuthorityUnverified,
                "The saved workspace ID differs from the selected descriptor.",
            ));
        }
        if options.workspace.is_none() && !same_workspace {
            return Err(invalid("The saved Hive workspace path is not canonical."));
        }
        let scope = |required: bool, explicit: Option<&str>, stored: String| {
            if !required {
                Ok((None, "unused"))
            } else if let Some(value) = explicit {
                Ok((Some(value.to_owned()), "cli"))
            } else if same_workspace {
                Ok((Some(stored), "work-root"))
            } else {
                Err(HiveError::new(
                    ErrorCode::InvalidArgument,
                    "Supply the required Area or Project for the different workspace. Inspect settings with hive config show --scope work-root.",
                ))
            }
        };
        let project = options.project.as_ref().map(|id| id.as_str());
        let (area, area_source) = scope(needs.area, area, saved.area_id)?;
        let (project, project_source) = scope(needs.project, project, saved.project_id)?;
        check_explicit_ids(area.as_deref(), project.as_deref())?;
        Ok(Self {
            workspace,
            workspace_source: if options.workspace.is_some() {
                "cli"
            } else {
                "work-root"
            },
            area,
            area_source,
            project,
            project_source,
        })
    }

    fn verify(&self, snapshot: &mut Snapshot) -> Result<String, HiveError> {
        verify_scope_at(
            snapshot,
            None,
            self.area.as_deref().map(|id| ScopeRef {
                id,
                source: self.area_source,
            }),
            self.project.as_deref().map(|id| ScopeRef {
                id,
                source: self.project_source,
            }),
        )
        .map(|verified| verified.commit)
    }

    fn report(
        &self,
        root: &WorkRoot,
        options: &CommonOptions,
        user: Option<&UserSource>,
        format: Format,
        commit: Option<&str>,
    ) -> Result<Value, HiveError> {
        let format_source = output_source(options, user);
        let mut report = json!({
            "scope": "work-root",
            "work_root": json_path(&root.directory.path)?,
            "work_root_config": json_path(&root.directory.path.join(FILE))?,
            "workspace_root": json_path(&self.workspace.root.path)?,
            "workspace_id": self.workspace.workspace_id(),
            "policy_revision": self.workspace.policy_revision(),
            "descriptor": json_path(&self.workspace.root.path.join(crate::workspace_config::MARKER))?,
            "area_id": self.area,
            "project_id": self.project,
            "output_format": format.as_str(),
            "sources": {
                "work_root": root.source, "workspace": self.workspace_source,
                "workspace_id": "descriptor", "area": self.area_source, "project": self.project_source,
                "output_format": format_source
            },
            "verification": {
                "descriptor": "verified",
                "scope_membership": if commit.is_some() { "verified" } else { "unverified" },
            }
        });
        if let Some(commit) = commit {
            report["dolt_commit"] = json!(commit);
        }
        if let Some(user) = user.filter(|_| matches!(format_source, "global" | "user")) {
            report["user_config"] = json!(json_path(&user.path)?);
        }
        Ok(report)
    }
}

fn output_preferences(
    options: &CommonOptions,
    home: Option<&Path>,
    format: &mut Format,
) -> Result<Option<UserSource>, HiveError> {
    if options.format.is_some() {
        return Ok(None);
    }
    let user = read_user(home)?;
    if let Some(selected) = user.as_ref().and_then(|user| user.format) {
        *format = selected;
    }
    Ok(user)
}

pub(in crate::workspace_config) fn show(
    options: &CommonOptions,
    args: &ConfigShowArgs,
) -> (Format, Result<Value, HiveError>) {
    let mut format = options.format.unwrap_or_default();
    let result = (|| {
        let home = absolute_env("HOME");
        let user = output_preferences(options, home.as_deref(), &mut format)?;
        let root = WorkRoot::discover(options.work_root.as_deref(), home.as_deref())?;
        let effective = Effective::select(
            &root,
            options,
            args.area.as_deref(),
            ScopeNeeds {
                area: true,
                project: true,
            },
        )?;
        if args.verify_runtime {
            let assertions = RuntimeTarget::registered(&args.dolt_target)?;
            return with_owned_target(&effective.workspace, assertions, |snapshot, endpoint| {
                let commit = effective.verify(snapshot)?;
                let mut report =
                    effective.report(&root, options, user.as_ref(), format, Some(&commit))?;
                report["runtime_target"] = json!({
                    "workspace_id": endpoint.workspace_id,
                    "database": endpoint.database,
                    "port": endpoint.port.get(),
                });
                report["sources"]["runtime_target"] = json!("owned-runtime");
                Ok(report)
            });
        }
        let commit = if args.dolt_target.has_any() {
            let target = DoltTarget::parse(&args.dolt_target)?;
            Some(with_owned_snapshot(
                &effective.workspace,
                target,
                |snapshot| effective.verify(snapshot),
            )?)
        } else {
            None
        };
        effective.report(&root, options, user.as_ref(), format, commit.as_deref())
    })();
    (format, result)
}

pub(in crate::workspace_config) fn setup(
    options: &CommonOptions,
    args: &ConfigSetupArgs,
) -> (Format, Result<Value, HiveError>) {
    let mut format = options.format.unwrap_or_default();
    let result = (|| {
        let home = absolute_env("HOME");
        let user = output_preferences(options, home.as_deref(), &mut format)?;
        let root = WorkRoot::discover(options.work_root.as_deref(), home.as_deref())?;
        if root.settings.is_some() {
            return Err(HiveError::new(
                ErrorCode::AlreadyExists,
                "This work root already has settings. Inspect them with hive config show --scope work-root.",
            ));
        }
        let project = options.project.as_ref().map(|project| project.as_str());
        let (workspace, area, project) =
            match (options.workspace.as_deref(), args.area.as_deref(), project) {
                (Some(workspace), Some(area), Some(project)) => {
                    (workspace.to_owned(), area.to_owned(), project.to_owned())
                }
                _ if format == Format::Text
                    && io::stdin().is_terminal()
                    && io::stderr().is_terminal() =>
                {
                    let user = match user.as_ref() {
                        Some(config) => Some(resolve_default(config, home.as_deref())?),
                        None if options.workspace.is_none() => read_user(home.as_deref())?
                            .as_ref()
                            .map(|config| resolve_default(config, home.as_deref()))
                            .transpose()?,
                        None => None,
                    }
                    .flatten();
                    let workspace = match options.workspace.as_deref() {
                        Some(workspace) => workspace.to_owned(),
                        None => {
                            if let Some(path) = user {
                                eprintln!("Global workspace candidate: {}", json_path(&path)?);
                            }
                            PathBuf::from(prompt("Hive data workspace path")?)
                        }
                    };
                    let area = choose_id(args.area.as_deref(), "Area UUID")?;
                    let project = choose_id(project, "Project UUID")?;
                    (workspace, area, project)
                }
                _ => return Err(setup_required(&root)),
            };
        validate_ids(&area, &project, ErrorCode::InvalidArgument)?;
        let target = setup_target(&args.dolt_target)?;
        let workspace = read_explicit(&workspace)?;
        check_separation(&root, &workspace)?;
        let effective = Effective {
            workspace,
            workspace_source: "cli",
            area: Some(area),
            area_source: "cli",
            project: Some(project),
            project_source: "cli",
        };
        with_exclusive_owned_snapshot(
            &effective.workspace,
            target,
            |snapshot| effective.verify(snapshot),
            |commit| {
                let report =
                    effective.report(&root, options, user.as_ref(), format, Some(&commit))?;
                publish(&root, &effective)?;
                Ok(report)
            },
        )
    })();
    (format, result)
}

fn setup_target(args: &DoltTargetArgs) -> Result<DoltTarget<'_>, HiveError> {
    if args.workspace_id.is_none() || args.database.is_none() || args.port.is_none() {
        return Err(HiveError::new(
            ErrorCode::InvalidArgument,
            "Config setup requires the running workspace's --workspace-id UUID --database NAME --port PORT.",
        ));
    }
    DoltTarget::parse(args)
}

fn resolve_default(config: &UserSource, home: Option<&Path>) -> Result<Option<PathBuf>, HiveError> {
    config
        .workspace
        .as_deref()
        .map(|path| resolve_path(path, super::config_parent(&config.path), home))
        .transpose()
}

fn choose_id(value: Option<&str>, label: &str) -> Result<String, HiveError> {
    value.map_or_else(|| prompt(label), |value| Ok(value.to_owned()))
}

fn prompt(label: &str) -> Result<String, HiveError> {
    eprint!("{label}: ");
    io::stderr().flush().map_err(io_error)?;
    let mut input = String::new();
    io::stdin().read_line(&mut input).map_err(io_error)?;
    if input.trim().is_empty() {
        return Err(HiveError::new(
            ErrorCode::InvalidArgument,
            "Setup cancelled before saving the work-root settings.",
        ));
    }
    Ok(input.trim().to_owned())
}

fn publish(root: &WorkRoot, effective: &Effective) -> Result<(), HiveError> {
    // JSON string scalars are valid quoted YAML scalars and escape paths.
    let work_root = json!(json_path(&root.directory.path)?);
    let workspace = json!(json_path(&effective.workspace.root.path)?);
    let data = format!(
        "version: {VERSION}\nwork_root: {work_root}\nworkspace: {workspace}\nworkspace_id: {}\narea_id: {}\nproject_id: {}\n",
        effective.workspace.workspace_id(),
        effective.area.as_deref().expect("setup Area"),
        effective.project.as_deref().expect("setup Project"),
    );
    if data.len() > MAX_FILE_BYTES {
        return Err(invalid(
            "The work-root settings exceed the configuration size limit.",
        ));
    }
    let local = ensure_directory(&root.directory, OsStr::new(".local"))?;
    let hive = ensure_directory(&local, OsStr::new("hive"))?;
    let dir = PathBuf::from(format!(
        "/proc/self/fd/{}",
        hive.directory_file().as_raw_fd()
    ));
    let mut staged = tempfile::NamedTempFile::new_in(&dir).map_err(io_error)?;
    staged.write_all(data.as_bytes()).map_err(io_error)?;
    staged.as_file().sync_all().map_err(io_error)?;

    let current = ScopedDirectory::open_absolute(&hive.path)?;
    if !hive.same_directory(&current)? {
        return Err(HiveError::new(
            ErrorCode::ConcurrentChange,
            "The work-root settings directory changed during setup.",
        ));
    }
    staged
        .persist_noclobber(dir.join("hive.yml"))
        .map_err(|error| {
            if error.error.kind() == io::ErrorKind::AlreadyExists {
                HiveError::new(
                    ErrorCode::AlreadyExists,
                    "This work root already has settings.",
                )
            } else {
                io_error(error.error)
            }
        })?;
    for directory in [&hive, &local, &root.directory] {
        directory.directory_file().sync_all().map_err(|_| {
            HiveError::new(ErrorCode::UnknownWriteOutcome, "The work-root settings may have been saved. Inspect them with hive config show --scope work-root.")
        })?;
    }
    Ok(())
}

fn ensure_directory(parent: &ScopedDirectory, name: &OsStr) -> Result<ScopedDirectory, HiveError> {
    match mkdirat(parent.directory_file(), name, Mode::RWXU) {
        Ok(()) | Err(rustix::io::Errno::EXIST) => {}
        Err(error) => return Err(io_error(error.into())),
    }
    let owned = parent.require_child_directory(name)?;
    let metadata = owned.directory_file().metadata().map_err(io_error)?;
    // SAFETY: geteuid has no arguments and reads the caller's effective identity.
    let uid = unsafe { libc::geteuid() };
    if metadata.uid() != uid || metadata.mode() & 0o022 != 0 {
        return Err(invalid(
            "The work-root settings directory must be owned by the caller and protected from other users' writes.",
        ));
    }
    Ok(owned)
}

fn io_error(_: io::Error) -> HiveError {
    HiveError::new(
        ErrorCode::IoError,
        "Could not read setup input or save work-root settings.",
    )
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ScopeNeeds {
    pub(crate) area: bool,
    pub(crate) project: bool,
}

fn check_explicit_ids(area: Option<&str>, project: Option<&str>) -> Result<(), HiveError> {
    if area.into_iter().chain(project).any(|id| !is_uuid_v7(id)) {
        return Err(HiveError::new(
            ErrorCode::InvalidArgument,
            "Select exact lowercase UUIDv7 Area and Project IDs.",
        ));
    }
    Ok(())
}

pub(crate) fn resolve_records(
    options: &CommonOptions,
    area: Option<&str>,
    needs: ScopeNeeds,
    format: &mut Format,
) -> Result<Effective, HiveError> {
    let home = absolute_env("HOME");
    output_preferences(options, home.as_deref(), format)?;
    let selected_area = area.filter(|_| needs.area);
    let selected_project = options
        .project
        .as_ref()
        .map(|id| id.as_str())
        .filter(|_| needs.project);
    if let Some(workspace) = options.workspace.as_deref()
        && options.work_root.is_none()
        && (!needs.area || selected_area.is_some())
        && (!needs.project || selected_project.is_some())
    {
        check_explicit_ids(selected_area, selected_project)?;
        return Ok(Effective {
            workspace: read_explicit(workspace)?,
            workspace_source: "cli",
            area: selected_area.map(str::to_owned),
            area_source: "cli",
            project: selected_project.map(str::to_owned),
            project_source: "cli",
        });
    }
    let root = WorkRoot::discover(options.work_root.as_deref(), home.as_deref())?;
    Effective::select(&root, options, area, needs)
}
