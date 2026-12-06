"""Local quota and deletion fault tests. All mutations use new temporary roots."""

import errno
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from hive_qa import store as results
from hive_qa.record import Recorder


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get("HIVE_QA_TEST_BASE"))
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.policy = self.base / "config.toml"
        self.config(2)
        self.store = results.Store(self.base, self.policy, True, create=True)

    def config(self, capacity, raw=1, shared=2):
        self.policy.write_text(f"[results]\ncapacity_mib={capacity}\n"
                               f"private_raw_retention_days={raw}\nshareable_copy_retention_days={shared}\n")

    def run_dir(self, key):
        return self.store.start_run(key, lambda policy: {"policy": policy})

    def expire(self, folder, file):
        data = file.read_bytes()
        item = dict(id="candidate", path=str(file.relative_to(folder)), grade="private_raw",
                    complete=True, published=1, expires=86401, length=len(data),
                    sha256=results.hash_bytes(data))
        self.store.put(folder / "evidence.json", [item], folder.name)
        self.store.put(folder / "released.json", {}, folder.name, essential=True)
        self.store.release(folder.name)
        return item

    def test_capacity_deferral_and_deletion_replenishment(self):
        folder = self.run_dir("qa-retention")
        log = folder / "stdout"
        log.write_bytes(b"x" * 48000)
        candidate = self.expire(folder, log)
        pad = self.store.root / "counted-metadata"
        pad.write_bytes(b"f" * (results.MIB - results.file_bytes(self.store.root)))
        self.config(1, raw=30, shared=40)
        status = self.store.capacity()
        self.assertTrue(status["deferred"])
        self.assertEqual(status["effective"]["capacity_bytes"], 2 * results.MIB)
        self.assertEqual(status["retention_reserved"], results.DELETE_BUDGET)
        self.assertEqual(status["minimum_capacity_mib"], 2)
        self.assertEqual(next(self.store.prune_candidates([folder.name], when=86402))["expires"], 86401)
        with self.assertRaisesRegex(results.QAError, "deferred"):
            self.run_dir("qa-refused")
        self.store.prune(candidate["id"], when=86402)
        self.assertFalse(log.exists())
        self.assertEqual(self.store.deletion_records(folder.name)[0]["state"], "expired")
        self.assertEqual(self.store.capacity()["retention_reserved"], results.DELETE_BUDGET)
        self.assertEqual(self.store.policy()["capacity_bytes"], 2 * results.MIB)
        with self.store.lock():
            self.store.gate(0)
        self.assertEqual(self.store.policy()["capacity_bytes"], results.MIB)

    def test_enospc_creating_confirmation_preserves_source(self):
        folder = self.run_dir("qa-enospc")
        log = folder / "stdout"
        log.write_bytes(b"private evidence")
        candidate = self.expire(folder, log)
        with patch.object(results.os, "posix_fallocate", side_effect=OSError(errno.ENOSPC, "space injection")):
            with self.assertRaisesRegex(results.QAError, "blocks or inodes"):
                self.store.prune(candidate["id"], when=86402)
        self.assertTrue(log.exists())
        self.assertFalse((self.store.retention / "intent.json").exists())
        self.assertEqual(self.store.deletion_records(folder.name), [])
        self.store.reconcile_deletion()
        self.assertEqual(self.store.capacity()["retention_reserved"], results.DELETE_BUDGET)

    def test_enospc_inode_create_and_intent_sync_preserve_source(self):
        folder = self.run_dir("qa-intent")
        log = folder / "stdout"
        log.write_bytes(b"private evidence")
        candidate = self.expire(folder, log)
        open_path = Path.open

        def inode(path, *args, **kwargs):
            if path == self.store.retention / "confirmation":
                raise OSError(errno.ENOSPC, "inode injection")
            return open_path(path, *args, **kwargs)

        with patch.object(Path, "open", inode):
            with self.assertRaisesRegex(results.QAError, "blocks or inodes"):
                self.store.prune(candidate["id"], when=86402)
        self.assertTrue(log.is_file())
        fsync = results.os.fsync
        seen = 0

        def sync(fd):
            nonlocal seen
            seen += 1
            if seen == 2:
                raise OSError(errno.EIO, "intent sync injection")
            return fsync(fd)

        with patch.object(results.os, "fsync", sync):
            with self.assertRaisesRegex(OSError, "intent sync injection"):
                self.store.prune(candidate["id"], when=86402)
        self.assertTrue(log.is_file())
        self.assertEqual(self.store.deletion_records(folder.name), [])

    def test_missing_file_after_unlink_does_not_confirm_deletion(self):
        folder = self.run_dir("qa-post-unlink")
        log_dir = folder / "raw"
        log_dir.mkdir(mode=0o700)
        log = log_dir / "stdout"
        log.write_bytes(b"private evidence")
        candidate = self.expire(folder, log)
        sync_dir = results.sync_dir

        def sync(path):
            if path == log_dir:
                raise OSError(errno.EIO, "post-unlink sync injection")
            return sync_dir(path)

        with patch.object(results, "sync_dir", sync):
            with self.assertRaisesRegex(OSError, "post-unlink"):
                self.store.prune(candidate["id"], when=86402)
        self.assertFalse(log.exists())
        self.assertEqual(self.store.reconcile_deletion()["state"], "unconfirmed")
        self.assertGreater(self.store.capacity()["retention_in_progress"], 0)
        self.assertEqual(self.store.deletion_records(folder.name), [])

    def test_process_exit_after_intent_sync_is_reconcilable(self):
        folder = self.run_dir("qa-intent-stop")
        log = folder / "stdout"
        log.write_bytes(b"private evidence")
        candidate = self.expire(folder, log)
        unlink = Path.unlink
        pid = os.fork()
        if pid == 0:
            def interrupted(path, *args, **kwargs):
                if path == log:
                    os._exit(75)
                return unlink(path, *args, **kwargs)

            with patch.object(Path, "unlink", interrupted):
                self.store.prune(candidate["id"], when=86402)
            os._exit(1)
        _, status = os.waitpid(pid, 0)
        self.assertEqual(os.waitstatus_to_exitcode(status), 75)
        self.assertTrue(log.is_file())
        self.assertTrue((self.store.retention / "intent.json").exists())
        self.assertEqual(self.store.reconcile_deletion()["state"], "resolved")
        self.assertEqual(self.store.deletion_records(folder.name), [])
        self.assertEqual(self.store.capacity()["retention_reserved"], results.DELETE_BUDGET)

    def test_actual_child_output_overflow_keeps_exit_and_partial_evidence(self):
        self.config(1)
        folder = self.run_dir("qa-overflow")
        recorder = Recorder(self.store, folder.name, folder)
        with self.assertRaisesRegex(results.QAError, "capacity"):
            recorder("output", [sys.executable, "-c", "print('x' * 1100000)"], folder, {})
        step = next((folder / "steps").iterdir())
        exit_status = results.read_json(step / "exit.json")
        self.assertEqual(exit_status["process_exit"], 0)
        self.assertIn("capacity", exit_status["collection_error"])
        stdout, _ = results.read_json(step / "evidence.json")
        self.assertFalse(stdout["complete"])
        self.assertGreater(stdout["length"], 0)
        self.assertLess(stdout["length"], 1100000)
        self.assertLessEqual(results.file_bytes(self.store.root), results.MIB - results.DELETE_BUDGET)

    def short_stdout(self, run, stalls):
        folder = self.run_dir(run)
        recorder = Recorder(self.store, folder.name, folder)
        original_open = Path.open

        class ShortWrite:
            def __init__(self, file):
                self.file = file
                self.first = True

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.file.close()

            def write(self, data):
                if self.first:
                    self.first = False
                    return self.file.write(data[:100])
                return 0 if stalls else self.file.write(data)

            def fileno(self):
                return self.file.fileno()

        def patched_open(path, *args, **kwargs):
            file = original_open(path, *args, **kwargs)
            if path.name == "stdout" and args == ("xb",):
                return ShortWrite(file)
            return file

        command = [sys.executable, "-c", "print('a' * 200)"]
        with patch.object(Path, "open", patched_open):
            if stalls:
                with self.assertRaisesRegex(results.QAError, "no valid progress"):
                    recorder("short", command, folder, {})
            else:
                code, stdout, _ = recorder("short", command, folder, {})
                self.assertEqual((code, stdout), (0, b"a" * 200 + b"\n"))
        return next((folder / "steps").iterdir())

    def test_short_output_write_collects_all_bytes(self):
        step = self.short_stdout("qa-short-write", stalls=False)
        stdout = results.read_json(step / "evidence.json")[0]
        self.assertTrue(stdout["complete"])
        self.assertEqual(stdout["length"], 201)

    def test_stalled_short_output_marks_partial_with_real_exit(self):
        step = self.short_stdout("qa-short-stall", stalls=True)
        stdout = results.read_json(step / "evidence.json")[0]
        observed = results.read_json(step / "exit.json")
        self.assertFalse(stdout["complete"])
        self.assertEqual(stdout["length"], 100)
        self.assertEqual((step / "stdout").read_bytes(), b"a" * 100)
        self.assertEqual(observed["process_exit"], 0)
        self.assertIn("no valid progress", observed["collection_error"])

    def test_no_replace_publication_crash_is_accounted_once(self):
        self.config(1)
        with self.store.lock():
            self.store.gate(0)
        free = results.MIB - results.DELETE_BUDGET - results.file_bytes(self.store.root)
        target = self.store.root / "maximum.json"
        value = {"data": "a" * (free - len(results.encode({"data": ""})))}
        rename = results.rename_new
        child = os.fork()
        if child == 0:
            def interrupted(origin, destination):
                rename(origin, destination)
                if destination == target:
                    os._exit(75)

            with patch.object(results, "rename_new", interrupted):
                self.store.put(target, value)
            os._exit(1)
        _, status = os.waitpid(child, 0)
        self.assertEqual(os.waitstatus_to_exitcode(status), 75)
        self.assertEqual(target.stat().st_size, free)
        self.assertEqual(list(self.store.root.glob(".*.stage")), [])
        self.assertEqual(results.file_bytes(self.store.root) + results.DELETE_BUDGET, results.MIB)
        with self.assertRaises(FileExistsError):
            results.publish(target, b"")
        self.assertEqual(target.stat().st_size, free)

    def test_reservation_admission_counts_other_runs(self):
        self.config(1)
        self.run_dir("qa-first")
        self.run_dir("qa-second")
        with self.assertRaisesRegex(results.QAError, "exhausted"):
            self.run_dir("qa-third")
        self.assertFalse((self.store.runs / "qa-third").exists())
        self.store.put(self.store.runs / "qa-first/released.json", {}, "qa-first", essential=True)
        self.store.release("qa-first")
        self.run_dir("qa-third")
        self.assertEqual(self.store.capacity()["retention_reserved"], results.DELETE_BUDGET)

    def test_two_concurrent_admissions_compete_for_one_reservation(self):
        self.config(1)
        self.run_dir("qa-holding")

        def start(key):
            try:
                self.run_dir(key)
                return True
            except results.QAError as error:
                self.assertIn("capacity", str(error))
                return False

        with ThreadPoolExecutor(max_workers=2) as workers:
            outcomes = list(workers.map(start, ("qa-left", "qa-right")))
        self.assertEqual(sum(outcomes), 1)


if __name__ == "__main__":
    os.umask(0o077)
    unittest.main()
