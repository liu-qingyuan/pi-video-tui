import { describe, expect, it } from "vitest";
import {
  analyzeAnsiPhase,
  analyzeLayout,
  replayTerminalTrace,
} from "../scripts/acceptance/analyzer.ts";
import {
  createScenarioReport,
  type ScenarioReportInput,
} from "../scripts/acceptance/report.ts";

describe("acceptance trace analyzer", () => {
  it("classifies full redraw and Ghostty writer sequences", () => {
    const phase = [
      "before",
      "\x1b[?2026h",
      "\x1b[2J\x1b[H\x1b[3J",
      "\x1b[2K\x1b[38;2;1;2;3m▀",
      "\x1b[?2026l",
    ].join("");

    expect(analyzeAnsiPhase(phase)).toEqual({
      fullScreenClears: 1,
      synchronizedOutputMarkers: 2,
      videoLineErases: 1,
    });
  });

  it("reconstructs conversation, video, editor, and footer order", async () => {
    const output = [
      "\x1b[2J\x1b[H",
      "ACCEPTANCE_REPLY_TAIL\r\n",
      "\x1b[38;2;1;2;3m▀▀▀▀\x1b[0m\r\n",
      "\x1b[38;2;4;5;6m▀▀▀▀\x1b[0m\r\n",
      "> \x1b[7m \x1b[27m\r\n",
      "acceptance-model",
      "\x1b[1A\r\x1b[3C",
    ].join("");
    const snapshots = await replayTerminalTrace(
      { columns: 40, rows: 8 },
      [
        { type: "output", data: output },
        { type: "checkpoint", name: "reply-visible" },
      ],
    );

    const layout = analyzeLayout(snapshots.get("reply-visible")!, {
      conversationMarker: "ACCEPTANCE_REPLY_TAIL",
      footerMarker: "acceptance-model",
      expectedVideoColumns: 4,
      expectedVideoRows: 2,
    });

    expect(layout).toMatchObject({
      conversationVisible: true,
      videoVisible: true,
      editorVisible: true,
      footerVisible: true,
      ordered: true,
      completeVideoRows: 2,
      expectedVideoRows: 2,
    });
  });

  it("rejects partial or non-contiguous video rows", async () => {
    const output = [
      "\x1b[2J\x1b[H",
      "ACCEPTANCE_REPLY_TAIL\r\n",
      "\x1b[38;2;1;2;3m▀▀▀▀\x1b[0m\r\n",
      "not-video\r\n",
      "\x1b[38;2;4;5;6m▀▀\x1b[0m\r\n",
      "> \r\n",
      "acceptance-model",
      "\x1b[1A\r",
    ].join("");
    const snapshots = await replayTerminalTrace(
      { columns: 40, rows: 8 },
      [
        { type: "output", data: output },
        { type: "checkpoint", name: "partial-video" },
      ],
    );

    const layout = analyzeLayout(snapshots.get("partial-video")!, {
      conversationMarker: "ACCEPTANCE_REPLY_TAIL",
      footerMarker: "acceptance-model",
      expectedVideoColumns: 4,
      expectedVideoRows: 2,
    });

    expect(layout).toMatchObject({
      observedVideoRows: 2,
      completeVideoRows: 1,
      partialVideoRows: 1,
      videoRowsContiguous: false,
    });
  });

  it("turns complete baseline evidence into a strict machine verdict", async () => {
    const visible = [
      "\x1b[2J\x1b[H",
      "ACCEPTANCE_REPLY_TAIL\r\n",
      "\x1b[38;2;1;2;3m▀▀▀▀\x1b[48;2;7;8;9m\x1b[0m\r\n",
      "\x1b[38;2;4;5;6m▀▀▀▀\x1b[0m\r\n",
      "> \x1b[7m \x1b[27m\r\n",
      "acceptance-model",
      "\x1b[1A\r\x1b[3C",
    ].join("");
    const progressed = visible.replace("38;2;1;2;3", "38;2;9;8;7");
    const removed = "\x1b[2J\x1b[H> \r\nacceptance-model";
    const rawOutput = Buffer.from(visible + progressed + removed);
    const tuiLogPath = "/trace/tui.log";
    const nativeTracePath = "/trace/native.jsonl";
    const nativeEvents = [
      { event: "start", proxyPid: 102, sidecarPid: 103, arguments: ["--width", "40", "--height", "4"] },
      { event: "ready", width: 4, height: 4 },
      { event: "frame", width: 4, height: 4, sequence: 1 },
      { event: "frame", width: 4, height: 4, sequence: 2 },
      { event: "frame", width: 4, height: 4, sequence: 3 },
      { event: "end", text: "stopped" },
      { event: "exit", code: 0 },
    ];
    const nativeOutput = encodeJsonLines(nativeEvents);
    const beforeStream = encodeJsonLines(nativeEvents.slice(0, 3)).length;
    const afterStream = encodeJsonLines(nativeEvents.slice(0, 5)).length;
    const fileSizes = (tuiSize: number, nativeSize: number) => ({
      [tuiLogPath]: tuiSize,
      [nativeTracePath]: nativeSize,
    });
    const driverEvents = [
      { event: "start", columns: 40, rows: 8, pid: 101 },
      { event: "output", offset: 0, length: Buffer.byteLength(visible) },
      { event: "action-end", name: "video-playing", fileSizes: fileSizes(0, beforeStream) },
      { event: "action-end", name: "stream-start", fileSizes: fileSizes(0, beforeStream) },
      { event: "output", offset: Buffer.byteLength(visible), length: Buffer.byteLength(progressed) },
      { event: "action-end", name: "reply-visible", fileSizes: fileSizes(5, afterStream) },
      { event: "action-end", name: "stream-frame-progress", fileSizes: fileSizes(5, afterStream) },
      {
        event: "output",
        offset: Buffer.byteLength(visible + progressed),
        length: Buffer.byteLength(removed),
      },
      { event: "action-end", name: "widget-removed", fileSizes: fileSizes(5, nativeOutput.length) },
      { event: "exit", code: 0, signal: null, forcedCleanup: false, remainingProcessGroups: 0, failed: false },
    ];
    const providerEvents = [
      { event: "request", latestUserText: "q ACCEPTANCE_MESSAGE" },
      { event: "response-finished" },
      { event: "closed" },
    ];
    const input: ScenarioReportInput = {
      scenario: "baseline",
      initialSize: { columns: 40, rows: 8 },
      rawOutput,
      tuiOutput: Buffer.from("trace"),
      tuiLogPath,
      nativeOutput,
      nativeTracePath,
      driverEvents,
      nativeEvents,
      providerEvents,
      widgetEvents: [
        { event: "widget-mounted", key: "pi-video-tui" },
        { event: "widget-removed", key: "pi-video-tui" },
      ],
      remainingOwnedProcesses: 0,
    };

    const report = await createScenarioReport(input);

    expect(report.status).toBe("passed");
    expect(report.layout).toMatchObject({
      ordered: true,
      completeVideoRows: 2,
      observedVideoRows: 2,
      partialVideoRows: 0,
      videoRowsContiguous: true,
    });
    expect(report.video).toMatchObject({
      frameCount: 3,
      framesDuringStreaming: 2,
      progressed: true,
    });
    expect(report.native).toMatchObject({
      startCount: 1,
      resizeCount: 0,
      exitCodes: [0],
    });
    expect(report.cleanup.remainingProcesses).toBe(0);
    expect(report.assertions.every((assertion) => assertion.passed)).toBe(true);

    const frozenScreen = await createScenarioReport({
      ...input,
      rawOutput: Buffer.from(visible + visible + removed),
    });
    expect(frozenScreen.status).toBe("failed");
    expect(frozenScreen.assertions).toContainEqual(expect.objectContaining({
      name: "screen frames progress during streaming",
      passed: false,
    }));

    const leakedWidget = await createScenarioReport({
      ...input,
      widgetEvents: [{ event: "widget-mounted", key: "pi-video-tui" }],
    });
    expect(leakedWidget.status).toBe("failed");
    expect(leakedWidget.video.widgetRemovalCount).toBe(0);

    const nonzeroExitEvents = nativeEvents.map((event) => (
      event.event === "exit" ? { ...event, code: 17 } : event
    ));
    const nonzeroExit = await createScenarioReport({
      ...input,
      nativeEvents: nonzeroExitEvents,
      nativeOutput: encodeJsonLines(nonzeroExitEvents),
    });
    expect(nonzeroExit.status).toBe("failed");
    expect(nonzeroExit.assertions).toContainEqual(expect.objectContaining({
      name: "native sidecar exits with code 0",
      passed: false,
    }));

    const missingPhase = await createScenarioReport({
      ...input,
      driverEvents: driverEvents.filter((event) => event.name !== "stream-start"),
    });
    expect(missingPhase.status).toBe("failed");
    expect(missingPhase.ansi.streamingFullScreenClears).toBeNull();
    expect(missingPhase.evidence.streamingPhase).toBe(false);

    const malformedTrace = await createScenarioReport({
      ...input,
      providerEvents: [...providerEvents, { event: "trace-parse-error" }],
    });
    expect(malformedTrace.status).toBe("failed");
    expect(malformedTrace.evidence.traceParseErrors).toBe(1);

    const proxyError = await createScenarioReport({
      ...input,
      nativeEvents: [...nativeEvents, { event: "proxy-error", message: "truncated PIV1" }],
    });
    expect(proxyError.status).toBe("failed");
    expect(proxyError.evidence.errorEvents).toContain("proxy-error");
  });
});

function encodeJsonLines(events: readonly unknown[]): Buffer {
  return Buffer.from(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
}
