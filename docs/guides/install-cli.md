---
description: "Install the Hive CLI from a GitHub branch or commit into your Ubuntu WSL2 user's Cargo bin directory."
---

# Install the Hive CLI on Ubuntu WSL2

Hive is unreleased and available only for Hive developer dogfooding. Install the CLI directly from GitHub when you want `hive` on your Ubuntu user's PATH across projects. For isolated QA with a reviewed checkout, use the [WSL2 runbook](wsl2.md#install-from-a-reviewed-revision).

## Prepare Ubuntu

Run these steps inside your Ubuntu WSL2 shell. In Windows, `wsl --list --verbose` shows whether your Ubuntu distro is using WSL version 2. In Ubuntu, install Git, a native C compiler and linker, and TLS root certificates through your distro package manager. If you administer the distro, run:

```bash
sudo apt update
sudo apt install build-essential git ca-certificates
```

Install Linux Rustup in Ubuntu if needed, then use Hive's pinned toolchain. Cargo needs network access to GitHub and the Rust dependency registry. The toolchain for a different branch can be checked in that branch's `rust-toolchain.toml`. [Rustup installation](https://rust-lang.org/tools/install/) · [Hive toolchain pin](../../rust-toolchain.toml)

```bash
rustup toolchain install 1.100.0 --profile minimal
cargo +1.100.0 --version
```

## Install from GitHub

Run Cargo as your normal Ubuntu user. With standard Cargo settings it installs the `hive` package's executable at `$HOME/.cargo/bin/hive`. This is a per-user installation inside your WSL distro. It can be used from any directory in that user's shell and has no system-wide or Windows installation step.

Install from GitHub's default branch, currently `main`:

```bash
cargo +1.100.0 install --locked --git https://github.com/mols3131d/hive-system.git hive
```

To select a different GitHub branch, replace `BRANCH_NAME` with its exact name:

```bash
cargo +1.100.0 install --locked --git https://github.com/mols3131d/hive-system.git --branch BRANCH_NAME hive
```

Both commands target the same `hive` executable. `--locked` uses the selected commit's `Cargo.lock` for dependency resolution. A branch tip can advance independently of the dependency lockfile.

## Verify the executable and source

```bash
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
command -v hive
hive --version
cargo +1.100.0 install --list
```

Compare the path from `command -v hive` with the path Cargo reported during installation. Save the PATH line in your shell's startup file if needed. If you configure `CARGO_INSTALL_ROOT` or Cargo's `install.root`, use that root's `bin` directory instead. On `main`, the current version is `hive 0.0.1-dev`. Multiple commits can report that version.

Cargo's install output and package listing identify the Git source with a short commit ID. To record the full SHA, read the `hive` entry in Cargo's install metadata:

```bash
grep -F '"hive ' "${CARGO_HOME:-$HOME/.cargo}/.crates.toml"
```

With a custom install root, read `.crates.toml` in that root. Compare the SHA to the GitHub commit you intended to install. To select an exact reviewed commit available from GitHub, use its full SHA with `--rev` in place of branch selection:

```bash
cargo +1.100.0 install --locked --git https://github.com/mols3131d/hive-system.git --rev FULL_COMMIT_SHA hive
```

A later run of the branch command can replace the installed binary when Cargo resolves a new source commit, even if the package version is unchanged. Cargo can skip reinstalling when it resolves the same commit and the install settings match. Check the recorded SHA after each run. Use `--force` only if you intend to force Cargo to reinstall and overwrite the existing executable.

To use the CLI with an authorized workspace and its required runtime tools, follow [Get started with Hive](getting-started.md).
