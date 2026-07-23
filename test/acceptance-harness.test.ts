import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertCompletedChild } from "../scripts/acceptance/preflight.ts";
import {
  cleanupRecordedProcessGroup,
  runChild,
  runChildWithProcessSignals,
} from "../scripts/acceptance/process-supervisor.ts";
import { providerReceivedExpectedMessage } from "../scripts/acceptance/report.ts";
import {
  ACCEPTANCE_EDITOR_WRAP_MESSAGE,
  ACCEPTANCE_MESSAGE,
  ACCEPTANCE_REPLY_TAIL,
  buildScenarioPlan,
  parseScenarioSelection,
} from "../scripts/acceptance/scenarios.ts";
import { startDeterministicProvider } from "../scripts/acceptance/provider.ts";
import registerAcceptanceWidgetObserver from "../scripts/acceptance/widget-observer.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, {
    force: true,
    recursive: true,
  })));
});

describe("acceptance harness", () => {
  it("selects known scenarios and builds byte-accurate baseline input", () => {
    expect(parseScenarioSelection(undefined)).toEqual(["baseline"]);
    expect(parseScenarioSelection("ghostty,resize,ghostty")).toEqual([
      "ghostty",
      "resize",
    ]);
    expect(parseScenarioSelection("all")).toEqual([
      "baseline",
      "resize",
      "editor-wrap",
      "eof",
      "ctrl-c",
      "ctrl-d",
      "ghostty",
    ]);
    expect(() => parseScenarioSelection("baseline,unknown")).toThrow(
      "Unknown acceptance scenario: unknown",
    );

    const plan = buildScenarioPlan("baseline", {
      nativeTracePath: "/trace/native.jsonl",
      providerTracePath: "/trace/provider.jsonl",
      tuiLogPath: "/trace/tui.log",
      timeoutMs: 5_000,
      eofTimeoutMs: 10_000,
    });

    expect(plan.initialSize).toEqual({ columns: 120, rows: 40 });
    expect(plan.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "send", data: ACCEPTANCE_MESSAGE }),
      expect.objectContaining({ type: "send-key", key: "enter" }),
      expect.objectContaining({ type: "send-key", key: "escape" }),
      expect.objectContaining({ type: "send-key", key: "ctrl-d" }),
    ]));
    expect(plan.actions.every((action) => action.type !== "wait-file" || action.timeoutMs > 0)).toBe(true);

    const reverseResize = buildScenarioPlan("resize", {
      nativeTracePath: "/trace/native.jsonl",
      providerTracePath: "/trace/provider.jsonl",
      tuiLogPath: "/trace/tui.log",
      timeoutMs: 5_000,
      eofTimeoutMs: 10_000,
      columns: 160,
      rows: 50,
    });
    expect(reverseResize.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "resize", columns: 120, rows: 40 }),
      expect.objectContaining({ type: "wait-file", contains: '\"line\":\"resize 120 32\"' }),
    ]));

    const editorWrap = buildScenarioPlan("editor-wrap", {
      nativeTracePath: "/trace/native.jsonl",
      providerTracePath: "/trace/provider.jsonl",
      tuiLogPath: "/trace/tui.log",
      timeoutMs: 5_000,
      eofTimeoutMs: 10_000,
    });
    expect(editorWrap.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "send", data: ACCEPTANCE_EDITOR_WRAP_MESSAGE }),
    ]));
    expect(providerReceivedExpectedMessage(
      "editor-wrap",
      [ACCEPTANCE_EDITOR_WRAP_MESSAGE],
    )).toBe(true);
    expect(providerReceivedExpectedMessage(
      "editor-wrap",
      [ACCEPTANCE_EDITOR_WRAP_MESSAGE.slice(0, -10)],
    )).toBe(false);
  });

  it("records only successful Pi Widget lifecycle calls", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-widget-observer-test-"));
    temporaryDirectories.push(directory);
    const tracePath = join(directory, "widget.jsonl");
    await writeFile(tracePath, "");
    const previousTracePath = process.env.PI_VIDEO_TUI_ACCEPTANCE_WIDGET_TRACE;
    process.env.PI_VIDEO_TUI_ACCEPTANCE_WIDGET_TRACE = tracePath;

    let sessionStart: ((event: unknown, context: unknown) => void) | undefined;
    const extension = {
      on(event: string, handler: (event: unknown, context: unknown) => void) {
        if (event === "session_start") sessionStart = handler;
      },
    } as unknown as Parameters<typeof registerAcceptanceWidgetObserver>[0];
    const ui = {
      setWidget(_key: string, component: unknown) {
        if (component === undefined) throw new Error("registry remove failed");
      },
    };

    try {
      registerAcceptanceWidgetObserver(extension);
      sessionStart?.({}, { ui });
      const setWidget = ui.setWidget as unknown as (...args: unknown[]) => void;
      setWidget("pi-video-tui", ["frame"]);
      expect(() => setWidget("pi-video-tui", undefined)).toThrow("registry remove failed");

      const trace = await readFile(tracePath, "utf8");
      expect(trace).toContain('"event":"widget-mounted"');
      expect(trace).not.toContain('"event":"widget-removed"');
    } finally {
      if (previousTracePath === undefined) {
        delete process.env.PI_VIDEO_TUI_ACCEPTANCE_WIDGET_TRACE;
      } else {
        process.env.PI_VIDEO_TUI_ACCEPTANCE_WIDGET_TRACE = previousTracePath;
      }
    }
  });

  it("rejects a preflight child that times out before exiting with code 0", () => {
    expect(() => assertCompletedChild({
      code: 0,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    }, [0], "test probe")).toThrow("test probe timed out");
  });

  it("writes an explicit failed preflight report when media is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-preflight-test-"));
    temporaryDirectories.push(directory);
    const result = await runProcess(process.execPath, [
      resolve("scripts/acceptance/run.ts"),
      "--artifacts",
      directory,
    ]);
    const report = JSON.parse(await readFile(join(directory, "report.json"), "utf8")) as {
      status?: unknown;
      phase?: unknown;
      error?: unknown;
    };

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--video is required");
    expect(report).toMatchObject({
      status: "failed",
      phase: "preflight",
    });
    expect(report.error).toContain("--video is required");
  });

  it("drives PTY input and resize with bounded actions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-pty-test-"));
    temporaryDirectories.push(directory);
    const planPath = join(directory, "plan.json");
    const rawOutputPath = join(directory, "pty.raw");
    const tracePath = join(directory, "pty.jsonl");
    const childProgram = [
      "import fcntl, os, signal, struct, termios, tty",
      "tty.setraw(0)",
      "def report(*_):",
      " size = struct.unpack('HHHH', fcntl.ioctl(0, termios.TIOCGWINSZ, b'\\0' * 8))",
      " print(f'SIZE:{size[1]}x{size[0]}', flush=True)",
      "signal.signal(signal.SIGWINCH, report)",
      "signal.signal(signal.SIGINT, lambda *_: print('KEY:3', flush=True))",
      "report()",
      "while True:",
      " value = os.read(0, 1)",
      " print(f'KEY:{value[0]}', flush=True)",
      " if value == b'\\x04': break",
    ].join("\n");
    await writeFile(planPath, JSON.stringify({
      command: ["python3", "-c", childProgram],
      cwd: directory,
      env: {},
      initialSize: { columns: 20, rows: 6 },
      rawOutputPath,
      tracePath,
      totalTimeoutMs: 8_000,
      cleanupGraceMs: 250,
      actions: [
        { type: "wait-file", path: rawOutputPath, contains: "SIZE:20x6", timeoutMs: 2_000, name: "started" },
        { type: "send", data: "q", name: "q-sent" },
        { type: "send-key", key: "enter", name: "enter-sent" },
        { type: "send-key", key: "escape", name: "escape-sent" },
        { type: "send-key", key: "ctrl-c", name: "ctrl-c-sent" },
        { type: "resize", columns: 30, rows: 8, name: "resized" },
        { type: "wait-file", path: rawOutputPath, contains: "SIZE:30x8", timeoutMs: 2_000, name: "resize-seen" },
        { type: "send-key", key: "ctrl-d", name: "ctrl-d-sent" },
        { type: "wait-exit", timeoutMs: 2_000, name: "exited" },
      ],
    }));

    const result = await runProcess("python3", [
      resolve("scripts/acceptance/pty-driver.py"),
      planPath,
    ]);
    const rawOutput = await readFile(rawOutputPath, "utf8");
    const trace = await readFile(tracePath, "utf8");

    expect(result.code, result.stderr).toBe(0);
    expect(rawOutput).toContain("SIZE:20x6");
    expect(rawOutput).toContain("SIZE:30x8");
    expect(rawOutput).toContain("KEY:113");
    expect(rawOutput).toContain("KEY:13");
    expect(rawOutput).toContain("KEY:27");
    expect(rawOutput).toContain("KEY:3");
    expect(rawOutput).toContain("KEY:4");
    expect(trace).toContain('\"event\":\"resize\"');
    expect(trace).toContain('\"event\":\"exit\"');
  });

  it("kills the owned PTY process group after an action timeout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-pty-timeout-test-"));
    temporaryDirectories.push(directory);
    const planPath = join(directory, "plan.json");
    const rawOutputPath = join(directory, "pty.raw");
    const tracePath = join(directory, "pty.jsonl");
    const descendantPidPath = join(directory, "descendant.pid");
    const childProgram = [
      "import pathlib, subprocess, sys, time",
      "child = subprocess.Popen(['sleep', '30'])",
      "pathlib.Path(sys.argv[1]).write_text(str(child.pid))",
      "time.sleep(30)",
    ].join("\n");
    await writeFile(planPath, JSON.stringify({
      command: ["python3", "-c", childProgram, descendantPidPath],
      cwd: directory,
      env: {},
      initialSize: { columns: 20, rows: 6 },
      rawOutputPath,
      tracePath,
      totalTimeoutMs: 3_000,
      cleanupGraceMs: 250,
      actions: [{
        type: "wait-file",
        path: descendantPidPath,
        contains: "never-present",
        timeoutMs: 150,
        name: "intentional-timeout",
      }],
    }));

    const result = await runProcess("python3", [
      resolve("scripts/acceptance/pty-driver.py"),
      planPath,
    ]);
    const descendantPid = Number(await readFile(descendantPidPath, "utf8"));
    const trace = await readFile(tracePath, "utf8");

    expect(result.code).toBe(1);
    expect(trace).toContain("timed out waiting");
    expect(trace).toContain('\"forcedCleanup\":true');
    expect(trace).toContain('\"remainingProcessGroups\":0');
    expect(processExists(descendantPid)).toBe(false);
  });

  it("cleans descendants even when the PTY group leader exits first", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-pty-orphan-test-"));
    temporaryDirectories.push(directory);
    const planPath = join(directory, "plan.json");
    const rawOutputPath = join(directory, "pty.raw");
    const tracePath = join(directory, "pty.jsonl");
    const descendantPidPath = join(directory, "descendant.pid");
    const childProgram = [
      "import pathlib, subprocess, sys, time",
      "child = subprocess.Popen(['python3', '-c', 'import signal, time; signal.signal(signal.SIGHUP, signal.SIG_IGN); time.sleep(30)'])",
      "pathlib.Path(sys.argv[1]).write_text(str(child.pid))",
      "time.sleep(0.1)",
    ].join("\n");
    await writeFile(planPath, JSON.stringify({
      command: ["python3", "-c", childProgram, descendantPidPath],
      cwd: directory,
      env: {},
      initialSize: { columns: 20, rows: 6 },
      rawOutputPath,
      tracePath,
      totalTimeoutMs: 3_000,
      cleanupGraceMs: 250,
      actions: [{
        type: "wait-file",
        path: descendantPidPath,
        contains: "never-present",
        timeoutMs: 2_000,
        name: "leader-exited",
      }],
    }));

    const result = await runProcess("python3", [
      resolve("scripts/acceptance/pty-driver.py"),
      planPath,
    ]);
    const descendantPid = Number(await readFile(descendantPidPath, "utf8"));
    const trace = await readFile(tracePath, "utf8");

    expect(result.code).toBe(1);
    expect(trace).toContain("PTY process exited while waiting");
    expect(trace).toContain('\"forcedCleanup\":true');
    expect(trace).toContain('\"remainingProcessGroups\":0');
    await expect(waitForProcessExit(descendantPid)).resolves.toBeUndefined();
  });

  it("supervises helper timeout and performs recorded process-group fallback cleanup", async () => {
    const timeout = await runChild(process.execPath, [
      "-e",
      "setInterval(() => {}, 1000)",
    ], { timeoutMs: 50, terminationGraceMs: 100 });
    expect(timeout.timedOut).toBe(true);
    expect(timeout.code).not.toBe(0);

    if (process.platform === "win32") return;
    const directory = await mkdtemp(join(tmpdir(), "pi-video-supervisor-test-"));
    temporaryDirectories.push(directory);
    const tracePath = join(directory, "driver.jsonl");
    const child = spawn("sh", ["-c", "trap '' TERM; sleep 30"], {
      detached: true,
      stdio: "ignore",
    });
    if (child.pid === undefined) throw new Error("detached process did not start");
    const close = new Promise<void>((resolveClose) => child.once("close", () => resolveClose()));
    await writeFile(tracePath, `${JSON.stringify({
      event: "start",
      processGroup: child.pid,
    })}\n`);

    await expect(cleanupRecordedProcessGroup(tracePath)).resolves.toBe(true);
    await close;
    expect(processExists(child.pid)).toBe(false);
  });

  it("forwards a directed entry signal and waits for helper cleanup", async () => {
    if (process.platform === "win32") return;
    const directory = await mkdtemp(join(tmpdir(), "pi-video-entry-signal-test-"));
    temporaryDirectories.push(directory);
    const helperPath = join(directory, "signal-helper.py");
    const descendantPidPath = join(directory, "descendant.pid");
    const entryPath = join(directory, "entry.ts");
    await writeFile(helperPath, [
      "import pathlib, signal, subprocess, sys, time",
      "child = subprocess.Popen(['sleep', '30'])",
      "pathlib.Path(sys.argv[1]).write_text(str(child.pid))",
      "def stop(*_):",
      " child.terminate()",
      " try: child.wait(timeout=1)",
      " except subprocess.TimeoutExpired:",
      "  child.kill()",
      "  child.wait()",
      " raise SystemExit(0)",
      "signal.signal(signal.SIGINT, stop)",
      "signal.signal(signal.SIGTERM, stop)",
      "signal.signal(signal.SIGHUP, stop)",
      "while True: time.sleep(0.1)",
    ].join("\n"));
    const supervisorUrl = pathToFileURL(resolve("scripts/acceptance/process-supervisor.ts")).href;
    await writeFile(entryPath, [
      `import { runChildWithProcessSignals } from ${JSON.stringify(supervisorUrl)};`,
      `const result = await runChildWithProcessSignals("python3", ${JSON.stringify([helperPath, descendantPidPath])}, { timeoutMs: 30_000, terminationGraceMs: 500 });`,
      `process.exitCode = result.interruptedSignal === "SIGTERM" ? 143 : 2;`,
    ].join("\n"));

    const entry = spawn(process.execPath, [entryPath], { stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise<number | null>((resolveClose, reject) => {
      entry.once("error", reject);
      entry.once("close", resolveClose);
    });
    await waitForFileText(descendantPidPath, "", 2_000);
    const descendantPid = Number(await readFile(descendantPidPath, "utf8"));

    entry.kill("SIGTERM");
    const code = await closed;

    expect(code).toBe(143);
    await expect(waitForProcessExit(descendantPid)).resolves.toBeUndefined();
  });

  it("observes native control and PIV1 messages without changing stdout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-native-proxy-test-"));
    temporaryDirectories.push(directory);
    const fakeNative = join(directory, "fake-native.py");
    const tracePath = join(directory, "native.jsonl");
    await writeFile(fakeNative, [
      "#!/usr/bin/env python3",
      "import struct, sys",
      "def message(kind, width=0, height=0, stride=0, sequence=0, payload=b''):",
      " return struct.pack('<4sBBHHHII', b'PIV1', kind, 0, width, height, stride, len(payload), sequence) + payload",
      "sys.stdout.buffer.write(message(1, 1, 2))",
      "sys.stdout.buffer.write(message(2, 1, 2, 4, 7, b'12345678'))",
      "sys.stdout.buffer.flush()",
      "for line in sys.stdin:",
      " if line.strip() == 'stop': break",
      "sys.stdout.buffer.write(message(3, payload=b'stopped'))",
      "sys.stdout.buffer.flush()",
    ].join("\n"));
    await chmod(fakeNative, 0o755);

    const mediaPath = "/tmp/验收 媒体 空格.mp4";
    const proxy = spawn(resolve("scripts/acceptance/native-proxy.py"), ["--video", mediaPath], {
      env: {
        ...process.env,
        PI_VIDEO_TUI_ACCEPTANCE_REAL_NATIVE: fakeNative,
        PI_VIDEO_TUI_ACCEPTANCE_NATIVE_TRACE: tracePath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    proxy.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    proxy.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    proxy.stdin.end("resize 30 10\nstop\n");
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolveClose, reject) => {
      proxy.once("error", reject);
      proxy.once("close", (exitCode, signal) => resolveClose([exitCode, signal]));
    });
    const output = Buffer.concat(stdout);
    const trace = await readFile(tracePath, "utf8");

    expect(code, Buffer.concat(stderr).toString("utf8")).toBe(0);
    expect(output.subarray(0, 4).toString("ascii")).toBe("PIV1");
    expect(output).toHaveLength(20 + 20 + 8 + 20 + "stopped".length);
    expect(trace).toContain('\"event\":\"start\"');
    expect(trace).toContain(mediaPath);
    expect(trace).toContain('\"event\":\"ready\"');
    expect(trace).toContain('\"event\":\"frame\"');
    expect(trace).toContain('\"line\":\"resize 30 10\"');
    expect(trace).toContain('\"event\":\"end\"');
    expect(trace).toContain('\"event\":\"exit\"');
  });

  it("forwards native proxy signals without signal-handler trace I/O", async () => {
    if (process.platform === "win32") return;
    const directory = await mkdtemp(join(tmpdir(), "pi-video-native-signal-test-"));
    temporaryDirectories.push(directory);
    const fakeNative = join(directory, "signal-native.py");
    const tracePath = join(directory, "native.jsonl");
    await writeFile(fakeNative, [
      "#!/usr/bin/env python3",
      "import signal, struct, sys, time",
      "sys.stdout.buffer.write(struct.pack('<4sBBHHHII', b'PIV1', 1, 0, 1, 2, 0, 0, 0))",
      "sys.stdout.buffer.flush()",
      "signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))",
      "while True: time.sleep(1)",
    ].join("\n"));
    await chmod(fakeNative, 0o755);

    const proxy = spawn(resolve("scripts/acceptance/native-proxy.py"), ["--video", "/tmp/video.mp4"], {
      env: {
        ...process.env,
        PI_VIDEO_TUI_ACCEPTANCE_REAL_NATIVE: fakeNative,
        PI_VIDEO_TUI_ACCEPTANCE_NATIVE_TRACE: tracePath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = new Promise<number | null>((resolveClose, reject) => {
      proxy.once("error", reject);
      proxy.once("close", resolveClose);
    });
    proxy.stdin.end();
    await waitForFileText(tracePath, '"event":"ready"', 2_000);
    proxy.kill("SIGTERM");
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error("native proxy did not exit after SIGTERM")),
        2_000,
      );
    });
    const code = await Promise.race([closed, timeout]);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    const trace = await readFile(tracePath, "utf8");

    expect(code).toBe(0);
    expect(trace).toContain('"event":"signal"');
    expect(trace).toContain('"signal":15');
    expect(trace).toContain('"event":"exit"');
  });

  it("serves a deterministic OpenAI-compatible mixed stream and records q input", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-provider-test-"));
    temporaryDirectories.push(directory);
    const tracePath = join(directory, "provider.jsonl");
    const provider = await startDeterministicProvider({
      tracePath,
      responseMode: "mixed",
      chunkDelayMs: 0,
    });

    try {
      const response = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "acceptance-model",
          stream: true,
          messages: [{ role: "user", content: ACCEPTANCE_MESSAGE }],
        }),
      });
      const body = await response.text();

      const streamedText = extractStreamedText(body);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(streamedText).toContain("ACCEPTANCE_PLAIN_TEXT");
      expect(streamedText).toContain("Acceptance markdown");
      expect(streamedText).toContain(ACCEPTANCE_REPLY_TAIL);
      expect(body).toContain("data: [DONE]");
      expect(provider.requests).toEqual([
        expect.objectContaining({ latestUserText: ACCEPTANCE_MESSAGE }),
      ]);
      expect(await readFile(tracePath, "utf8")).toContain(ACCEPTANCE_MESSAGE);
    } finally {
      await provider.close();
    }
  });

  it("drains active provider handlers before the closed trace event", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-video-provider-close-test-"));
    temporaryDirectories.push(directory);
    const tracePath = join(directory, "provider.jsonl");
    const provider = await startDeterministicProvider({
      tracePath,
      responseMode: "plain",
      chunkDelayMs: 100,
      initialDelayMs: 0,
    });
    const response = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "acceptance-model",
        stream: true,
        messages: [{ role: "user", content: ACCEPTANCE_MESSAGE }],
      }),
    });

    await response.body?.cancel();
    await provider.close();
    const traceAtClose = await readFile(tracePath, "utf8");
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));

    expect(traceAtClose).toContain('"event":"response-aborted"');
    expect(traceAtClose.trimEnd().endsWith('"event":"closed"}')).toBe(true);
    expect(await readFile(tracePath, "utf8")).toBe(traceAtClose);
  });

  it.each([
    { mode: "plain" as const, present: "ACCEPTANCE_PLAIN_TEXT", absent: "Acceptance markdown" },
    { mode: "markdown" as const, present: "Acceptance markdown", absent: "ACCEPTANCE_PLAIN_TEXT" },
  ])("serves an explicit $mode response mode", async ({ mode, present, absent }) => {
    const directory = await mkdtemp(join(tmpdir(), `pi-video-provider-${mode}-test-`));
    temporaryDirectories.push(directory);
    const provider = await startDeterministicProvider({
      tracePath: join(directory, "provider.jsonl"),
      responseMode: mode,
      chunkDelayMs: 0,
    });

    try {
      const response = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "acceptance-model",
          stream: true,
          messages: [{ role: "user", content: ACCEPTANCE_MESSAGE }],
        }),
      });
      const streamedText = extractStreamedText(await response.text());
      expect(streamedText).toContain(present);
      expect(streamedText).not.toContain(absent);
      expect(streamedText).toContain(ACCEPTANCE_REPLY_TAIL);
    } finally {
      await provider.close();
    }
  });
});

function extractStreamedText(body: string): string {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: {") && line.includes("\"choices\""))
    .map((line) => JSON.parse(line.slice("data: ".length)) as {
      choices?: Array<{ delta?: { content?: string } }>;
    })
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
    .join("");
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForFileText(path: string, text: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      if ((await readFile(path, "utf8")).includes(text)) return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${text} in ${path}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (processExists(pid)) {
    if (Date.now() >= deadline) throw new Error(`process ${pid} remained alive`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

function runProcess(command: string, args: string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolveProcess, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolveProcess({ code, stdout, stderr }));
  });
}
