#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve as resolvePath, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PreflightFailure,
  runPreflight,
  type PreflightCheck,
  type PreflightResult,
} from "./preflight.ts";
import {
  cleanupRecordedProcessGroup,
  isProcessAlive,
  runChildWithProcessSignals,
  type ChildResult,
} from "./process-supervisor.ts";
import { createScenarioReport, type ScenarioReport, type TraceEvent } from "./report.ts";
import {
  startDeterministicProvider,
  type DeterministicProvider,
  type ProviderResponseMode,
} from "./provider.ts";
import {
  ACCEPTANCE_API_KEY,
  ACCEPTANCE_MODEL_ID,
  ACCEPTANCE_PROVIDER_ID,
  buildScenarioPlan,
  parseScenarioSelection,
  type DriverAction,
  type ScenarioName,
} from "./scenarios.ts";

const REPOSITORY_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "../..");

interface CliOptions {
  videoPath?: string;
  scenarioValues: string[];
  columns: number;
  rows: number;
  timeoutMs: number;
  eofTimeoutMs: number;
  responseMode: ProviderResponseMode;
  artifactsDirectory: string;
  reportPath: string;
  nativeBinary: string;
  piBinary: string;
  help: boolean;
}

interface ScenarioExecutionReport extends ScenarioReport {
  runtimeError?: string;
  interruptedSignal?: NodeJS.Signals;
  artifacts: Record<string, string>;
}

interface AggregateReport {
  schemaVersion: 1;
  generatedAt: string;
  status: "passed" | "failed";
  phase: "preflight" | "acceptance";
  error?: string;
  preflight?: PreflightResult;
  checks?: PreflightCheck[];
  scenarios: ScenarioExecutionReport[];
  artifactsDirectory: string;
}

async function main(): Promise<number> {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return 0;
  }

  await mkdir(options.artifactsDirectory, { recursive: true });
  let preflight: PreflightResult;
  try {
    preflight = await runPreflight({
      repositoryRoot: REPOSITORY_ROOT,
      videoPath: options.videoPath,
      nativeBinary: options.nativeBinary,
      piBinary: options.piBinary,
    });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    const report: AggregateReport = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      status: "failed",
      phase: "preflight",
      error: failure.message,
      checks: error instanceof PreflightFailure ? error.checks : [],
      scenarios: [],
      artifactsDirectory: options.artifactsDirectory,
    };
    await writeJson(options.reportPath, report);
    console.error(`FAIL preflight: ${failure.message}`);
    console.error(`Report: ${options.reportPath}`);
    return 1;
  }

  const selection = parseScenarioSelection(options.scenarioValues.join(",") || undefined);
  const scenarios: ScenarioExecutionReport[] = [];
  for (const scenario of selection) {
    const report = await runScenario(scenario, options, preflight);
    scenarios.push(report);
    printScenarioSummary(report);
    if (report.interruptedSignal) break;
  }

  const aggregate: AggregateReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    status: scenarios.every((scenario) => scenario.status === "passed") ? "passed" : "failed",
    phase: "acceptance",
    preflight,
    scenarios,
    artifactsDirectory: options.artifactsDirectory,
  };
  await writeJson(options.reportPath, aggregate);
  console.log(`Report: ${options.reportPath}`);
  const interruptedSignal = scenarios.find((scenario) => scenario.interruptedSignal)?.interruptedSignal;
  return interruptedSignal ? signalExitCode(interruptedSignal) : aggregate.status === "passed" ? 0 : 1;
}

async function runScenario(
  scenario: ScenarioName,
  options: CliOptions,
  preflight: PreflightResult,
): Promise<ScenarioExecutionReport> {
  const scenarioDirectory = join(options.artifactsDirectory, scenario);
  const agentDirectory = join(scenarioDirectory, "agent");
  const sessionDirectory = join(scenarioDirectory, "sessions");
  const providerTracePath = join(scenarioDirectory, "provider.jsonl");
  const nativeTracePath = join(scenarioDirectory, "native.jsonl");
  const driverTracePath = join(scenarioDirectory, "driver.jsonl");
  const widgetTracePath = join(scenarioDirectory, "widget.jsonl");
  const rawOutputPath = join(scenarioDirectory, "pty.raw");
  const tuiLogPath = join(scenarioDirectory, "tui.log");
  const driverPlanPath = join(scenarioDirectory, "driver-plan.json");
  const driverStderrPath = join(scenarioDirectory, "driver.stderr.log");
  const scenarioReportPath = join(scenarioDirectory, "report.json");
  await Promise.all([
    mkdir(agentDirectory, { recursive: true }),
    mkdir(sessionDirectory, { recursive: true }),
  ]);
  await Promise.all([
    providerTracePath,
    nativeTracePath,
    driverTracePath,
    widgetTracePath,
    rawOutputPath,
    tuiLogPath,
    driverStderrPath,
  ].map((path) => writeFile(path, "")));

  let runtimeError: string | undefined;
  let interruptedSignal: NodeJS.Signals | undefined;
  let provider: DeterministicProvider | undefined;
  let driverResult: ChildResult | undefined;
  try {
    provider = await startDeterministicProvider({
      tracePath: providerTracePath,
      responseMode: options.responseMode,
    });
    await writeIsolatedConfiguration(agentDirectory, provider.baseUrl, preflight);
    const plan = buildScenarioPlan(scenario, {
      nativeTracePath,
      providerTracePath,
      tuiLogPath,
      timeoutMs: options.timeoutMs,
      eofTimeoutMs: options.eofTimeoutMs,
      columns: options.columns,
      rows: options.rows,
    });
    const command = [
      preflight.piBinary,
      "--no-session",
      "--no-tools",
      "--no-context-files",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-approve",
      "--offline",
      "--extension", join(REPOSITORY_ROOT, "scripts", "acceptance", "widget-observer.ts"),
      "--extension", join(REPOSITORY_ROOT, "src", "index.ts"),
      "--provider", ACCEPTANCE_PROVIDER_ID,
      "--model", ACCEPTANCE_MODEL_ID,
      "--api-key", ACCEPTANCE_API_KEY,
      "--thinking", "off",
    ];
    const totalTimeoutMs = actionPlanTimeout(plan.actions);
    await writeJson(driverPlanPath, {
      command,
      cwd: REPOSITORY_ROOT,
      env: {
        PI_CODING_AGENT_DIR: agentDirectory,
        PI_CODING_AGENT_SESSION_DIR: sessionDirectory,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        PI_TUI_WRITE_LOG: tuiLogPath,
        PI_VIDEO_TUI_ACCEPTANCE_REAL_NATIVE: preflight.nativeBinary,
        PI_VIDEO_TUI_ACCEPTANCE_NATIVE_TRACE: nativeTracePath,
        PI_VIDEO_TUI_ACCEPTANCE_WIDGET_TRACE: widgetTracePath,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        TERM_PROGRAM: plan.termProgram ?? "pi-video-tui-acceptance",
      },
      unsetEnv: [
        "NO_COLOR",
        "PI_VIDEO_TUI_VIDEO",
        "PI_VIDEO_TUI_NATIVE",
        "PI_VIDEO_TUI_DISABLED",
        "PI_VIDEO_INTRO_VIDEO",
        "PI_VIDEO_INTRO_NATIVE",
        "PI_VIDEO_INTRO_DISABLED",
      ],
      initialSize: plan.initialSize,
      rawOutputPath,
      tracePath: driverTracePath,
      observedFiles: [providerTracePath, nativeTracePath, widgetTracePath, tuiLogPath],
      totalTimeoutMs,
      cleanupGraceMs: 1_500,
      actions: plan.actions,
    });
    const signalAwareResult = await runChildWithProcessSignals("python3", [
      join(REPOSITORY_ROOT, "scripts", "acceptance", "pty-driver.py"),
      driverPlanPath,
    ], {
      timeoutMs: totalTimeoutMs + 5_000,
      terminationGraceMs: 8_000,
    });
    driverResult = signalAwareResult;
    interruptedSignal = signalAwareResult.interruptedSignal ?? undefined;
    await writeFile(driverStderrPath, driverResult.stderr, "utf8");
    if (interruptedSignal) runtimeError = `acceptance entry interrupted by ${interruptedSignal}`;
    else if (driverResult.timedOut) runtimeError = "PTY helper exceeded its supervisor timeout";
  } catch (error) {
    runtimeError = error instanceof Error ? error.message : String(error);
  } finally {
    if (provider) {
      try {
        await provider.close();
      } catch (error) {
        runtimeError ??= `provider cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  try {
    if (await cleanupRecordedProcessGroup(driverTracePath)) {
      runtimeError ??= "PTY process group required supervisor fallback cleanup";
    }
  } catch (error) {
    runtimeError ??= `supervisor cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  const [
    rawOutput,
    tuiOutput,
    nativeOutput,
    driverEvents,
    nativeEvents,
    providerEvents,
    widgetEvents,
  ] = await Promise.all([
    readBytes(rawOutputPath),
    readBytes(tuiLogPath),
    readBytes(nativeTracePath),
    readJsonLines(driverTracePath),
    readJsonLines(nativeTracePath),
    readJsonLines(providerTracePath),
    readJsonLines(widgetTracePath),
  ]);
  const ownedPids = nativeEvents
    .filter((event) => event.event === "start")
    .flatMap((event) => [numberOrNull(event.proxyPid), numberOrNull(event.sidecarPid)])
    .filter((pid): pid is number => pid !== null);
  const remainingOwnedProcesses = new Set(ownedPids.filter(isProcessAlive)).size;
  const plan = buildScenarioPlan(scenario, {
    nativeTracePath,
    providerTracePath,
    tuiLogPath,
    timeoutMs: options.timeoutMs,
    eofTimeoutMs: options.eofTimeoutMs,
    columns: options.columns,
    rows: options.rows,
  });
  let baseReport: ScenarioReport;
  try {
    baseReport = await createScenarioReport({
      scenario,
      initialSize: plan.initialSize,
      rawOutput,
      tuiOutput,
      tuiLogPath,
      nativeOutput,
      nativeTracePath,
      driverEvents,
      nativeEvents,
      providerEvents,
      widgetEvents,
      remainingOwnedProcesses,
    });
  } catch (error) {
    runtimeError ??= `trace analysis failed: ${error instanceof Error ? error.message : String(error)}`;
    baseReport = await createScenarioReport({
      scenario,
      initialSize: plan.initialSize,
      rawOutput: new Uint8Array(),
      tuiOutput: new Uint8Array(),
      tuiLogPath,
      nativeOutput: new Uint8Array(),
      nativeTracePath,
      driverEvents: [],
      nativeEvents: [],
      providerEvents,
      widgetEvents,
      remainingOwnedProcesses,
    });
  }
  const report: ScenarioExecutionReport = {
    ...baseReport,
    ...(runtimeError ? { runtimeError } : {}),
    ...(interruptedSignal ? { interruptedSignal } : {}),
    artifacts: {
      directory: scenarioDirectory,
      driverPlan: driverPlanPath,
      driverTrace: driverTracePath,
      nativeTrace: nativeTracePath,
      providerTrace: providerTracePath,
      widgetTrace: widgetTracePath,
      rawPty: rawOutputPath,
      tuiLog: tuiLogPath,
      driverStderr: driverStderrPath,
    },
  };
  if (runtimeError || (driverResult !== undefined && driverResult.code !== 0)) report.status = "failed";
  await writeJson(scenarioReportPath, report);
  report.artifacts.report = scenarioReportPath;
  return report;
}

async function writeIsolatedConfiguration(
  agentDirectory: string,
  providerBaseUrl: string,
  preflight: PreflightResult,
): Promise<void> {
  await writeJson(join(agentDirectory, "models.json"), {
    providers: {
      [ACCEPTANCE_PROVIDER_ID]: {
        baseUrl: providerBaseUrl,
        api: "openai-completions",
        apiKey: ACCEPTANCE_API_KEY,
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          supportsUsageInStreaming: true,
          maxTokensField: "max_tokens",
        },
        models: [{
          id: ACCEPTANCE_MODEL_ID,
          name: "Pi Video TUI Acceptance",
          reasoning: false,
          input: ["text"],
          contextWindow: 8_192,
          maxTokens: 2_048,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  });
  await writeJson(join(agentDirectory, "settings.json"), {
    defaultProvider: ACCEPTANCE_PROVIDER_ID,
    defaultModel: ACCEPTANCE_MODEL_ID,
    defaultThinkingLevel: "off",
    quietStartup: true,
    theme: "dark",
    defaultProjectTrust: "never",
    enableInstallTelemetry: false,
    transport: "sse",
    retry: { enabled: false, provider: { maxRetries: 0 } },
    terminal: { showImages: false },
  });
  await writeJson(join(agentDirectory, "pi-video-tui.json"), {
    enabled: true,
    videoPath: preflight.videoPath,
    fps: 15,
    maxWidth: null,
    maxRows: null,
    volume: 0,
    nativeBinary: join(REPOSITORY_ROOT, "scripts", "acceptance", "native-proxy.py"),
  });
}

function parseArguments(args: readonly string[]): CliOptions {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  let artifactsDirectory = join(REPOSITORY_ROOT, ".artifacts", `pi-video-tui-acceptance-${timestamp}-${process.pid}`);
  let reportPath: string | undefined;
  let videoPath: string | undefined;
  let nativeBinary = join(
    REPOSITORY_ROOT,
    "native",
    "target",
    "release",
    process.platform === "win32" ? "pi-video-tui-native.exe" : "pi-video-tui-native",
  );
  let piBinary = join(REPOSITORY_ROOT, "node_modules", ".bin", process.platform === "win32" ? "pi.cmd" : "pi");
  let columns = 120;
  let rows = 40;
  let timeoutMs = 15_000;
  let eofTimeoutMs = 120_000;
  let responseMode: ProviderResponseMode = "mixed";
  let help = false;
  const scenarioValues: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    const value = () => {
      const next = args[++index];
      if (next === undefined) throw new Error(`${argument} requires a value`);
      return next;
    };
    switch (argument) {
      case "--video":
      case "--media":
        videoPath = value();
        break;
      case "--scenario":
        scenarioValues.push(value());
        break;
      case "--columns":
        columns = positiveInteger(value(), argument);
        break;
      case "--rows":
        rows = positiveInteger(value(), argument);
        break;
      case "--timeout-ms":
        timeoutMs = positiveInteger(value(), argument);
        break;
      case "--eof-timeout-ms":
        eofTimeoutMs = positiveInteger(value(), argument);
        break;
      case "--response": {
        const mode = value();
        if (mode !== "plain" && mode !== "markdown" && mode !== "mixed") {
          throw new Error(`--response must be plain, markdown, or mixed; received ${mode}`);
        }
        responseMode = mode;
        break;
      }
      case "--artifacts":
        artifactsDirectory = resolvePath(value());
        break;
      case "--report":
        reportPath = resolvePath(value());
        break;
      case "--native":
        nativeBinary = resolvePath(value());
        break;
      case "--pi":
        piBinary = resolvePath(value());
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        throw new Error(`Unknown acceptance option: ${argument}`);
    }
  }

  artifactsDirectory = resolvePath(artifactsDirectory);
  return {
    videoPath,
    scenarioValues,
    columns,
    rows,
    timeoutMs,
    eofTimeoutMs,
    responseMode,
    artifactsDirectory,
    reportPath: reportPath ?? join(artifactsDirectory, "report.json"),
    nativeBinary,
    piBinary,
    help,
  };
}

function actionPlanTimeout(actions: readonly DriverAction[]): number {
  const planned = actions.reduce((total, action) => {
    if (action.type === "wait-file" || action.type === "wait-exit") return total + action.timeoutMs;
    if (action.type === "sleep") return total + action.milliseconds;
    return total;
  }, 0);
  return planned + 10_000;
}

function printScenarioSummary(report: ScenarioExecutionReport): void {
  const label = report.status === "passed" ? "PASS" : "FAIL";
  console.log(`${label} ${report.scenario}: frames=${report.video.distinctFrameSequences}, clears=${report.ansi.fullScreenClears}, native-resizes=${report.native.resizeCount}, remaining=${report.cleanup.remainingProcesses}`);
  for (const assertion of report.assertions.filter((value) => !value.passed)) {
    console.log(`  - ${assertion.name}: expected ${formatValue(assertion.expected)}, got ${formatValue(assertion.actual)}`);
  }
  if (report.runtimeError) console.log(`  - runtime: ${report.runtimeError}`);
}

function printUsage(): void {
  console.log(`Usage: npm run acceptance:tui -- --video <path> [options]

Options:
  --scenario <name[,name]>  baseline (default), resize, editor-wrap, eof,
                            ctrl-c, ctrl-d, ghostty, or all
  --columns <n>             Initial PTY columns (default: 120)
  --rows <n>                Initial PTY rows (default: 40)
  --timeout-ms <n>          Deadline for ordinary waits (default: 15000)
  --eof-timeout-ms <n>      Natural EOF deadline (default: 120000)
  --response <mode>         plain, markdown, or mixed (default: mixed)
  --native <path>           Real native sidecar path
  --pi <path>               Pi CLI path (default: repository-installed Pi)
  --artifacts <directory>   Trace and report directory
  --report <path>           Aggregate JSON report path
  --help                    Show this help`);
}

async function readJsonLines(path: string): Promise<TraceEvent[]> {
  const text = (await readFile(path, "utf8").catch(() => "")).trim();
  if (!text) return [];
  const events: TraceEvent[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("record is not an object");
      }
      events.push(value as TraceEvent);
    } catch (error) {
      events.push({
        event: "trace-parse-error",
        line: index + 1,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return events;
}

async function readBytes(path: string): Promise<Uint8Array> {
  return readFile(path).catch(() => Buffer.alloc(0));
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function positiveInteger(value: string, option: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`${option} must be a positive integer; received ${value}`);
  }
  return number;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function formatValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === "SIGHUP") return 129;
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  return 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
