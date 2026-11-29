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
use crate::workspace_config::ScopeNeeds;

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
        let open = || {
            validate_path(path)?;
            let directory = ScopedDirectory::open_absolute(path)?;
            let settings = directory.read_bounded(
                &[
                    OsStr::new(".local"),
                    OsStr::new("hive"),
                    OsStr::new("hive.yml"),
                ],
                MAX_FILE_BYTES,
            )?;
            Ok(Self {
                directory,
                source,
                settings,
            })
        };
        open().map_err(|error| work_root_error(error, path, source))
    }

    fn discover(explicit: Option<&Path>, home: Option<&Path>) -> Result<Self, HiveError> {
        let cwd = current_dir()?;
        if let Some(path) = explicit {
            validate_path(path)?;
            let root = Self::open(&resolve_path(path, &cwd, home)?, "cli")?;
            if !cwd.starts_with(&root.directory.path) {
                return Err(work_root_error(
                    invalid("The selected work root must contain the invocation directory."),
                    &root.directory.path,
                    root.source,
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
                    return Err(work_root_error(
                        HiveError::new(
                            ErrorCode::IoError,
                            "Could not inspect the work-root settings path.",
                        ),
                        ancestor,
                        source,
                    ));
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
        validate_scope_ids(
            Some(&config.area_id),
            Some(&config.project_id),
            ErrorCode::InvalidConfig,
            "work-root",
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

fn validate_scope_ids(
    area: Option<&str>,
    project: Option<&str>,
    code: ErrorCode,
    source: &'static str,
) -> Result<(), HiveError> {
    for (id, kind, label) in [(area, "area", "Area"), (project, "project", "Project")] {
        if id.is_some_and(|id| !is_uuid_v7(id)) {
            return Err(HiveError::new(
                code,
                format!("Select an exact lowercase UUIDv7 {label} ID."),
            )
            .with_input(kind, source));
        }
    }
    Ok(())
}

fn diagnostic_path(path: &Path) -> String {
    if validate_path(path).is_err() {
        return "PATH".into();
    }
    format!(
        "'{}'",
        path.to_str()
            .expect("validated path")
            .replace('\'', "'\\''")
    )
}

fn work_root_error(mut error: HiveError, path: &Path, source: &'static str) -> HiveError {
    error.add_hint(&format!(
        "Inspect the selected work root with hive config show --scope work-root --work-root {} --json.",
        diagnostic_path(path),
    ));
    if error.input.is_some() {
        error
    } else {
        error.with_input("work_root", source)
    }
}

fn workspace_inspection(workspace: &Path) -> String {
    let workspace = diagnostic_path(workspace);
    format!(
        "Inspect the selected workspace with hive config show --scope workspace --workspace {workspace} --json. Check its registered launch with hive workspace status --workspace {workspace} --json."
    )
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
    work_root: Option<PathBuf>,
    saved_workspace: bool,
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
        let saved = root
            .saved()
            .map_err(|error| work_root_error(error, &root.directory.path, root.source))?;
        let workspace_source = if options.workspace.is_some() {
            "cli"
        } else {
            "work-root"
        };
        let workspace_path = options
            .workspace
            .as_deref()
            .unwrap_or_else(|| Path::new(&saved.workspace));
        let selection_error = |mut error: HiveError| {
            error.add_hint(&workspace_inspection(workspace_path));
            work_root_error(
                error.with_input("workspace", workspace_source),
                &root.directory.path,
                root.source,
            )
        };
        let workspace = read_explicit(workspace_path).map_err(selection_error)?;
        check_separation(root, &workspace).map_err(selection_error)?;
        let same_workspace = workspace.root.path == Path::new(&saved.workspace);
        if same_workspace && workspace.workspace_id() != saved.workspace_id {
            return Err(selection_error(HiveError::new(
                ErrorCode::AuthorityUnverified,
                "The saved workspace ID differs from the selected descriptor.",
            )));
        }
        if options.workspace.is_none() && !same_workspace {
            return Err(selection_error(invalid(
                "The saved Hive workspace path is not canonical.",
            )));
        }
        let scope = |selector: Option<&str>, explicit: Option<&str>, stored: String, kind| {
            let Some(selector) = selector else {
                return Ok((None, "unused"));
            };
            if let Some(value) = explicit {
                Ok((Some(value.to_owned()), "cli"))
            } else if same_workspace {
                Ok((Some(stored), "work-root"))
            } else {
                let mut error = HiveError::new(
                    ErrorCode::InvalidArgument,
                    format!("Supply {selector} for the explicitly selected workspace. Saved scope belongs to another workspace."),
                ).with_input(kind, "cli");
                error.add_hint(&workspace_inspection(&workspace.root.path));
                Err(work_root_error(error, &root.directory.path, root.source))
            }
        };
        let project = options.project.as_ref().map(|id| id.as_str());
        let (area, area_source) = scope(needs.area, area, saved.area_id, "area")?;
        let (project, project_source) = scope(needs.project, project, saved.project_id, "project")?;
        let selected = Self {
            workspace,
            workspace_source,
            work_root: Some(root.directory.path.clone()),
            saved_workspace: same_workspace,
            area,
            area_source,
            project,
            project_source,
        };
        validate_scope_ids(
            selected.area.as_deref(),
            selected.project.as_deref(),
            ErrorCode::InvalidArgument,
            "cli",
        )
        .map_err(|mut error| {
            selected.add_inspection(
                &mut error,
                selected
                    .area_ref()
                    .filter(|scope| scope.source == "cli")
                    .map(|scope| scope.id),
                selected
                    .project_ref()
                    .filter(|scope| scope.source == "cli")
                    .map(|scope| scope.id),
            );
            error
        })?;
        Ok(selected)
    }

    pub(crate) fn area_ref(&self) -> Option<ScopeRef<'_>> {
        self.area.as_deref().map(|id| ScopeRef {
            id,
            source: self.area_source,
        })
    }

    pub(crate) fn project_ref(&self) -> Option<ScopeRef<'_>> {
        self.project.as_deref().map(|id| ScopeRef {
            id,
            source: self.project_source,
        })
    }

    pub(crate) fn add_inspection(
        &self,
        error: &mut HiveError,
        cli_area: Option<&str>,
        cli_project: Option<&str>,
    ) {
        let area = cli_area.filter(|id| is_uuid_v7(id));
        let project = cli_project.filter(|id| is_uuid_v7(id));
        let mut overrides = String::new();
        if let Some(area) = area {
            overrides.push_str(&format!(" --area {area}"));
        }
        if let Some(project) = project {
            overrides.push_str(&format!(" --project {project}"));
        }
        let workspace = diagnostic_path(&self.workspace.root.path);
        error.add_hint(&format!(
            "The selected workspace is {workspace} (source {}).",
            self.workspace_source,
        ));
        if let Some(root) = &self.work_root
            && (self.saved_workspace || (area.is_some() && project.is_some()))
        {
            let root = diagnostic_path(root);
            let workspace_override = if self.workspace_source == "cli" {
                format!(" --workspace {workspace}")
            } else {
                String::new()
            };
            error.add_hint(&format!("Inspect the selected inputs with hive config show --scope work-root --work-root {root}{workspace_override}{overrides} --json. Add --verify-runtime to check the registered endpoint."));
        } else {
            if let Some(root) = &self.work_root {
                error.add_hint(&format!(
                    "The selected work root is {}.",
                    diagnostic_path(root)
                ));
            }
            error.add_hint(&workspace_inspection(&self.workspace.root.path));
            if !overrides.is_empty() {
                error.add_hint(&format!("The command selected{}.", overrides));
            }
        }
    }

    fn verify(&self, snapshot: &mut Snapshot) -> Result<String, HiveError> {
        verify_scope_at(snapshot, None, self.area_ref(), self.project_ref())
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
                area: Some("--area"),
                project: Some("--project"),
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
        validate_scope_ids(
            Some(&area),
            Some(&project),
            ErrorCode::InvalidArgument,
            "cli",
        )?;
        let target = setup_target(&args.dolt_target)?;
        let workspace = read_explicit(&workspace)?;
        check_separation(&root, &workspace)?;
        let effective = Effective {
            workspace,
            workspace_source: "cli",
            work_root: Some(root.directory.path.clone()),
            saved_workspace: true,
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

pub(crate) fn record_output_preferences(
    options: &CommonOptions,
    format: &mut Format,
) -> Result<(), HiveError> {
    output_preferences(options, absolute_env("HOME").as_deref(), format).map(|_| ())
}

pub(crate) fn resolve_records(
    options: &CommonOptions,
    area: Option<&str>,
    needs: ScopeNeeds,
) -> Result<Effective, HiveError> {
    let home = absolute_env("HOME");
    let selected_area = area.filter(|_| needs.area.is_some());
    let selected_project = options
        .project
        .as_ref()
        .map(|id| id.as_str())
        .filter(|_| needs.project.is_some());
    if let Some(workspace) = options.workspace.as_deref()
        && options.work_root.is_none()
        && (needs.area.is_none() || selected_area.is_some())
        && (needs.project.is_none() || selected_project.is_some())
    {
        validate_scope_ids(
            selected_area,
            selected_project,
            ErrorCode::InvalidArgument,
            "cli",
        )?;
        let workspace = read_explicit(workspace).map_err(|mut error| {
            error.add_hint(&workspace_inspection(workspace));
            error.with_input("workspace", "cli")
        })?;
        return Ok(Effective {
            workspace,
            workspace_source: "cli",
            work_root: None,
            saved_workspace: false,
            area: selected_area.map(str::to_owned),
            area_source: "cli",
            project: selected_project.map(str::to_owned),
            project_source: "cli",
        });
    }
    let root = WorkRoot::discover(options.work_root.as_deref(), home.as_deref())?;
    Effective::select(&root, options, area, needs)
}
