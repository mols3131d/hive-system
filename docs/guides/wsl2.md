---
description: "Install a reviewed Hive CLI in Ubuntu WSL2, reuse an owned Dolt runtime, and verify a local backup and inactive restore."
---

# Install and run Hive on WSL2

Use this procedure in an existing Ubuntu WSL2 distro. In Windows, `wsl --list --verbose` should show version `2` for that distro. In Linux, check `uname -r` and `findmnt -T "$HOME"`. Hive bootstrap requires Linux 5.11 or later with procfs. The owned runtime also uses pidfds and the Dolt storage lock. Use a writable directory on Linux ext4 for the workspace, runtime state, backup and restore. Keep these under the Linux home directory, outside Git worktrees and Windows mounts. Use a fresh directory and synthetic records for a trial.

## Prepare the Linux tools

| Tool | What to prepare |
| --- | --- |
| Git | Use a reviewed Ubuntu Git package from a trusted distro repository, or build a verified upstream source release with a user-owned `make prefix=… install` destination and the build dependencies listed in the [Git source instructions](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git). Verify the Linux executable with `git --version`. Git 2.56.1 was pinned for this runbook's verification. Hive's preflight reports the Git version and accepts numeric dotted releases. |
| Rust and Cargo | Use the checkout's [Rust toolchain pin](../../rust-toolchain.toml), currently 1.100.0. If needed, download and review the [official Rustup installer](https://rust-lang.org/tools/install/) for Linux. Use `--no-modify-path --profile minimal --default-toolchain 1.100.0` with user-owned [`CARGO_HOME` and `RUSTUP_HOME`](https://rust-lang.github.io/rustup/installation/index.html#choosing-where-to-install). Use `rustup which --toolchain 1.100.0 cargo` to locate the toolchain's bin directory. Verify `cargo --version` and `rustc --version`. |
| Dolt | Download the Linux archive for the distro architecture from [Dolt v2.7.6](https://github.com/dolthub/dolt/releases/tag/v2.7.6). For x86_64 choose `dolt-linux-amd64.tar.gz`. Compare `sha256sum` of the archive with its published release asset digest, then extract it into a user-owned tools directory. Use the archive's `bin/dolt` directly. Hive requires exactly 2.7.6 for the verified schema and owned runtime. |

The build needs a native C compiler and linker, plus access to the locked Cargo dependencies through an approved registry or cache. Check `command -v cc ld`. Run the installed binary on the matching Linux architecture. The Ubuntu build uses glibc and libgcc. Use `ldd` on the executable to check that its libraries resolve. Init, backup, and restore look up Git and Dolt on absolute PATH entries. Start takes an absolute Dolt executable path. Python 3 is used below to read CLI JSON. On a distro missing system dependencies, arrange provisioning with its administrator. The Hive install and runtime steps use user-owned directories and an unprivileged loopback port.

## Install from a reviewed revision

Select an absolute path to a clean checkout at the approved full source SHA. Set the tool paths to the reviewed executables. Use the following in an Ubuntu Bash shell. Save the value of `root` for future sessions.

```bash
source_tree=/absolute/path/to/reviewed/hive-system
source_sha=FULL_REVIEWED_COMMIT_SHA
git_bin=/absolute/path/to/git/bin
rust_bin=/absolute/path/to/pinned/rust/bin
dolt=/absolute/path/to/dolt-linux-amd64/bin/dolt
root=$(mktemp -d "$HOME/hive-wsl2.XXXXXXXX")

env -i HOME="$root/home" XDG_CONFIG_HOME="$root/config" \
  XDG_DATA_HOME="$root/data" XDG_STATE_HOME="$root/state" \
  XDG_RUNTIME_DIR="$root/runtime" CARGO_HOME="$root/cargo" \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  PATH="$git_bin:${dolt%/*}:$rust_bin:/usr/bin:/bin" \
  source_tree="$source_tree" source_sha="$source_sha" root="$root" dolt="$dolt" \
  /bin/bash --noprofile --norc
```

In that shell, verify the source and install into the private root. Record the source SHA, executable path, version and SHA-256 together.

```bash
set -euo pipefail
umask 077
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR"
cd "$source_tree"
test "$(git rev-parse HEAD)" = "$source_sha"
test -z "$(git status --porcelain)"
git rev-parse HEAD
git --version
rustc --version
cargo --version
cargo install --locked --path . --root "$root/install"
hive="$root/install/bin/hive"
test -x "$hive"
test "$("$hive" --version)" = "hive 0.0.1-dev"
"$hive" --version
sha256sum "$hive"
```

## Initialize and register once

The dry preflight checks the empty directory, filesystem, lock and the Git/Dolt versions. The init command registers the resulting canonical root for local runtime use.

```bash
cd "$root"
ws="$root/workspace"
mkdir "$ws"
"$hive" --json workspace doctor --target "$ws"
"$hive" --json workspace init --target "$ws" --register-runtime
```

## Start, inspect and stop

Run this block each time you need the runtime. In a new shell, use the same `root`, tool paths and clean-shell command from the install section. Pick a free loopback port in 1024–65535. Turn off shell tracing before reading the per-launch password file, and keep the launch response local.

```bash
set -euo pipefail
set +x
umask 077
cd "$root"
hive="$root/install/bin/hive"
ws="$root/workspace"
port=33307

field() {
  python3 -c 'import json, sys; print(json.load(sys.stdin)["data"][sys.argv[1]])' "$1"
}
status=$("$hive" --json workspace status --workspace "$ws")
id=$(field workspace_id <<< "$status")
launch=$("$hive" --json workspace start --workspace "$ws" --dolt-bin "$dolt" --port "$port")
db=$(field database <<< "$launch")
reader_user=$(field reader_user <<< "$launch")
reader_file=$(field reader_password_file <<< "$launch")

as_reader() {
  HIVE_DOLT_USER="$reader_user" HIVE_DOLT_PASSWORD="$(<"$reader_file")" \
    "$hive" --json "$@" --workspace-id "$id" --database "$db" --port "$port"
}
as_reader workspace status --workspace "$ws"
as_reader workspace doctor --workspace "$ws"
as_reader validate --all
```

Use the returned committed identity and validation results for the selected run. Status observes the recorded process and endpoint. Start verifies ownership of the store lock and loopback listener. When finished, stop the owned process and check that the response reports `process_exit: pidfd_verified`.

```bash
"$hive" --json workspace stop --workspace "$ws"
unset launch reader_user reader_file
```

For a restart, repeat the start block with the same root and registration. Check that the workspace UUID and committed revision match when no work has changed. Reader credentials belong to a single launch. If a port is occupied, select another free port. If an existing launch record or pending request blocks start, inspect the workspace status and follow the [owned runtime and recovery contract](../architecture/dolt-workspace-contract.md#workspace-start-stop-and-recovery).

## Back up and restore separately

With the registered workspace stopped, ensure Dolt main and the Soul Git repository are clean, editors are quiescent, and there are no active Claims or pending requests. Use new paths outside the workspace and its local state.

```bash
backup="$root/backup"
restored="$root/restored"
"$hive" --json backup create --workspace "$ws" --destination "$backup"
"$hive" --json backup restore --source "$backup" --target "$restored"
```

Compare the restore's `workspace_id`, `db_commit` and `asset_commit` with the source backup manifest's `workspace_id`, `dolt_commit` and `asset_git_commit`. Restore reports `active_root: inactive` and preserves the original registration. Default backup and restore omit conversations. Carrying conversations requires `--include-conversations` at both stages and a format-2 manifest. Keep backups private and use the [backup and restore reference](../development/README.md#create-a-local-workspace-backup) for integrity checks, existing targets, and conversation options.
