#!/usr/bin/python3
"""Operate a named, synthetic Hive CLI sandbox on Ubuntu WSL2."""

import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
import uuid


SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
SHA = re.compile(r"[0-9a-f]{40}")
SEED = Path(__file__).resolve().parents[1] / "tests/fixtures/workspace-scope.sql"
AREA = "01900000-0000-7000-8000-000000000002"
PROJECT = "01900000-0000-7000-8000-000000000005"
REVISION = "01900000-0000-7000-8000-000000000007"
UID = os.getuid()


class QAError(Exception):
    pass


def slug(value):
    if len(value) > 40 or not SLUG.fullmatch(value):
        raise QAError("Expected a slug of up to 40 lowercase letters, digits and separating hyphens.")
    return value


def identity(path):
    info = path.stat()
    return [info.st_dev, info.st_ino]


def canonical(path):
    if not path.is_absolute() or path.resolve() != path:
        raise QAError(f"Expected an absolute path without symlinks or traversal: {path}")
    return path


def private_dir(path, create=False):
    canonical(path)
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != UID or info.st_mode & 0o077:
        raise QAError(f"Expected a private directory owned by the operator: {path}")
    return path


def regular(path):
    canonical(path)
    if not path.is_file():
        raise QAError(f"Expected a regular file: {path}")
    return path


def digest(path):
    with regular(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(path):
    return json.loads(regular(path).read_text(encoding="utf-8"))


def write_json(path, value):
    staged = path.with_name(f".{path.name}-{uuid.uuid4().hex}")
    with staged.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    staged.replace(path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_settings(path):
    if not path.exists() and not path.is_symlink():
        return {}
    if regular(path).stat().st_size > 4096:
        raise QAError(".env exceeds 4096 bytes.")
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, separator, value = line.partition("=")
        if not separator or key not in {"HIVE_QA_WORK", "HIVE_QA_PORT"} or key in values:
            raise QAError(".env permits only literal, nonduplicate HIVE_QA_WORK and HIVE_QA_PORT entries.")
        if key == "HIVE_QA_WORK":
            values[key] = slug(value)
        else:
            if not re.fullmatch(r"[0-9]{4,5}", value) or not 1024 <= int(value) <= 65535:
                raise QAError("HIVE_QA_PORT must be an integer from 1024 through 65535.")
            values[key] = int(value)
    return values


def loopback_port(requested):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        try:
            listener.bind(("127.0.0.1", requested or 0))
        except OSError as error:
            raise QAError(f"Cannot bind fixture loopback port {requested}: {error.strerror}.") from error
        return listener.getsockname()[1]


class Sandbox:
    def __init__(self, root, name, command, record=None, fixture=None):
        self.root = root
        self.marker = root / ".hive-qa.json"
        self.origin = {"format": 1, "slug": name, "root": str(root), "identity": identity(root), "uid": UID}
        if self.marker.exists() or self.marker.is_symlink():
            self.meta = read_json(self.marker)
            if any(self.meta.get(key) != value for key, value in self.origin.items()):
                raise QAError("Sandbox metadata belongs to a different root or name.")
        else:
            self.meta = {**self.origin, "phase": "empty"}
        self.record = record
        self.fixture = fixture or {"area": AREA, "project": PROJECT, "revision": REVISION}
        if self.meta["phase"] != "empty":
            self.fixture = self.meta.get("fixture", self.fixture)
        self.evidence = None
        if self.record is None:
            self.evidence = private_dir(root / "evidence", create=True)
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            self.log = private_dir(self.evidence / f"{stamp}-{uuid.uuid4().hex[:10]}-{command}", create=True)
            print(f"Private evidence: {self.log}", file=sys.stderr)
        self.index = 0
        self.workspace = self.root / ".local/share/hive-qa/workspace"
        self.env = {
            "HOME": str(self.root / "home"),
            "XDG_CONFIG_HOME": str(self.root / ".config"),
            "XDG_DATA_HOME": str(self.root / ".local/share"),
            "XDG_STATE_HOME": str(self.root / ".local/state"),
            "XDG_CACHE_HOME": str(self.root / ".cache"),
            "XDG_RUNTIME_DIR": str(self.root / "runtime"),
            "TMPDIR": str(self.root / "tmp"),
            "DOLT_ROOT_PATH": str(self.root / "home"),
            "DOLT_DISABLE_VERSION_CHECKS": "true",
            "DOLT_DISABLE_EVENT_FLUSH": "true",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "PATH": f"{self.root / 'bin'}:/usr/bin:/bin",
            "LANG": "C.UTF-8",
        }
        self.bin = self.root / "bin"
        self.hive = self.bin / "hive"
        self.dolt = self.bin / "dolt"
        if self.meta["phase"] != "empty":
            self.work = self.root / "workspaces" / slug(self.meta["work"])

    def save(self, **updates):
        self.meta.update(updates)
        write_json(self.marker, self.meta)

    def invoke(self, name, argv, cwd=None, credentials=None):
        self.index += 1
        if self.record is not None:
            return self.record(name, argv, cwd or self.root, self.env, credentials)
        prefix = self.log / f"{self.index:02d}-{name}"
        args = [str(arg) for arg in argv]
        cwd = canonical(cwd or self.root)
        write_json(prefix.with_suffix(".command.json"), {"argv": args, "cwd": str(cwd), "environment": self.env})
        with prefix.with_suffix(".stdout").open("xb") as stdout, prefix.with_suffix(".stderr").open("xb") as stderr:
            try:
                result = subprocess.run(args, cwd=cwd, env={**self.env, **(credentials or {})},
                                        stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, check=False)
                code = result.returncode
            except OSError as error:
                stderr.write(f"{error}\n".encode())
                code = 126
        prefix.with_suffix(".exit").write_text(f"{code}\n", encoding="ascii")
        return code, prefix.with_suffix(".stdout").read_bytes(), prefix.with_suffix(".stderr").read_bytes()

    def checked(self, name, argv, cwd=None, credentials=None):
        code, stdout, stderr = self.invoke(name, argv, cwd, credentials)
        if code:
            message = (stdout + stderr).decode("utf-8", errors="replace").strip()
            raise QAError(f"{name} exited {code}: {message}")
        return stdout

    def lifecycle(self, verb, *args, credentials=None):
        output = self.checked(verb, [self.hive, "--json", "--workspace", self.workspace,
                                    "workspace", verb, *args], credentials=credentials)
        data = json.loads(output)["data"]
        if data.get("workspace_root") != str(self.workspace) or data.get("workspace_id") != self.meta["workspace_id"]:
            raise QAError("Hive reported a different canonical workspace or UUID.")
        return data

    def validate_paths(self):
        for key in ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
                    "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "TMPDIR"):
            private_dir(Path(self.env[key]))
        private_dir(self.work)
        private_dir(self.workspace)
        for path in (self.workspace / "db/.dolt", self.workspace / "assets/.git", self.work / ".git",
                     self.workspace / "hive-workspace.yml", Path(self.env["XDG_CONFIG_HOME"]) / "hive",
                     self.workspace_state() / "active-root.json"):
            canonical(path)
        if identity(self.workspace) != self.meta["workspace_identity"] or identity(self.work) != self.meta["work_identity"]:
            raise QAError("Fixture workspace or Git root has been replaced.")
        for name, path in (("hive", self.hive), ("dolt", self.dolt)):
            if digest(path) != self.meta["binary_sha256"][name]:
                raise QAError(f"The pinned {name} executable changed.")

    def prepare(self, args, work, extra_seed=""):
        if not (args.source_sha and SHA.fullmatch(args.source_sha) and args.hive_bin and args.dolt_bin):
            raise QAError("A new sandbox needs --source-sha, --hive-bin and --dolt-bin from a verified installation.")
        for path in (args.hive_bin, args.dolt_bin):
            regular(path)
            if not os.access(path, os.X_OK):
                raise QAError(f"Tool is not executable: {path}")
        self.work = self.root / "workspaces" / work
        self.save(phase="initializing", work=work, source_sha=args.source_sha, fixture=self.fixture)
        private_dir(self.root / ".local", create=True)
        for key in ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
                    "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "TMPDIR"):
            private_dir(Path(self.env[key]), create=True)
        private_dir(self.bin, create=True)
        private_dir(self.work.parent, create=True)
        self.work.mkdir(mode=0o700)
        private_dir(self.workspace.parent, create=True)
        self.workspace.mkdir(mode=0o700)
        pinned = {}
        for name, source, target in (("hive", args.hive_bin, self.hive), ("dolt", args.dolt_bin, self.dolt)):
            if target.exists() or target.is_symlink():
                if digest(source) != digest(target):
                    raise QAError(f"Existing sandbox tool differs from the verified input: {target}")
            else:
                with source.open("rb") as origin, target.open("xb") as destination:
                    shutil.copyfileobj(origin, destination)
                target.chmod(0o500)
            pinned[name] = digest(target)
        versions = {}
        for name, cmd in (("hive", [self.hive, "--version"]), ("dolt", [self.dolt, "version"]),
                          ("git", ["/usr/bin/git", "--version"])):
            versions[name] = self.checked(name + "-version", cmd).decode().strip()
        if versions["dolt"] != "dolt version 2.7.6":
            raise QAError("This Hive runtime requires Dolt 2.7.6.")
        self.checked("git-init", ["/usr/bin/git", "init", "-q", "--initial-branch=main"], cwd=self.work)
        self.checked("git-seed", ["/usr/bin/git", "-c", "user.name=Fixture", "-c",
                                  "user.email=fixture@example.invalid", "commit", "-qm",
                                  "Synthetic work root", "--allow-empty"], cwd=self.work)
        data = json.loads(self.checked("workspace-init", [self.hive, "--json", "workspace", "init",
                                                          "--target", self.workspace, "--register-runtime"]))["data"]
        seed = SEED.read_text(encoding="utf-8").format(**self.fixture)
        seed += extra_seed
        self.checked("seed", [self.dolt, "sql", "-q", seed], cwd=self.workspace / "db")
        self.save(phase="stopped", workspace_id=str(uuid.UUID(data["workspace_id"])),
                  workspace_identity=identity(self.workspace), work_identity=identity(self.work),
                  binary_sha256=pinned, tool_versions=versions, area_id=self.fixture["area"],
                  area_revision=self.fixture["revision"], project_id=self.fixture["project"], configured=False)

    def reader(self):
        launch = read_json(self.root / ".reader.json")
        if (launch["workspace_id"] != self.meta["workspace_id"] or launch["port"] != self.meta["port"]
                or launch["workspace_root"] != str(self.workspace) or launch["database"] != "db"):
            raise QAError("Reader details do not match this launch and workspace.")
        state = self.workspace_state()
        password_file = regular(Path(launch["reader_password_file"]))
        if (password_file.parent.parent != state or not password_file.parent.name.startswith("run-")
                or password_file.name != "reader-password" or password_file.stat().st_mode & 0o077):
            raise QAError("Reader password file is outside the private launch directory.")
        return {"HIVE_DOLT_USER": launch["reader_user"],
                "HIVE_DOLT_PASSWORD": password_file.read_text(encoding="utf-8").rstrip("\n")}

    def target(self):
        return ["--workspace-id", self.meta["workspace_id"], "--database", "db", "--port", self.meta["port"]]

    def workspace_state(self):
        return canonical(Path(self.env["XDG_STATE_HOME"]) / "hive/v2/workspaces" / str(uuid.UUID(self.meta["workspace_id"])))

    def assert_stopped(self):
        data = self.lifecycle("status")
        if (data["active_root"] != "matched" or data["runtime"]["endpoint"] != "unrecorded"
                or data["pending_request"] != "unrecorded"):
            raise QAError("Fixture is not a registered, stopped workspace with no pending request.")
        state = self.workspace_state()
        for name in ("server.json", "starting", "pending-request.json", "stopped-request.json"):
            marker = state / name
            if marker.exists() or marker.is_symlink():
                raise QAError(f"Preserving fixture because a runtime or recovery record remains: {marker}")
        return data

    def start(self, requested_port):
        self.assert_stopped()
        port = loopback_port(requested_port)
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        self.save(phase="starting", port=port, boot=boot)
        launch = self.lifecycle("start", "--dolt-bin", self.dolt, "--port", port)
        write_json(self.root / ".reader.json", launch)
        self.save(phase="running")
        credentials = self.reader()
        if not self.meta["configured"]:
            self.checked("config-setup", [self.hive, "--json", "--work-root", self.work, "--workspace",
                                           self.workspace, "config", "setup", "--area", self.fixture["area"], "--project",
                                           self.fixture["project"], *self.target()], cwd=self.work, credentials=credentials)
            self.save(configured=True)
        self.verify_scope(credentials)
        return self.status()

    def verify_scope(self, credentials):
        output = self.checked("config-verify", [self.hive, "--json", "--work-root", self.work, "config", "show",
                                                "--scope", "work-root", "--verify-runtime", *self.target()],
                              cwd=self.work, credentials=credentials)
        scope = json.loads(output)["data"]
        expected = {"workspace_root": str(self.workspace), "workspace_id": self.meta["workspace_id"],
                    "work_root": str(self.work), "area_id": self.fixture["area"], "project_id": self.fixture["project"]}
        if any(scope.get(key) != value for key, value in expected.items()):
            raise QAError("Configured scope differs from the fixture workspace, work root, Area or Project.")
        if not canonical(Path(scope["work_root_config"])).is_relative_to(self.root):
            raise QAError("Work-root configuration is outside this sandbox.")

    def status(self):
        data = self.lifecycle("status")
        if self.meta["phase"] == "running":
            data = self.lifecycle("status", *self.target(), credentials=self.reader())
            if (data["runtime"]["process"] != "pid_start_verified"
                    or data["committed_identity"]["workspace_id"] != self.meta["workspace_id"]):
                raise QAError("Hive could not verify the selected process and committed workspace UUID.")
        return {"phase": self.meta["phase"], "work_root": str(self.work), "workspace_id": self.meta["workspace_id"],
                "area_id": self.fixture["area"], "project_id": self.fixture["project"],
                "port": self.meta.get("port"), "hive": data}

    def stop(self):
        if self.meta["phase"] == "stopped":
            self.assert_stopped()
            return {"state": "already-stopped", "workspace_id": self.meta["workspace_id"]}
        if self.meta["boot"] != Path("/proc/sys/kernel/random/boot_id").read_text().strip():
            raise QAError("The launch belongs to another boot; record and data preserved.")
        data = self.lifecycle("stop")
        if data.get("process_exit") != "pidfd_verified":
            raise QAError("Hive did not confirm process exit; preserving the fixture.")
        (self.root / ".reader.json").unlink(missing_ok=True)
        self.save(phase="stopped", stop_verified=True)
        return data

    def clean(self):
        self.assert_stopped()
        if not self.meta.get("stop_verified"):
            raise QAError("Cleaning requires a recorded Hive pidfd-verified stop.")
        owned = [self.work, self.workspace.parent, self.root / "home", self.root / ".config",
                 self.root / ".local/state", self.root / ".cache", self.root / "runtime", self.root / "tmp"]
        for path in owned:
            private_dir(path)
        if not shutil.rmtree.avoids_symlink_attacks:
            raise QAError("This platform does not provide descriptor-based directory removal.")
        self.save(phase="cleaning")
        for path in owned:
            shutil.rmtree(path)
        if self.evidence is not None:
            write_json(self.log / "cleaned.json", self.meta)
        write_json(self.marker, {**self.origin, "phase": "empty"})
        return {"state": "cleaned", "retained_evidence": str(self.evidence) if self.evidence is not None else None}

    def agent_hive(self, role, argv):
        pair = tuple(argv[:2])
        flags = {
            ("area", "show"): set(),
            ("project", "show"): set(),
            ("artifact", "list"): set(),
            ("artifact", "show"): {"--scope"},
            ("artifact", "create"): {"--area", "--if-match", "--kind", "--title", "--file", "--actor",
                                     "--request-id", "--evidence-file"},
        }
        if pair not in flags:
            raise QAError("This QA entry point supports Area/Project show and Artifact list/show/create.")
        args = iter(argv[2:])
        forwarded = []
        for arg in args:
            if not arg.startswith("-"):
                forwarded.append(arg)
                continue
            if arg not in flags[pair]:
                raise QAError(f"Option {arg} is not allowed for this fixture command.")
            value = next(args, None)
            if value is None or value.startswith("-"):
                raise QAError(f"Missing value for {arg}.")
            if arg in {"--file", "--evidence-file"}:
                path = Path(value)
                if not path.is_absolute():
                    path = self.work / path
                if not regular(path).is_relative_to(self.root):
                    raise QAError(f"{arg} must reference a file inside the selected sandbox.")
                value = str(path)
            forwarded.extend((arg, value))
        credentials = self.reader()
        self.verify_scope(credentials)
        return self.invoke("agent-hive", [self.hive, "--json", "--agent", "--agent-role", role,
                                         "--work-root", self.work, "--workspace", self.workspace,
                                         *pair, *forwarded, *self.target()], cwd=self.work, credentials=credentials)


def dispatch(qa, args):
    phase = qa.meta["phase"]
    if args.command == "run":
        settings = read_settings(qa.root / ".env")
        work = settings.get("HIVE_QA_WORK", "sample")
        if phase == "empty":
            qa.prepare(args, work)
        elif phase != "stopped" or work != qa.meta["work"]:
            raise QAError("Run requires a stopped fixture with its original work slug. Inspect status first.")
        elif any((args.source_sha, args.hive_bin, args.dolt_bin)):
            raise QAError("This fixture already pins its tools. Omit the initial installation arguments.")
        qa.validate_paths()
        return qa.start(settings.get("HIVE_QA_PORT"))
    if phase in {"empty", "initializing", "cleaning"}:
        raise QAError(f"Sandbox phase is {phase}; preserving files for inspection.")
    qa.validate_paths()
    if args.command == "status":
        return qa.status()
    if args.command == "stop":
        return qa.stop()
    if args.command == "clean" and phase == "stopped":
        return qa.clean()
    if args.command == "hive" and phase == "running":
        return qa.agent_hive(args.role, args.hive_args)
    raise QAError("Command cannot run in the current fixture phase.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspaces-root", type=Path,
                        default=Path(os.environ.get("HIVE_QA_WORKSPACES_ROOT", str(Path.home() / "workspaces"))))
    parser.add_argument("--sandbox", required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run", help="prepare or start a synthetic fixture")
    run.add_argument("--source-sha")
    run.add_argument("--hive-bin", type=Path)
    run.add_argument("--dolt-bin", type=Path)
    for command in ("status", "stop", "clean"):
        commands.add_parser(command)
    hive = commands.add_parser("hive", help="invoke the installed Hive with fixture-only environment")
    hive.add_argument("--role", choices=("overlord", "queen"), required=True)
    hive.add_argument("hive_args", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    os.umask(0o077)
    qa = None
    try:
        if "wsl2" not in os.uname().release.lower():
            raise QAError("This runner requires WSL2.")
        base = canonical(args.workspaces_root)
        name = slug(args.sandbox)
        fs = subprocess.check_output(["/usr/bin/findmnt", "-n", "-o", "FSTYPE", "-T", str(base)], text=True).strip()
        if fs != "ext4":
            raise QAError("The workspaces root must be on the WSL Linux ext4 filesystem.")
        parent = private_dir(base / "hive-qa-sandboxes", create=args.command == "run")
        root = private_dir(parent / name, create=args.command == "run")
        if (root / ".managed-qa.json").exists() or (root / ".managed-qa.json").is_symlink():
            raise QAError("This slot is managed by hive-qa.py. Use its reservation-aware commands.")
        descriptor = os.open(root / ".hive-qa.lock", os.O_CREAT | os.O_NOFOLLOW | os.O_RDWR | os.O_NONBLOCK, 0o600)
        with os.fdopen(descriptor, "rb") as lock:
            if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode):
                raise QAError("Sandbox lock is not a regular file.")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            marker = root / ".hive-qa.json"
            if not marker.exists() and not marker.is_symlink():
                allowed = {".hive-qa.lock", ".env"}
                if args.command != "run" or any(entry.name not in allowed for entry in root.iterdir()):
                    raise QAError("Refusing to adopt a nonempty or unmanaged sandbox.")
            qa = Sandbox(root, name, args.command)
            if not marker.exists() and not marker.is_symlink():
                write_json(marker, {**qa.origin, "phase": "empty"})
            result = dispatch(qa, args)
            if args.command == "hive":
                code, stdout, stderr = result
                sys.stdout.buffer.write(stdout)
                sys.stderr.buffer.write(stderr)
                return code if code >= 0 else 128 - code
            print(json.dumps(result, ensure_ascii=False, indent=2))
            write_json(qa.log / "result.json", result)
            return 0
    except (QAError, OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        message = str(error)
        print(f"Hive QA: {message}", file=sys.stderr)
        if qa is not None:
            write_json(qa.log / "failure.json", {"error": message, "exit": 1})
        return 1


if __name__ == "__main__":
    sys.exit(main())
