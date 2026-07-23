export const ACCEPTANCE_PROVIDER_ID = "acceptance";
export const ACCEPTANCE_MODEL_ID = "acceptance-model";
export const ACCEPTANCE_API_KEY = "acceptance-key";
export const ACCEPTANCE_MESSAGE = "q ACCEPTANCE_MESSAGE";
export const ACCEPTANCE_CTRL_C_MESSAGE = "q ACCEPTANCE_CTRL_C_KEPT";
export const ACCEPTANCE_EDITOR_WRAP_MESSAGE = `q EDITOR_WRAP_${"0123456789".repeat(50)}`;
export const ACCEPTANCE_REPLY_TAIL = "ACCEPTANCE_REPLY_TAIL";
export const GHOSTTY_RESTORED_MARKER = "WRITER_RESTORED";
export const ACCEPTANCE_MAX_HEIGHT_PERCENT = 50;

export const SCENARIO_NAMES = [
  "baseline",
  "resize",
  "editor-wrap",
  "eof",
  "ctrl-c",
  "ctrl-d",
  "ghostty",
] as const;

export type ScenarioName = (typeof SCENARIO_NAMES)[number];
export type DriverKey = "enter" | "escape" | "ctrl-c" | "ctrl-d";

export type DriverAction =
  | { type: "sleep"; milliseconds: number; name?: string }
  | { type: "send"; data: string; name?: string }
  | { type: "send-key"; key: DriverKey; name?: string }
  | { type: "resize"; columns: number; rows: number; name?: string }
  | { type: "checkpoint"; name: string }
  | {
      type: "wait-file";
      path: string;
      contains: string;
      timeoutMs: number;
      name: string;
    }
  | { type: "wait-exit"; timeoutMs: number; name: string };

export interface ScenarioPaths {
  nativeTracePath: string;
  providerTracePath: string;
  tuiLogPath: string;
  timeoutMs: number;
  eofTimeoutMs: number;
  columns?: number;
  rows?: number;
}

export interface ScenarioPlan {
  name: ScenarioName;
  initialSize: { columns: number; rows: number };
  termProgram?: string;
  actions: DriverAction[];
}

export function parseScenarioSelection(value: string | undefined): ScenarioName[] {
  if (value === undefined || value.trim() === "") return ["baseline"];
  if (value.trim().toLowerCase() === "all") return [...SCENARIO_NAMES];

  const selected: ScenarioName[] = [];
  for (const rawName of value.split(",")) {
    const name = rawName.trim().toLowerCase();
    if (!isScenarioName(name)) throw new Error(`Unknown acceptance scenario: ${name}`);
    if (!selected.includes(name)) selected.push(name);
  }
  if (selected.length === 0) throw new Error("At least one acceptance scenario is required");
  return selected;
}

export function buildScenarioPlan(
  name: ScenarioName,
  paths: ScenarioPaths,
): ScenarioPlan {
  const initialSize = {
    columns: paths.columns ?? 120,
    rows: paths.rows ?? 40,
  };
  const waitForVideo = waitFile(
    paths.nativeTracePath,
    '"event":"frame"',
    paths.timeoutMs,
    "video-playing",
  );
  const waitForNativeExit = () => waitFile(
    paths.nativeTracePath,
    '"event":"exit"',
    paths.timeoutMs,
    "video-closed",
  );
  const exitPi = (): DriverAction[] => [
    { type: "sleep", milliseconds: 150, name: "widget-removed" },
    { type: "send-key", key: "ctrl-d", name: "pi-exit-requested" },
    { type: "wait-exit", timeoutMs: paths.timeoutMs, name: "pi-exited" },
  ];

  switch (name) {
    case "baseline":
      return {
        name,
        initialSize,
        actions: [
          waitForVideo,
          { type: "sleep", milliseconds: 400, name: "initial-frame-progress" },
          { type: "send", data: ACCEPTANCE_MESSAGE, name: "message-typed" },
          { type: "send-key", key: "enter", name: "message-submitted" },
          waitFile(paths.providerTracePath, ACCEPTANCE_MESSAGE, paths.timeoutMs, "stream-start"),
          waitFile(paths.tuiLogPath, ACCEPTANCE_REPLY_TAIL, paths.timeoutMs, "reply-visible"),
          { type: "sleep", milliseconds: 750, name: "stream-frame-progress" },
          { type: "send-key", key: "escape", name: "dismiss-sent" },
          waitForNativeExit(),
          ...exitPi(),
        ],
      };
    case "resize": {
      const target = initialSize.columns === 160 && initialSize.rows === 50
        ? { columns: 120, rows: 40 }
        : { columns: 160, rows: 50 };
      const layoutAvailableRows = Math.max(1, target.rows - 6 - 1);
      const expectedPixelHeight = Math.max(
        1,
        Math.floor((layoutAvailableRows * ACCEPTANCE_MAX_HEIGHT_PERCENT) / 100),
      ) * 2;
      return {
        name,
        initialSize,
        actions: [
          waitForVideo,
          { type: "sleep", milliseconds: 300 },
          { type: "resize", ...target, name: "terminal-resized" },
          waitFile(
            paths.nativeTracePath,
            `"line":"resize ${target.columns} ${expectedPixelHeight}"`,
            paths.timeoutMs,
            "native-resized",
          ),
          { type: "sleep", milliseconds: 250, name: "resize-settled" },
          { type: "sleep", milliseconds: 750, name: "resized-frame-progress" },
          { type: "send-key", key: "escape", name: "dismiss-sent" },
          waitForNativeExit(),
          ...exitPi(),
        ],
      };
    }
    case "editor-wrap": {
      return {
        name,
        initialSize,
        actions: [
          waitForVideo,
          { type: "send", data: ACCEPTANCE_EDITOR_WRAP_MESSAGE, name: "long-editor-input" },
          waitFile(paths.nativeTracePath, '"event":"control"', paths.timeoutMs, "editor-resized-video"),
          { type: "send-key", key: "enter", name: "wrapped-message-submitted" },
          waitFile(paths.providerTracePath, "EDITOR_WRAP_", paths.timeoutMs, "stream-start"),
          waitFile(paths.tuiLogPath, ACCEPTANCE_REPLY_TAIL, paths.timeoutMs, "reply-visible"),
          { type: "send-key", key: "escape", name: "dismiss-sent" },
          waitForNativeExit(),
          ...exitPi(),
        ],
      };
    }
    case "eof":
      return {
        name,
        initialSize,
        actions: [
          waitForVideo,
          waitFile(paths.nativeTracePath, '"event":"end"', paths.eofTimeoutMs, "natural-eof"),
          waitForNativeExit(),
          ...exitPi(),
        ],
      };
    case "ctrl-c":
      return {
        name,
        initialSize,
        actions: [
          waitForVideo,
          { type: "send", data: ACCEPTANCE_CTRL_C_MESSAGE, name: "preserved-message-typed" },
          { type: "send-key", key: "ctrl-c", name: "ctrl-c-dismissed-video" },
          waitForNativeExit(),
          { type: "send-key", key: "enter", name: "preserved-message-submitted" },
          waitFile(paths.providerTracePath, ACCEPTANCE_CTRL_C_MESSAGE, paths.timeoutMs, "preserved-message-seen"),
          waitFile(paths.tuiLogPath, ACCEPTANCE_REPLY_TAIL, paths.timeoutMs, "reply-visible"),
          ...exitPi(),
        ],
      };
    case "ctrl-d":
      return {
        name,
        initialSize,
        actions: [
          waitForVideo,
          { type: "send-key", key: "ctrl-d", name: "ctrl-d-shutdown" },
          { type: "wait-exit", timeoutMs: paths.timeoutMs, name: "pi-exited" },
        ],
      };
    case "ghostty":
      return {
        name,
        initialSize,
        termProgram: "ghostty",
        actions: [
          waitForVideo,
          { type: "send", data: ACCEPTANCE_MESSAGE, name: "message-typed" },
          { type: "send-key", key: "enter", name: "message-submitted" },
          waitFile(paths.providerTracePath, ACCEPTANCE_MESSAGE, paths.timeoutMs, "stream-start"),
          waitFile(paths.tuiLogPath, ACCEPTANCE_REPLY_TAIL, paths.timeoutMs, "reply-visible"),
          { type: "sleep", milliseconds: 500, name: "playback-trace-complete" },
          { type: "send-key", key: "escape", name: "dismiss-sent" },
          waitForNativeExit(),
          { type: "send", data: GHOSTTY_RESTORED_MARKER, name: "post-close-input" },
          { type: "sleep", milliseconds: 250, name: "writer-restored" },
          { type: "send-key", key: "ctrl-c", name: "clear-editor" },
          ...exitPi(),
        ],
      };
  }
}

function waitFile(
  path: string,
  contains: string,
  timeoutMs: number,
  name: string,
): DriverAction {
  return { type: "wait-file", path, contains, timeoutMs, name };
}

function isScenarioName(value: string): value is ScenarioName {
  return (SCENARIO_NAMES as readonly string[]).includes(value);
}
