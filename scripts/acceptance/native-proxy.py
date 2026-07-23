#!/usr/bin/env python3
"""Byte-transparent PIV1 observer that supervises exactly one real native sidecar."""

from __future__ import annotations

import json
import os
import signal
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, BinaryIO

HEADER_LENGTH = 20
MAX_PAYLOAD_LENGTH = 64 * 1024 * 1024
MESSAGE_NAMES = {
    1: "ready",
    2: "frame",
    3: "end",
    4: "native-error",
    5: "info",
}


class TraceWriter:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._file = path.open("a", encoding="utf-8", buffering=1)
        self._lock = threading.Lock()
        self._started_at = time.monotonic()

    def write(self, event: str, **fields: Any) -> None:
        record = {
            "event": event,
            "elapsedMs": round((time.monotonic() - self._started_at) * 1000, 3),
            **fields,
        }
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            self._file.write(line + "\n")

    def close(self) -> None:
        with self._lock:
            self._file.close()


class Piv1Observer:
    def __init__(self, trace: TraceWriter) -> None:
        self._trace = trace
        self._pending = bytearray()

    def feed(self, chunk: bytes) -> None:
        self._pending.extend(chunk)
        while len(self._pending) >= HEADER_LENGTH:
            if self._pending[:4] != b"PIV1":
                raise RuntimeError("native stdout did not contain PIV1 magic")
            magic, kind, flags, width, height, stride, payload_length, sequence = struct.unpack(
                "<4sBBHHHII", self._pending[:HEADER_LENGTH]
            )
            del magic
            if payload_length > MAX_PAYLOAD_LENGTH:
                raise RuntimeError(f"PIV1 payload exceeded {MAX_PAYLOAD_LENGTH} bytes")
            message_length = HEADER_LENGTH + payload_length
            if len(self._pending) < message_length:
                return
            payload = bytes(self._pending[HEADER_LENGTH:message_length])
            del self._pending[:message_length]
            event = MESSAGE_NAMES.get(kind, "unknown-message")
            fields: dict[str, Any] = {
                "kind": kind,
                "flags": flags,
                "width": width,
                "height": height,
                "stride": stride,
                "payloadLength": payload_length,
                "sequence": sequence,
            }
            if kind in (3, 4, 5):
                fields["text"] = payload.decode("utf-8", errors="replace")
            self._trace.write(event, **fields)

    def finish(self) -> None:
        if self._pending:
            raise RuntimeError(f"native stdout ended with {len(self._pending)} unparsed byte(s)")


def relay_stdin(child: subprocess.Popen[bytes], trace: TraceWriter) -> None:
    assert child.stdin is not None
    pending = bytearray()
    try:
        while True:
            chunk = sys.stdin.buffer.read1(65536)
            if not chunk:
                break
            pending.extend(chunk)
            while b"\n" in pending:
                line, _, rest = pending.partition(b"\n")
                pending = bytearray(rest)
                trace.write("control", line=line.decode("utf-8", errors="replace"))
            child.stdin.write(chunk)
            child.stdin.flush()
    except (BrokenPipeError, OSError) as error:
        trace.write("stdin-closed", message=str(error))
    finally:
        if pending:
            trace.write("control", line=pending.decode("utf-8", errors="replace"))
        try:
            child.stdin.close()
        except (BrokenPipeError, OSError):
            pass


def relay_stream(source: BinaryIO, destination: BinaryIO, trace: TraceWriter, event: str) -> None:
    try:
        while True:
            chunk = source.read(65536)
            if not chunk:
                return
            destination.write(chunk)
            destination.flush()
    except (BrokenPipeError, OSError) as error:
        trace.write(event, message=str(error))


def main() -> int:
    real_binary = os.environ.get("PI_VIDEO_TUI_ACCEPTANCE_REAL_NATIVE")
    trace_path = os.environ.get("PI_VIDEO_TUI_ACCEPTANCE_NATIVE_TRACE")
    if not real_binary or not trace_path:
        print(
            "native proxy requires PI_VIDEO_TUI_ACCEPTANCE_REAL_NATIVE and "
            "PI_VIDEO_TUI_ACCEPTANCE_NATIVE_TRACE",
            file=sys.stderr,
        )
        return 2

    trace = TraceWriter(Path(trace_path))
    child: subprocess.Popen[bytes] | None = None
    observer = Piv1Observer(trace)
    observer_error: BaseException | None = None
    forwarded_signals: list[int] = []

    try:
        child = subprocess.Popen(
            [real_binary, *sys.argv[1:]],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        trace.write(
            "start",
            proxyPid=os.getpid(),
            sidecarPid=child.pid,
            realBinary=real_binary,
            arguments=sys.argv[1:],
        )

        def forward_signal(signal_number: int, _frame: Any) -> None:
            forwarded_signals.append(signal_number)
            if child is not None and child.returncode is None:
                try:
                    os.kill(child.pid, signal_number)
                except ProcessLookupError:
                    pass

        signal.signal(signal.SIGTERM, forward_signal)
        signal.signal(signal.SIGINT, forward_signal)
        signal.signal(signal.SIGHUP, forward_signal)

        stdin_thread = threading.Thread(
            target=relay_stdin,
            args=(child, trace),
            name="acceptance-native-stdin",
            daemon=True,
        )
        assert child.stderr is not None
        stderr_thread = threading.Thread(
            target=relay_stream,
            args=(child.stderr, sys.stderr.buffer, trace, "stderr-closed"),
            name="acceptance-native-stderr",
            daemon=True,
        )
        stdin_thread.start()
        stderr_thread.start()

        assert child.stdout is not None
        while True:
            chunk = child.stdout.read(65536)
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
            observer.feed(chunk)
        observer.finish()
        code = child.wait()
        trace.write("exit", code=code, proxyPid=os.getpid(), sidecarPid=child.pid)
        return code if code >= 0 else 128 + abs(code)
    except BaseException as error:
        observer_error = error
        trace.write("proxy-error", message=str(error), errorType=type(error).__name__)
        print(f"pi-video-tui acceptance native proxy: {error}", file=sys.stderr)
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=1)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        return 1
    finally:
        if child is not None and child.poll() is not None and observer_error is not None:
            trace.write("exit", code=child.returncode, proxyPid=os.getpid(), sidecarPid=child.pid)
        for signal_number in forwarded_signals:
            trace.write("signal", signal=signal_number)
        trace.close()


if __name__ == "__main__":
    raise SystemExit(main())
