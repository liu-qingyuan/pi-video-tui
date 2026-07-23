import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

export interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface SignalAwareChildResult extends ChildResult {
  interruptedSignal: NodeJS.Signals | null;
}

interface RunChildOptions {
  timeoutMs: number;
  terminationGraceMs?: number;
  abortSignal?: AbortSignal;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export function runChild(
  command: string,
  args: readonly string[],
  options: RunChildOptions,
): Promise<ChildResult> {
  return new Promise((resolveChild, reject) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let terminating = false;
    const terminate = () => {
      if (terminating || child.exitCode !== null || child.signalCode !== null) return;
      terminating = true;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(
        () => child.kill("SIGKILL"),
        options.terminationGraceMs ?? 2_000,
      );
      forceKillTimer.unref();
    };
    const onAbort = () => terminate();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout = boundedTail(stdout + chunk); });
    child.stderr.on("data", (chunk: string) => { stderr = boundedTail(stderr + chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    if (options.abortSignal?.aborted) onAbort();
    else options.abortSignal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.abortSignal?.removeEventListener("abort", onAbort);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanup();
      resolveChild({ code, signal, stdout, stderr, timedOut });
    });
  });
}

export async function runChildWithProcessSignals(
  command: string,
  args: readonly string[],
  options: Omit<RunChildOptions, "abortSignal">,
): Promise<SignalAwareChildResult> {
  const controller = new AbortController();
  let interruptedSignal: NodeJS.Signals | null = null;
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => {
      interruptedSignal ??= signal;
      controller.abort();
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  try {
    const result = await runChild(command, args, { ...options, abortSignal: controller.signal });
    return { ...result, interruptedSignal };
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

export async function cleanupRecordedProcessGroup(tracePath: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  const records = await readTraceRecords(tracePath);
  const exit = findLast(records, (record) => record.event === "exit");
  if (exit?.remainingProcessGroups === 0) return false;
  const start = records.find((record) => record.event === "start");
  const processGroup = positiveInteger(start?.processGroup);
  if (processGroup === null || !processGroupExists(processGroup)) return false;

  signalProcessGroup(processGroup, "SIGTERM");
  await waitForProcessGroupExit(processGroup, 750);
  if (processGroupExists(processGroup)) {
    signalProcessGroup(processGroup, "SIGKILL");
    await waitForProcessGroupExit(processGroup, 1_500);
  }
  if (processGroupExists(processGroup)) {
    throw new Error(`PTY process group ${processGroup} survived supervisor cleanup`);
  }
  return true;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readTraceRecords(path: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(path, "utf8").catch(() => "");
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        records.push(value as Record<string, unknown>);
      }
    } catch {
      // The report parser records malformed trace lines as verdict failures.
    }
  }
  return records;
}

function processGroupExists(processGroup: number): boolean {
  try {
    process.kill(-processGroup, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalProcessGroup(processGroup: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroup, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function waitForProcessGroupExit(processGroup: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (processGroupExists(processGroup) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 1
    ? value
    : null;
}

function findLast<T>(values: readonly T[], predicate: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) return value;
  }
  return undefined;
}

function boundedTail(value: string): string {
  return value.length <= 64 * 1024 ? value : value.slice(-64 * 1024);
}
