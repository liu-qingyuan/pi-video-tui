import {
  analyzeAnsiPhase,
  analyzeLayout,
  replayTerminalTrace,
  type LayoutAnalysis,
  type ScreenSnapshot,
  type TerminalSize,
  type TerminalTraceEvent,
} from "./analyzer.ts";
import {
  ACCEPTANCE_CTRL_C_MESSAGE,
  ACCEPTANCE_EDITOR_WRAP_MESSAGE,
  ACCEPTANCE_MESSAGE,
  ACCEPTANCE_MODEL_ID,
  ACCEPTANCE_REPLY_TAIL,
  type ScenarioName,
} from "./scenarios.ts";

const TRACE_ERROR_EVENTS = new Set([
  "error",
  "native-error",
  "proxy-error",
  "response-aborted",
  "stderr-closed",
  "stdin-closed",
  "unknown-message",
]);

export interface TraceEvent {
  event?: unknown;
  [key: string]: unknown;
}

export interface ScenarioReportInput {
  scenario: ScenarioName;
  initialSize: TerminalSize;
  rawOutput: Uint8Array;
  tuiOutput: Uint8Array;
  tuiLogPath: string;
  nativeOutput: Uint8Array;
  nativeTracePath: string;
  driverEvents: TraceEvent[];
  nativeEvents: TraceEvent[];
  providerEvents: TraceEvent[];
  widgetEvents: TraceEvent[];
  remainingOwnedProcesses: number;
}

export interface AcceptanceAssertion {
  name: string;
  passed: boolean;
  expected: unknown;
  actual: unknown;
}

export interface ScenarioReport {
  schemaVersion: 1;
  status: "passed" | "failed";
  scenario: ScenarioName;
  terminal: {
    initial: TerminalSize;
    final: TerminalSize;
    resizeEvents: Array<TerminalSize>;
  };
  ansi: {
    fullScreenClears: number;
    streamingFullScreenClears: number | null;
    resizeFullScreenClears: number | null;
    stableAfterResizeFullScreenClears: number | null;
    synchronizedOutputMarkersDuringPlayback: number | null;
    videoLineErasesDuringPlayback: number | null;
    synchronizedOutputMarkersAfterClose: number | null;
  };
  layout: LayoutAnalysis;
  video: {
    frameCount: number;
    distinctFrameSequences: number;
    distinctFrameDimensions: number;
    distinctScreenFrames: number;
    screenFramesDuringStreaming: number | null;
    screenFramesAfterResize: number | null;
    framesDuringStreaming: number | null;
    framesAfterResize: number | null;
    progressed: boolean;
    ready: { width: number; height: number } | null;
    widgetMountCount: number;
    widgetRemovalCount: number;
    widgetRemoved: boolean;
    widgetRemovedFromScreen: boolean;
  };
  native: {
    startCount: number;
    resizeCount: number;
    resizeCommands: string[];
    initialBox: { columns: number; pixelHeight: number } | null;
    endReasons: string[];
    exitCount: number;
    exitCodes: Array<number | null>;
  };
  input: {
    providerRequests: string[];
    qMessageSeen: boolean;
    expectedMessageSeen: boolean;
    replyTailVisible: boolean;
  };
  exit: {
    code: number | null;
    signal: number | null;
    forcedCleanup: boolean;
    driverFailed: boolean;
    providerClosed: boolean;
  };
  cleanup: {
    remainingProcesses: number;
  };
  evidence: {
    traceParseErrors: number;
    errorEvents: string[];
    streamingPhase: boolean;
    resizePhase: boolean;
    stableAfterResizePhase: boolean;
    ghosttyPlaybackPhase: boolean;
    ghosttyPostClosePhase: boolean;
  };
  assertions: AcceptanceAssertion[];
}

export async function createScenarioReport(
  input: ScenarioReportInput,
): Promise<ScenarioReport> {
  const terminalEvents = terminalTraceEvents(input.driverEvents, input.rawOutput);
  const snapshots = await replayTerminalTrace(input.initialSize, terminalEvents);
  const nativeFrames = input.nativeEvents.filter(hasEvent("frame"));
  const readyEvent = input.nativeEvents.find(hasEvent("ready"));
  const ready = readyEvent
    ? { width: numberField(readyEvent, "width"), height: numberField(readyEvent, "height") }
    : null;
  const lastFrame = nativeFrames.at(-1);
  const expectedVideoColumns = lastFrame
    ? numberField(lastFrame, "width")
    : ready?.width ?? 0;
  const expectedVideoRows = Math.ceil((lastFrame
    ? numberField(lastFrame, "height")
    : ready?.height ?? 0) / 2);
  const layoutSnapshot = firstSnapshot(snapshots, [
    "reply-visible",
    "resized-frame-progress",
    "initial-frame-progress",
    "video-playing",
  ]);
  const layout = layoutSnapshot
    ? analyzeLayout(layoutSnapshot, {
        conversationMarker: ACCEPTANCE_REPLY_TAIL,
        footerMarker: ACCEPTANCE_MODEL_ID,
        expectedVideoColumns,
        expectedVideoRows,
      })
    : emptyLayout(expectedVideoRows);
  const screenSignatures = new Set<string>();
  for (const snapshot of snapshots.values()) {
    const analysis = analyzeLayout(snapshot, {
      conversationMarker: ACCEPTANCE_REPLY_TAIL,
      footerMarker: ACCEPTANCE_MODEL_ID,
      expectedVideoColumns,
      expectedVideoRows,
    });
    if (analysis.videoSignature) screenSignatures.add(analysis.videoSignature);
  }
  const streamingScreenFrames = distinctScreenFrameCount(
    snapshots,
    input.scenario === "baseline"
      ? ["stream-start", "reply-visible", "stream-frame-progress"]
      : ["stream-start", "reply-visible"],
    expectedVideoColumns,
    expectedVideoRows,
  );
  const resizedScreenFrames = distinctScreenFrameCount(
    snapshots,
    ["resize-settled", "resized-frame-progress"],
    expectedVideoColumns,
    expectedVideoRows,
  );

  const totalAnsi = analyzeAnsiPhase(input.tuiOutput);
  const streamingSlice = phaseBytes(input, "stream-start", "reply-visible");
  const resizeSlice = phaseBytes(input, "terminal-resized", "resize-settled");
  const stableResizeSlice = phaseBytes(input, "resize-settled", "resized-frame-progress");
  const playbackSlice = phaseBytes(input, "video-playing", "playback-trace-complete");
  const postCloseSlice = phaseBytes(input, "video-closed", "writer-restored");
  const streamingAnsi = streamingSlice ? analyzeAnsiPhase(streamingSlice) : null;
  const resizeAnsi = resizeSlice ? analyzeAnsiPhase(resizeSlice) : null;
  const stableResizeAnsi = stableResizeSlice ? analyzeAnsiPhase(stableResizeSlice) : null;
  const playbackAnsi = playbackSlice ? analyzeAnsiPhase(playbackSlice) : null;
  const postCloseAnsi = postCloseSlice ? analyzeAnsiPhase(postCloseSlice) : null;
  const streamingNativeEvents = phaseTraceEvents(
    input,
    "stream-start",
    input.scenario === "baseline" ? "stream-frame-progress" : "reply-visible",
  );
  const resizedNativeEvents = phaseTraceEvents(
    input,
    "resize-settled",
    "resized-frame-progress",
  );
  const framesDuringStreaming = distinctFrameCount(streamingNativeEvents);
  const framesAfterResize = distinctFrameCount(resizedNativeEvents);
  const allTraceEvents = [
    ...input.driverEvents,
    ...input.nativeEvents,
    ...input.providerEvents,
    ...input.widgetEvents,
  ];
  const traceParseErrors = allTraceEvents.filter(hasEvent("trace-parse-error")).length;
  const errorEvents = allTraceEvents
    .map((event) => typeof event.event === "string" ? event.event : "")
    .filter((event) => TRACE_ERROR_EVENTS.has(event));

  const startEvents = input.nativeEvents.filter(hasEvent("start"));
  const controlLines = input.nativeEvents
    .filter(hasEvent("control"))
    .map((event) => stringField(event, "line"));
  const resizeCommands = controlLines.filter((line) => line.startsWith("resize "));
  const endReasons = input.nativeEvents
    .filter(hasEvent("end"))
    .map((event) => stringField(event, "text"));
  const nativeExitEvents = input.nativeEvents.filter(hasEvent("exit"));
  const nativeExitCodes = nativeExitEvents.map((event) => nullableNumberField(event, "code"));
  const initialBox = startEvents[0] ? nativeInitialBox(startEvents[0]) : null;
  const frameSequences = new Set(nativeFrames.map((event) => numberField(event, "sequence")));
  const frameDimensions = new Set(nativeFrames.map((event) => (
    `${numberField(event, "width")}x${numberField(event, "height")}`
  )));
  const providerRequests = input.providerEvents
    .filter(hasEvent("request"))
    .map((event) => stringField(event, "latestUserText"));
  const driverExit = findLastEvent(input.driverEvents, hasEvent("exit"));
  const remainingProcessGroups = driverExit
    ? numberField(driverExit, "remainingProcessGroups")
    : 1;
  const finalSize = finalTerminalSize(input.initialSize, input.driverEvents);
  const resizeEvents = input.driverEvents
    .filter(hasEvent("resize"))
    .map((event) => ({
      columns: numberField(event, "columns"),
      rows: numberField(event, "rows"),
    }));
  const removedSnapshot = firstSnapshot(snapshots, [
    "widget-removed",
    "video-closed",
    "natural-eof",
    "pi-exited",
    "ctrl-d-shutdown",
  ]);
  const widgetMountCount = input.widgetEvents.filter(hasEvent("widget-mounted")).length;
  const widgetRemovalCount = input.widgetEvents.filter(hasEvent("widget-removed")).length;
  const widgetRemoved = widgetMountCount === 1 && widgetRemovalCount === 1;
  const widgetRemovedFromScreen = removedSnapshot !== undefined
    && removedSnapshot.lines.every((line) => !line.includes("▀"));

  const report: ScenarioReport = {
    schemaVersion: 1,
    status: "failed",
    scenario: input.scenario,
    terminal: { initial: input.initialSize, final: finalSize, resizeEvents },
    ansi: {
      fullScreenClears: totalAnsi.fullScreenClears,
      streamingFullScreenClears: streamingAnsi?.fullScreenClears ?? null,
      resizeFullScreenClears: resizeAnsi?.fullScreenClears ?? null,
      stableAfterResizeFullScreenClears: stableResizeAnsi?.fullScreenClears ?? null,
      synchronizedOutputMarkersDuringPlayback: playbackAnsi?.synchronizedOutputMarkers ?? null,
      videoLineErasesDuringPlayback: playbackAnsi?.videoLineErases ?? null,
      synchronizedOutputMarkersAfterClose: postCloseAnsi?.synchronizedOutputMarkers ?? null,
    },
    layout,
    video: {
      frameCount: nativeFrames.length,
      distinctFrameSequences: frameSequences.size,
      distinctFrameDimensions: frameDimensions.size,
      distinctScreenFrames: screenSignatures.size,
      screenFramesDuringStreaming: streamingScreenFrames,
      screenFramesAfterResize: resizedScreenFrames,
      framesDuringStreaming,
      framesAfterResize,
      progressed: frameSequences.size > 1,
      ready,
      widgetMountCount,
      widgetRemovalCount,
      widgetRemoved,
      widgetRemovedFromScreen,
    },
    native: {
      startCount: startEvents.length,
      resizeCount: resizeCommands.length,
      resizeCommands,
      initialBox,
      endReasons,
      exitCount: nativeExitEvents.length,
      exitCodes: nativeExitCodes,
    },
    input: {
      providerRequests,
      qMessageSeen: providerRequests.some((message) => message.includes("q")),
      expectedMessageSeen: providerReceivedExpectedMessage(
        input.scenario,
        providerRequests,
      ),
      replyTailVisible: layout.conversationVisible,
    },
    exit: {
      code: driverExit ? nullableNumberField(driverExit, "code") : null,
      signal: driverExit ? nullableNumberField(driverExit, "signal") : null,
      forcedCleanup: driverExit ? booleanField(driverExit, "forcedCleanup", true) : true,
      driverFailed: driverExit ? booleanField(driverExit, "failed", true) : true,
      providerClosed: input.providerEvents.some(hasEvent("closed")),
    },
    cleanup: {
      remainingProcesses: Math.max(input.remainingOwnedProcesses, remainingProcessGroups),
    },
    evidence: {
      traceParseErrors,
      errorEvents,
      streamingPhase: streamingSlice !== null && streamingNativeEvents !== null,
      resizePhase: resizeSlice !== null,
      stableAfterResizePhase: stableResizeSlice !== null && resizedNativeEvents !== null,
      ghosttyPlaybackPhase: playbackSlice !== null,
      ghosttyPostClosePhase: postCloseSlice !== null,
    },
    assertions: [],
  };

  addCommonAssertions(report);
  addScenarioAssertions(report);
  report.status = report.assertions.every((assertion) => assertion.passed)
    ? "passed"
    : "failed";
  return report;
}

function addCommonAssertions(report: ScenarioReport): void {
  addAssertion(
    report,
    "real native sidecar starts exactly once",
    report.native.startCount === 1,
    report.native.startCount,
    1,
  );
  addAssertion(
    report,
    "native sidecar emits a video frame",
    report.video.frameCount > 0,
    report.video.frameCount,
    "> 0",
  );
  addAssertion(
    report,
    "native sidecar exits exactly once",
    report.native.exitCount === 1,
    report.native.exitCount,
    1,
  );
  addAssertion(
    report,
    "native sidecar exits with code 0",
    report.native.exitCodes.length === 1 && report.native.exitCodes[0] === 0,
    report.native.exitCodes,
    [0],
  );
  addAssertion(
    report,
    "native sidecar reports one terminal reason",
    report.native.endReasons.length === 1,
    report.native.endReasons,
    "one END reason",
  );
  addAssertion(
    report,
    "all JSONL traces parse",
    report.evidence.traceParseErrors === 0,
    report.evidence.traceParseErrors,
    0,
  );
  addAssertion(
    report,
    "runtime traces contain no error event",
    report.evidence.errorEvents.length === 0,
    report.evidence.errorEvents,
    [],
  );
  addAssertion(
    report,
    "Pi UI mounts and removes the video Widget exactly once",
    report.video.widgetRemoved,
    {
      mounts: report.video.widgetMountCount,
      removals: report.video.widgetRemovalCount,
    },
    { mounts: 1, removals: 1 },
  );
  if (report.scenario !== "ctrl-d") {
    addAssertion(
      report,
      "finished playback removes the Widget from the screen",
      report.video.widgetRemovedFromScreen,
      report.video.widgetRemovedFromScreen,
      true,
    );
  }
  addAssertion(
    report,
    "Pi exits with code 0",
    report.exit.code === 0 && report.exit.signal === null,
    { code: report.exit.code, signal: report.exit.signal },
    { code: 0, signal: null },
  );
  addAssertion(
    report,
    "PTY driver does not require forced cleanup",
    !report.exit.forcedCleanup && !report.exit.driverFailed,
    {
      forcedCleanup: report.exit.forcedCleanup,
      driverFailed: report.exit.driverFailed,
    },
    { forcedCleanup: false, driverFailed: false },
  );
  addAssertion(
    report,
    "deterministic provider closes",
    report.exit.providerClosed,
    report.exit.providerClosed,
    true,
  );
  addAssertion(
    report,
    "owned process cleanup leaves no process",
    report.cleanup.remainingProcesses === 0,
    report.cleanup.remainingProcesses,
    0,
  );
}

function addScenarioAssertions(report: ScenarioReport): void {
  switch (report.scenario) {
    case "baseline": {
      const completeVideo = report.layout.expectedVideoRows > 0
        && report.layout.observedVideoRows === report.layout.expectedVideoRows
        && report.layout.completeVideoRows === report.layout.expectedVideoRows
        && report.layout.partialVideoRows === 0
        && report.layout.videoRowsContiguous;
      addAssertion(
        report,
        "baseline streaming phase evidence exists",
        report.evidence.streamingPhase,
        report.evidence.streamingPhase,
        true,
      );
      addAssertion(
        report,
        "submitted q message reaches provider",
        report.input.expectedMessageSeen && report.input.qMessageSeen,
        report.input.providerRequests,
        ACCEPTANCE_MESSAGE,
      );
      addAssertion(
        report,
        "streamed reply tail is visible",
        report.input.replyTailVisible,
        report.input.replyTailVisible,
        true,
      );
      addAssertion(
        report,
        "conversation video editor footer are visible in order",
        report.layout.ordered && report.layout.editorVisible && report.layout.footerVisible,
        report.layout,
        "conversation < video < editor < footer",
      );
      addAssertion(
        report,
        "video rows form one complete contiguous block",
        completeVideo,
        {
          observed: report.layout.observedVideoRows,
          complete: report.layout.completeVideoRows,
          partial: report.layout.partialVideoRows,
          contiguous: report.layout.videoRowsContiguous,
        },
        {
          observed: report.layout.expectedVideoRows,
          complete: report.layout.expectedVideoRows,
          partial: 0,
          contiguous: true,
        },
      );
      addAssertion(
        report,
        "native frames progress during streaming",
        report.video.framesDuringStreaming !== null
          && report.video.framesDuringStreaming > 1,
        report.video.framesDuringStreaming,
        "> 1",
      );
      addAssertion(
        report,
        "screen frames progress during streaming",
        report.video.screenFramesDuringStreaming !== null
          && report.video.screenFramesDuringStreaming > 1,
        report.video.screenFramesDuringStreaming,
        "> 1",
      );
      addAssertion(
        report,
        "ordinary streaming does not clear the full screen",
        report.ansi.streamingFullScreenClears === 0,
        report.ansi.streamingFullScreenClears,
        0,
      );
      addAssertion(
        report,
        "ordinary streaming does not resize native",
        report.native.resizeCount === 0,
        report.native.resizeCount,
        0,
      );
      addAssertion(
        report,
        "Escape stops and removes the video",
        report.native.endReasons.includes("stopped")
          && report.video.widgetRemoved
          && report.video.widgetRemovedFromScreen,
        {
          endReasons: report.native.endReasons,
          widgetRemoved: report.video.widgetRemoved,
          widgetRemovedFromScreen: report.video.widgetRemovedFromScreen,
        },
        { endReason: "stopped", widgetRemoved: true, widgetRemovedFromScreen: true },
      );
      break;
    }
    case "resize":
      addAssertion(
        report,
        "resize phase evidence exists",
        report.evidence.resizePhase && report.evidence.stableAfterResizePhase,
        report.evidence,
        { resizePhase: true, stableAfterResizePhase: true },
      );
      addAssertion(
        report,
        "terminal resize sends one native resize",
        report.native.resizeCount === 1,
        report.native.resizeCommands,
        "one resize",
      );
      addAssertion(
        report,
        "terminal resize produces one expected full redraw",
        report.ansi.resizeFullScreenClears === 1,
        report.ansi.resizeFullScreenClears,
        1,
      );
      addAssertion(
        report,
        "rendering stabilizes after terminal resize",
        report.ansi.stableAfterResizeFullScreenClears === 0,
        report.ansi.stableAfterResizeFullScreenClears,
        0,
      );
      addAssertion(
        report,
        "native video progresses after resized geometry settles",
        report.video.framesAfterResize !== null
          && report.video.framesAfterResize > 1
          && report.video.distinctFrameDimensions >= 2,
        {
          phaseSequences: report.video.framesAfterResize,
          dimensions: report.video.distinctFrameDimensions,
        },
        { phaseSequences: "> 1", dimensions: ">= 2" },
      );
      addAssertion(
        report,
        "screen video progresses after resized geometry settles",
        report.video.screenFramesAfterResize !== null
          && report.video.screenFramesAfterResize > 1,
        report.video.screenFramesAfterResize,
        "> 1",
      );
      break;
    case "editor-wrap": {
      const noConsecutiveDuplicates = report.native.resizeCommands.every(
        (line, index, lines) => index === 0 || line !== lines[index - 1],
      );
      const initialResize = report.native.initialBox
        ? `resize ${report.native.initialBox.columns} ${report.native.initialBox.pixelHeight}`
        : "";
      addAssertion(
        report,
        "editor streaming phase evidence exists",
        report.evidence.streamingPhase,
        report.evidence.streamingPhase,
        true,
      );
      addAssertion(
        report,
        "editor wrapping changes the native render box",
        report.native.resizeCount >= 2,
        report.native.resizeCommands,
        ">= 2 resize commands",
      );
      addAssertion(
        report,
        "editor changes do not send duplicate native resize",
        noConsecutiveDuplicates,
        report.native.resizeCommands,
        "no consecutive duplicates",
      );
      addAssertion(
        report,
        "submitted editor restores the initial render box",
        report.native.resizeCommands.at(-1) === initialResize,
        report.native.resizeCommands.at(-1),
        initialResize,
      );
      addAssertion(
        report,
        "wrapped q message reaches provider",
        report.input.expectedMessageSeen && report.input.qMessageSeen,
        report.input.providerRequests,
        "q EDITOR_WRAP_...",
      );
      addAssertion(
        report,
        "editor stream remains incremental",
        report.ansi.streamingFullScreenClears === 0,
        report.ansi.streamingFullScreenClears,
        0,
      );
      addAssertion(
        report,
        "native video progresses during editor stream",
        report.video.framesDuringStreaming !== null
          && report.video.framesDuringStreaming > 1,
        report.video.framesDuringStreaming,
        "> 1",
      );
      addAssertion(
        report,
        "screen video progresses during editor stream",
        report.video.screenFramesDuringStreaming !== null
          && report.video.screenFramesDuringStreaming > 1,
        report.video.screenFramesDuringStreaming,
        "> 1",
      );
      break;
    }
    case "eof":
      addAssertion(
        report,
        "media reaches natural EOF",
        report.native.endReasons.includes("eof"),
        report.native.endReasons,
        "contains eof",
      );
      break;
    case "ctrl-c":
      addAssertion(
        report,
        "Ctrl+C preserves and submits editor text",
        report.input.expectedMessageSeen && report.input.qMessageSeen,
        report.input.providerRequests,
        ACCEPTANCE_CTRL_C_MESSAGE,
      );
      addAssertion(
        report,
        "Ctrl+C stops video",
        report.native.endReasons.includes("stopped"),
        report.native.endReasons,
        "contains stopped",
      );
      break;
    case "ctrl-d":
      addAssertion(
        report,
        "Ctrl+D shuts down active playback",
        report.native.endReasons.includes("stopped"),
        report.native.endReasons,
        "contains stopped",
      );
      break;
    case "ghostty":
      addAssertion(
        report,
        "Ghostty phase evidence exists",
        report.evidence.ghosttyPlaybackPhase && report.evidence.ghosttyPostClosePhase,
        report.evidence,
        { ghosttyPlaybackPhase: true, ghosttyPostClosePhase: true },
      );
      addAssertion(
        report,
        "Ghostty q message reaches provider",
        report.input.expectedMessageSeen && report.input.qMessageSeen,
        report.input.providerRequests,
        ACCEPTANCE_MESSAGE,
      );
      addAssertion(
        report,
        "Ghostty playback suppresses DEC 2026 markers",
        report.ansi.synchronizedOutputMarkersDuringPlayback === 0,
        report.ansi.synchronizedOutputMarkersDuringPlayback,
        0,
      );
      addAssertion(
        report,
        "Ghostty playback suppresses video-line erase",
        report.ansi.videoLineErasesDuringPlayback === 0,
        report.ansi.videoLineErasesDuringPlayback,
        0,
      );
      addAssertion(
        report,
        "Ghostty writer is restored after close",
        report.ansi.synchronizedOutputMarkersAfterClose !== null
          && report.ansi.synchronizedOutputMarkersAfterClose > 0,
        report.ansi.synchronizedOutputMarkersAfterClose,
        "> 0",
      );
      break;
  }
}

function terminalTraceEvents(
  driverEvents: readonly TraceEvent[],
  rawOutput: Uint8Array,
): TerminalTraceEvent[] {
  const events: TerminalTraceEvent[] = [];
  for (const event of driverEvents) {
    if (event.event === "output") {
      const offset = numberField(event, "offset");
      const length = numberField(event, "length");
      events.push({ type: "output", data: rawOutput.slice(offset, offset + length) });
    } else if (event.event === "resize") {
      events.push({
        type: "resize",
        columns: numberField(event, "columns"),
        rows: numberField(event, "rows"),
      });
    } else if (event.event === "action-end" && typeof event.name === "string") {
      events.push({ type: "checkpoint", name: event.name });
    }
  }
  return events;
}

function phaseBytes(
  input: ScenarioReportInput,
  startCheckpoint: string,
  endCheckpoint: string,
): Uint8Array | null {
  const start = checkpointFileSize(input.driverEvents, startCheckpoint, input.tuiLogPath);
  const end = checkpointFileSize(input.driverEvents, endCheckpoint, input.tuiLogPath);
  if (start === null || end === null || end <= start) return null;
  return input.tuiOutput.slice(start, end);
}

function phaseTraceEvents(
  input: ScenarioReportInput,
  startCheckpoint: string,
  endCheckpoint: string,
): TraceEvent[] | null {
  const start = checkpointFileSize(
    input.driverEvents,
    startCheckpoint,
    input.nativeTracePath,
  );
  const end = checkpointFileSize(
    input.driverEvents,
    endCheckpoint,
    input.nativeTracePath,
  );
  if (start === null || end === null || end <= start) return null;
  const text = Buffer.from(input.nativeOutput.slice(start, end)).toString("utf8");
  const events: TraceEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        events.push(value as TraceEvent);
      }
    } catch {
      events.push({ event: "trace-parse-error" });
    }
  }
  return events;
}

function distinctFrameCount(events: readonly TraceEvent[] | null): number | null {
  if (events === null) return null;
  return new Set(
    events.filter(hasEvent("frame")).map((event) => numberField(event, "sequence")),
  ).size;
}

function checkpointFileSize(
  driverEvents: readonly TraceEvent[],
  checkpoint: string,
  path: string,
): number | null {
  const event = findLastEvent(driverEvents, (candidate) => (
    candidate.event === "action-end" && candidate.name === checkpoint
  ));
  if (!event || typeof event.fileSizes !== "object" || event.fileSizes === null) return null;
  const size = (event.fileSizes as Record<string, unknown>)[path];
  return typeof size === "number" && Number.isFinite(size) ? size : null;
}

function nativeInitialBox(event: TraceEvent): { columns: number; pixelHeight: number } | null {
  if (!Array.isArray(event.arguments)) return null;
  const args = event.arguments.filter((value): value is string => typeof value === "string");
  const width = optionNumber(args, "--width");
  const height = optionNumber(args, "--height");
  return width === null || height === null ? null : { columns: width, pixelHeight: height };
}

function optionNumber(args: readonly string[], name: string): number | null {
  const index = args.indexOf(name);
  if (index === -1 || index + 1 >= args.length) return null;
  const value = Number(args[index + 1]);
  return Number.isFinite(value) ? value : null;
}

export function providerReceivedExpectedMessage(
  scenario: ScenarioName,
  providerRequests: readonly string[],
): boolean {
  const expected = expectedProviderMessage(scenario);
  return expected === null
    ? providerRequests.length === 0
    : providerRequests.includes(expected);
}

function expectedProviderMessage(scenario: ScenarioName): string | null {
  if (scenario === "baseline" || scenario === "ghostty") return ACCEPTANCE_MESSAGE;
  if (scenario === "ctrl-c") return ACCEPTANCE_CTRL_C_MESSAGE;
  if (scenario === "editor-wrap") return ACCEPTANCE_EDITOR_WRAP_MESSAGE;
  return null;
}

function finalTerminalSize(initial: TerminalSize, events: readonly TraceEvent[]): TerminalSize {
  const resize = findLastEvent(events, hasEvent("resize"));
  return resize
    ? { columns: numberField(resize, "columns"), rows: numberField(resize, "rows") }
    : initial;
}

function distinctScreenFrameCount(
  snapshots: ReadonlyMap<string, ScreenSnapshot>,
  names: readonly string[],
  expectedVideoColumns: number,
  expectedVideoRows: number,
): number | null {
  const signatures = new Set<string>();
  for (const name of names) {
    const snapshot = snapshots.get(name);
    if (!snapshot) return null;
    const analysis = analyzeLayout(snapshot, {
      conversationMarker: ACCEPTANCE_REPLY_TAIL,
      footerMarker: ACCEPTANCE_MODEL_ID,
      expectedVideoColumns,
      expectedVideoRows,
    });
    if (!analysis.videoSignature) return null;
    signatures.add(analysis.videoSignature);
  }
  return signatures.size;
}

function firstSnapshot(
  snapshots: ReadonlyMap<string, ScreenSnapshot>,
  names: readonly string[],
): ScreenSnapshot | undefined {
  for (const name of names) {
    const snapshot = snapshots.get(name);
    if (snapshot) return snapshot;
  }
  return undefined;
}

function emptyLayout(expectedVideoRows: number): LayoutAnalysis {
  return {
    conversationVisible: false,
    videoVisible: false,
    editorVisible: false,
    footerVisible: false,
    ordered: false,
    completeVideoRows: 0,
    observedVideoRows: 0,
    partialVideoRows: 0,
    videoRowsContiguous: false,
    expectedVideoRows,
    conversationRow: null,
    firstVideoRow: null,
    lastVideoRow: null,
    editorRow: null,
    footerRow: null,
    videoSignature: "",
  };
}

function addAssertion(
  report: ScenarioReport,
  name: string,
  passed: boolean,
  actual: unknown,
  expected: unknown,
): void {
  report.assertions.push({ name, passed, actual, expected });
}

function findLastEvent(
  events: readonly TraceEvent[],
  predicate: (event: TraceEvent) => boolean,
): TraceEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event && predicate(event)) return event;
  }
  return undefined;
}

function hasEvent(name: string): (event: TraceEvent) => boolean {
  return (event) => event.event === name;
}

function numberField(event: TraceEvent, key: string): number {
  const value = event[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nullableNumberField(event: TraceEvent, key: string): number | null {
  const value = event[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringField(event: TraceEvent, key: string): string {
  const value = event[key];
  return typeof value === "string" ? value : "";
}

function booleanField(event: TraceEvent, key: string, fallback: boolean): boolean {
  const value = event[key];
  return typeof value === "boolean" ? value : fallback;
}
