"""Capture one installed command at a time, with durable intent before spawn."""

import os
import selectors
import subprocess
import time
import uuid

from .store import QAError, digest, hash_bytes, now, private, sync_dir


class Recorder:
    def __init__(self, store, run, owner, *, essential=False, timeout=90):
        self.store = store
        self.run = run
        self.root = store.runs / run
        self.steps = private(owner / "steps", create=True)
        self.essential = essential
        self.timeout = timeout
        self.count = sum(1 for _ in self.steps.iterdir())

    def __call__(self, name, argv, cwd, env, credentials=None):
        self.count += 1
        step = self.steps / f"{self.count:03d}-{name}"
        step.mkdir(mode=0o700)
        sync_dir(self.steps)
        args = [str(arg) for arg in argv]
        self.store.put(step / "invocation.json", {
            "argv": args, "cwd": str(cwd), "environment": env,
            "credentials": "runtime-private" if credentials else "none",
            "started": now(), "timeout_seconds": self.timeout,
        }, self.run, essential=self.essential)
        captured = {"stdout": bytearray(), "stderr": bytearray()}
        collection = None
        code = None
        timed_out = False
        try:
            with (step / "stdout").open("xb", buffering=0) as stdout, \
                    (step / "stderr").open("xb", buffering=0) as stderr:
                with subprocess.Popen(args, cwd=cwd, env={**env, **(credentials or {})},
                                      stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE) as process, selectors.DefaultSelector() as ready:
                    ready.register(process.stdout, selectors.EVENT_READ, ("stdout", stdout))
                    ready.register(process.stderr, selectors.EVENT_READ, ("stderr", stderr))
                    deadline = time.monotonic() + self.timeout
                    while ready.get_map():
                        delay = max(0, deadline - time.monotonic())
                        if delay == 0:
                            timed_out = True
                            if process.poll() is None:
                                process.kill()
                            break
                        for key, _ in ready.select(delay):
                            chunk = os.read(key.fd, 65536)
                            name, file = key.data
                            if not chunk:
                                ready.unregister(key.fileobj)
                            elif collection is None:
                                try:
                                    self.store.append(file, chunk, self.run, self.essential)
                                    captured[name].extend(chunk)
                                except (QAError, OSError) as error:
                                    # Observe exit for a writer already in flight. Preserve what fit.
                                    collection = str(error)
                    try:
                        code = process.wait(timeout=max(0, deadline - time.monotonic()))
                    except subprocess.TimeoutExpired:
                        timed_out = True
                        process.kill()
                        code = process.wait()
                os.fsync(stdout.fileno())
                os.fsync(stderr.fileno())
            sync_dir(step)
        except OSError as error:
            collection = f"spawn or evidence I/O: {error}"
        if timed_out:
            collection = collection or "command deadline exceeded"
        finished = now()
        retention = self.store_policy()["private_raw_seconds"]
        items = []
        for name in ("stdout", "stderr"):
            path = step / name
            if path.is_file():
                try:
                    size, sha = path.stat().st_size, digest(path)
                except OSError as error:
                    collection = collection or f"{name} evidence verification: {error}"
                    continue
                if collection is None and (size != len(captured[name]) or sha != hash_bytes(captured[name])):
                    collection = f"{name} evidence differs from the bytes captured from the process"
                items.append({"id": uuid.uuid4().hex, "path": str(path.relative_to(self.root)),
                              "grade": "private_raw", "producer": "subprocess",
                              "length": size, "sha256": sha,
                              "published": finished, "expires": finished + retention})
            elif collection is None:
                collection = f"{name} evidence is missing"
        result = {"process_exit": code if code is not None else "unobserved",
                  "collection_error": collection, "finished": finished}
        self.store.put(step / "exit.json", result, self.run, essential=True)
        for item in items:
            item.update(complete=collection is None, missing_reason=collection)
        self.store.put(step / "evidence.json", items, self.run, essential=True)
        if collection is not None:
            raise QAError(f"{step.relative_to(self.root)}: {collection}")
        return code, bytes(captured["stdout"]), bytes(captured["stderr"])

    def store_policy(self):
        from .store import read_json

        return read_json(self.root / "manifest.json")["policy"]
