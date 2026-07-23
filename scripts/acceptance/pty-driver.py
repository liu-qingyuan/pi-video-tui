#!/usr/bin/env python3
"""Drive one command in an owned pseudo-terminal from a bounded JSON action plan."""

from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time
from pathlib import Path
from typing import Any

KEY_BYTES = {
    "enter": b"\r",
    "escape": b"\x1b",
    "ctrl-c": b"\x03",
    "ctrl-d": b"\x04",
}


class DriverError(RuntimeError):
    pass


class PtyDriver:
    def __init__(self, plan: dict[str, Any]) -> None:
        self.plan = plan
        self.command = require_string_list(plan, "command")
        self.cwd = str(plan["cwd"])
        self.raw_path = Path(plan["rawOutputPath"])
        self.trace_path = Path(plan["tracePath"])
        self.total_timeout = positive_number(plan, "totalTimeoutMs") / 1000
        self.cleanup_grace = positive_number(plan, "cleanupGraceMs") / 1000
        self.initial_size = terminal_size(plan["initialSize"])
        self.started_at = time.monotonic()
        self.deadline = self.started_at + self.total_timeout
        self.pid: int | None = None
        self.master_fd: int | None = None
        self.child_status: int | None = None
        self.raw_offset = 0
        self.output_eof = False
        self.failure: str | None = None
        self.interrupt_signal: int | None = None
        self.observed_paths = {
            Path(action["path"])
            for action in plan.get("actions", [])
            if action.get("type") == "wait-file"
        }
        self.observed_paths.update(Path(path) for path in plan.get("observedFiles", []))
        self.observed_paths.add(self.raw_path)
        self.raw_path.parent.mkdir(parents=True, exist_ok=True)
        self.trace_path.parent.mkdir(parents=True, exist_ok=True)
        self.raw_file = self.raw_path.open("wb", buffering=0)
        self.trace_file = self.trace_path.open("w", encoding="utf-8", buffering=1)

    def run(self) -> int:
        handled_signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
        previous_handlers = {number: signal.getsignal(number) for number in handled_signals}
        for number in handled_signals:
            signal.signal(number, self._handle_signal)
        try:
            self._spawn()
            for index, action in enumerate(self.plan.get("actions", [])):
                self._check_total_timeout()
                self._trace("action-start", index=index, actionType=action.get("type"), name=action.get("name"))
                self._run_action(action)
                self._pump_output(0)
                self._trace("action-end", index=index, actionType=action.get("type"), name=action.get("name"))
            self._wait_for_status(0)
            if self.child_status is None:
                raise DriverError("action plan completed while the PTY process was still running")
        except BaseException as error:
            self.failure = str(error)
            self._trace("error", message=self.failure, errorType=type(error).__name__)
        finally:
            forced_cleanup = self._cleanup()
            self._pump_output(0)
            self._trace_exit(forced_cleanup)
            self.raw_file.close()
            self.trace_file.close()
            for number, handler in previous_handlers.items():
                signal.signal(number, handler)

        if self.failure is not None:
            print(f"PTY driver failed: {self.failure}", file=sys.stderr)
            return 1
        if self.child_status is None or os.waitstatus_to_exitcode(self.child_status) != 0:
            return 1
        return 0

    def _spawn(self) -> None:
        pid, master_fd = pty.fork()
        if pid == 0:
            try:
                os.chdir(self.cwd)
                set_window_size(0, *self.initial_size)
                environment = os.environ.copy()
                for key in self.plan.get("unsetEnv", []):
                    environment.pop(str(key), None)
                environment.update({str(key): str(value) for key, value in self.plan.get("env", {}).items()})
                os.execvpe(self.command[0], self.command, environment)
            except BaseException as error:
                print(f"PTY exec failed: {error}", file=sys.stderr, flush=True)
                os._exit(127)

        self.pid = pid
        self.master_fd = master_fd
        os.set_blocking(master_fd, False)
        set_window_size(master_fd, *self.initial_size)
        try:
            process_group = os.getpgid(pid)
        except ProcessLookupError:
            process_group = pid
        self._trace(
            "start",
            pid=pid,
            processGroup=process_group,
            command=self.command,
            columns=self.initial_size[0],
            rows=self.initial_size[1],
        )

    def _run_action(self, action: dict[str, Any]) -> None:
        action_type = action.get("type")
        if action_type == "sleep":
            self._wait_until(time.monotonic() + positive_number(action, "milliseconds") / 1000)
            return
        if action_type == "send":
            self._write_input(str(action.get("data", "")).encode("utf-8"))
            return
        if action_type == "send-key":
            key = action.get("key")
            if key not in KEY_BYTES:
                raise DriverError(f"unknown driver key: {key}")
            self._write_input(KEY_BYTES[key])
            return
        if action_type == "resize":
            columns, rows = terminal_size(action)
            if self.master_fd is None or self.pid is None:
                raise DriverError("cannot resize before PTY start")
            set_window_size(self.master_fd, columns, rows)
            try:
                os.kill(self.pid, signal.SIGWINCH)
            except ProcessLookupError:
                pass
            self._trace("resize", columns=columns, rows=rows)
            return
        if action_type == "checkpoint":
            return
        if action_type == "wait-file":
            path = Path(str(action["path"]))
            needle = str(action["contains"]).encode("utf-8")
            deadline = self._action_deadline(action)
            matcher = IncrementalFileMatcher(path, needle)
            self._wait_for(matcher.matches, deadline, f"{path} to contain {needle!r}")
            return
        if action_type == "wait-exit":
            deadline = self._action_deadline(action)
            self._wait_for(lambda: self.child_status is not None, deadline, "PTY process to exit", allow_exit=True)
            return
        raise DriverError(f"unknown driver action: {action_type}")

    def _write_input(self, data: bytes) -> None:
        if self.master_fd is None:
            raise DriverError("cannot send input before PTY start")
        try:
            total = 0
            while total < len(data):
                total += os.write(self.master_fd, data[total:])
        except OSError as error:
            if error.errno not in (errno.EIO, errno.EBADF):
                raise
            raise DriverError("PTY closed before input could be sent") from error
        self._trace("input", bytes=len(data), hex=data.hex())

    def _wait_for(
        self,
        predicate: Any,
        deadline: float,
        description: str,
        allow_exit: bool = False,
    ) -> None:
        while True:
            self._check_total_timeout()
            self._pump_output(0.025)
            self._wait_for_status(0)
            if predicate():
                return
            if self.child_status is not None and not allow_exit:
                raise DriverError(f"PTY process exited while waiting for {description}")
            if time.monotonic() >= min(deadline, self.deadline):
                raise DriverError(f"timed out waiting for {description}")

    def _wait_until(self, deadline: float) -> None:
        while time.monotonic() < deadline:
            self._check_total_timeout()
            self._pump_output(min(0.025, max(0, deadline - time.monotonic())))
            self._wait_for_status(0)
            if self.child_status is not None:
                raise DriverError("PTY process exited during a scheduled delay")

    def _pump_output(self, timeout: float) -> None:
        if self.master_fd is None or self.output_eof:
            if timeout > 0:
                time.sleep(timeout)
            return
        try:
            readable, _, _ = select.select([self.master_fd], [], [], max(0, timeout))
        except (OSError, ValueError):
            self.output_eof = True
            return
        if not readable:
            return

        while True:
            try:
                chunk = os.read(self.master_fd, 65536)
            except BlockingIOError:
                return
            except OSError as error:
                if error.errno in (errno.EIO, errno.EBADF):
                    self.output_eof = True
                    return
                raise
            if not chunk:
                self.output_eof = True
                return
            offset = self.raw_offset
            self.raw_file.write(chunk)
            self.raw_offset += len(chunk)
            self._trace("output", offset=offset, length=len(chunk))

    def _wait_for_status(self, timeout: float) -> None:
        if self.pid is None or self.child_status is not None:
            return
        end = time.monotonic() + timeout
        while True:
            waited_pid, status = os.waitpid(self.pid, os.WNOHANG)
            if waited_pid == self.pid:
                self.child_status = status
                return
            if time.monotonic() >= end:
                return
            self._pump_output(min(0.01, end - time.monotonic()))

    def _cleanup(self) -> bool:
        if self.pid is None:
            return False
        self._wait_for_status(0)
        forced = self.child_status is None or self._process_group_exists()
        if not forced:
            self._drain_after_exit()
            return False

        self._signal_group(signal.SIGTERM)
        self._wait_for_status(self.cleanup_grace)
        self._wait_for_group_exit(self.cleanup_grace)
        if self.child_status is None or self._process_group_exists():
            self._signal_group(signal.SIGKILL)
            self._wait_for_status(self.cleanup_grace)
            self._wait_for_group_exit(self.cleanup_grace)
        self._drain_after_exit()
        return True

    def _wait_for_group_exit(self, timeout: float) -> None:
        end = time.monotonic() + timeout
        while self._process_group_exists() and time.monotonic() < end:
            self._pump_output(min(0.01, end - time.monotonic()))

    def _drain_after_exit(self) -> None:
        end = time.monotonic() + 0.1
        while not self.output_eof and time.monotonic() < end:
            self._pump_output(0.01)
        if self.master_fd is not None:
            try:
                os.close(self.master_fd)
            except OSError:
                pass
            self.master_fd = None

    def _signal_group(self, signal_number: int) -> None:
        assert self.pid is not None
        try:
            os.killpg(self.pid, signal_number)
        except ProcessLookupError:
            return
        except PermissionError:
            try:
                os.kill(self.pid, signal_number)
            except ProcessLookupError:
                pass

    def _action_deadline(self, action: dict[str, Any]) -> float:
        return time.monotonic() + positive_number(action, "timeoutMs") / 1000

    def _check_total_timeout(self) -> None:
        if self.interrupt_signal is not None:
            raise DriverError(f"PTY driver interrupted by signal {self.interrupt_signal}")
        if time.monotonic() >= self.deadline:
            raise DriverError("PTY action plan exceeded its total timeout")

    def _handle_signal(self, signal_number: int, _frame: Any) -> None:
        self.interrupt_signal = signal_number

    def _trace_exit(self, forced_cleanup: bool) -> None:
        exit_code: int | None = None
        signal_number: int | None = None
        if self.child_status is not None:
            converted = os.waitstatus_to_exitcode(self.child_status)
            if converted < 0:
                signal_number = -converted
            else:
                exit_code = converted
        remaining = 1 if self._process_group_exists() else 0
        self._trace(
            "exit",
            code=exit_code,
            signal=signal_number,
            forcedCleanup=forced_cleanup,
            remainingProcessGroups=remaining,
            failed=self.failure is not None,
        )

    def _process_group_exists(self) -> bool:
        if self.pid is None:
            return False
        try:
            os.killpg(self.pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    def _trace(self, event: str, **fields: Any) -> None:
        elapsed_ms = round((time.monotonic() - self.started_at) * 1000, 3)
        record = {
            "event": event,
            "elapsedMs": elapsed_ms,
            "rawOffset": self.raw_offset,
            **fields,
        }
        if event == "action-end":
            file_sizes: dict[str, int] = {}
            for path in sorted(self.observed_paths, key=str):
                try:
                    file_sizes[str(path)] = path.stat().st_size
                except FileNotFoundError:
                    file_sizes[str(path)] = 0
            record["fileSizes"] = file_sizes
        self.trace_file.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")


def require_string_list(plan: dict[str, Any], key: str) -> list[str]:
    value = plan.get(key)
    if not isinstance(value, list) or not value or not all(isinstance(item, str) and item for item in value):
        raise DriverError(f"{key} must be a non-empty string array")
    return value


def positive_number(record: dict[str, Any], key: str) -> float:
    value = record.get(key)
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
        raise DriverError(f"{key} must be a positive number")
    return float(value)


def terminal_size(record: Any) -> tuple[int, int]:
    if not isinstance(record, dict):
        raise DriverError("terminal size must be an object")
    columns = record.get("columns")
    rows = record.get("rows")
    if not isinstance(columns, int) or isinstance(columns, bool) or columns <= 0:
        raise DriverError("terminal columns must be a positive integer")
    if not isinstance(rows, int) or isinstance(rows, bool) or rows <= 0:
        raise DriverError("terminal rows must be a positive integer")
    return columns, rows


def set_window_size(fd: int, columns: int, rows: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


class IncrementalFileMatcher:
    def __init__(self, path: Path, needle: bytes) -> None:
        self.path = path
        self.needle = needle
        self.offset = 0
        self.overlap = b""

    def matches(self) -> bool:
        try:
            size = self.path.stat().st_size
            if size < self.offset:
                self.offset = 0
                self.overlap = b""
            with self.path.open("rb") as source:
                source.seek(self.offset)
                chunk = source.read()
        except FileNotFoundError:
            return False
        self.offset += len(chunk)
        window = self.overlap + chunk
        if self.needle in window:
            return True
        overlap_length = max(0, len(self.needle) - 1)
        self.overlap = window[-overlap_length:] if overlap_length else b""
        return False


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: pty-driver.py <plan.json>", file=sys.stderr)
        return 2
    try:
        with Path(sys.argv[1]).open("r", encoding="utf-8") as plan_file:
            plan = json.load(plan_file)
        if not isinstance(plan, dict):
            raise DriverError("PTY plan must be a JSON object")
        return PtyDriver(plan).run()
    except BaseException as error:
        print(f"PTY driver setup failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
