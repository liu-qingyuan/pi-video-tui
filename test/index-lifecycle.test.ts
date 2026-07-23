import { beforeEach, describe, expect, it, vi } from "vitest";

const configMocks = vi.hoisted(() => {
  const config = {
    enabled: true,
    videoPath: "/dev/null" as string | undefined,
    fps: 15,
    maxWidth: null,
    maxRows: null,
    maxHeightPercent: 50,
    volume: 0,
    nativeBinary: undefined,
  };
  return {
    config,
    loadVideoTuiConfig: vi.fn(),
  };
});

const nativeMocks = vi.hoisted(() => {
  class MockNativeClient {
    readonly start = vi.fn();
    readonly resize = vi.fn();
    readonly stop = vi.fn();
    readonly latestFrame = vi.fn(() => undefined);
    readonly dispose = vi.fn(async () => {});

    constructor(..._args: unknown[]) {
      nativeMocks.instances.push(this);
    }
  }

  return {
    instances: [] as MockNativeClient[],
    MockNativeClient,
  };
});

vi.mock("../src/config.ts", () => ({
  loadVideoTuiConfig: configMocks.loadVideoTuiConfig,
}));

vi.mock("../src/native-client.ts", () => ({
  NativeClient: nativeMocks.MockNativeClient,
  resolveNativeBinary: vi.fn(() => "/usr/bin/true"),
}));

import type { Component } from "@earendil-works/pi-tui";
import videoTuiExtension from "../src/index.ts";

type Handler = (...args: any[]) => Promise<void>;
type TestTui = {
  terminal: { rows: number };
  requestRender(): void;
};
type DisposableComponent = Component & { dispose?(): void };

function createHarness() {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: vi.fn((event: string, handler: Handler) => handlers.set(event, handler)),
  };
  videoTuiExtension(pi as never);

  const unsubscribe = vi.fn();
  const tui: TestTui = {
    terminal: { rows: 40 },
    requestRender: vi.fn(),
  };
  let widget: DisposableComponent | undefined;
  let editorText = "";
  const setWidget = vi.fn(
    (
      _key: string,
      content: ((tui: TestTui, theme: unknown) => DisposableComponent) | undefined,
      _options?: { placement?: string },
    ) => {
      if (content) {
        widget = content(tui, {});
      } else {
        widget?.dispose?.();
        widget = undefined;
      }
    },
  );
  let inputListener: ((data: string) => { consume?: boolean } | undefined) | undefined;
  const ctx = {
    cwd: "/tmp",
    mode: "tui",
    isProjectTrusted: () => true,
    ui: {
      setWidget,
      notify: vi.fn(),
      getEditorText: () => editorText,
      onTerminalInput: vi.fn((listener: typeof inputListener) => {
        inputListener = listener;
        return unsubscribe;
      }),
    },
  };

  return {
    handlers,
    ctx,
    setWidget,
    tui,
    unsubscribe,
    getWidget: () => widget,
    getInputListener: () => inputListener,
    setEditorText: (text: string) => {
      editorText = text;
    },
  };
}

describe("video TUI lifecycle", () => {
  beforeEach(() => {
    nativeMocks.instances.length = 0;
    configMocks.loadVideoTuiConfig.mockReset();
    configMocks.loadVideoTuiConfig.mockResolvedValue(configMocks.config);
  });

  it("does not mount until a video path is configured", async () => {
    configMocks.loadVideoTuiConfig.mockResolvedValueOnce({
      ...configMocks.config,
      videoPath: undefined,
    });
    const harness = createHarness();

    await expect(
      harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx),
    ).resolves.toBeUndefined();

    expect(harness.setWidget).not.toHaveBeenCalled();
    expect(nativeMocks.instances).toHaveLength(0);
    expect(harness.ctx.ui.notify).toHaveBeenCalledWith(
      "pi-video-tui: configure videoPath in ~/.pi/agent/pi-video-tui.json to enable playback",
      "info",
    );
  });

  it("mounts a responsive widget above the editor without blocking Pi input", async () => {
    const harness = createHarness();

    await expect(
      harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx),
    ).resolves.toBeUndefined();

    expect(harness.setWidget).toHaveBeenCalledWith(
      "pi-video-tui",
      expect.any(Function),
      { placement: "aboveEditor" },
    );

    harness.getWidget()?.render(120);
    expect(nativeMocks.instances[0]?.start).toHaveBeenCalledWith(120, 32);

    harness.setEditorText(Array(10).fill("line").join("\n"));
    harness.getWidget()?.render(120);
    expect(nativeMocks.instances[0]?.resize).toHaveBeenLastCalledWith(120, 24);

    harness.setEditorText("");
    harness.tui.terminal.rows = 50;
    harness.getWidget()?.render(160);
    expect(nativeMocks.instances[0]?.resize).toHaveBeenLastCalledWith(160, 42);

    const inputListener = harness.getInputListener();
    expect(inputListener?.("q")).toBeUndefined();
    expect(inputListener?.("\r")).toBeUndefined();
    expect(nativeMocks.instances[0]?.stop).not.toHaveBeenCalled();

    expect(inputListener?.("\x03")).toEqual({ consume: true });
    await vi.waitFor(() => expect(nativeMocks.instances[0]?.dispose).toHaveBeenCalledOnce());
    expect(nativeMocks.instances[0]?.stop).toHaveBeenCalledOnce();
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    expect(harness.setWidget).toHaveBeenLastCalledWith("pi-video-tui", undefined);
  });

  it("uses the stricter percentage and absolute row caps", async () => {
    configMocks.loadVideoTuiConfig.mockResolvedValueOnce({
      ...configMocks.config,
      maxRows: 10,
    });
    const harness = createHarness();

    await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
    harness.getWidget()?.render(120);

    expect(nativeMocks.instances[0]?.start).toHaveBeenCalledWith(120, 20);
  });

  it("does not mount after shutdown wins a configuration-load race", async () => {
    let resolveConfig!: (config: typeof configMocks.config) => void;
    configMocks.loadVideoTuiConfig.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveConfig = resolve;
      }),
    );
    const harness = createHarness();

    const startup = harness.handlers.get("session_start")?.(
      { reason: "startup" },
      harness.ctx,
    );
    await vi.waitFor(() => expect(configMocks.loadVideoTuiConfig).toHaveBeenCalledOnce());
    await harness.handlers.get("session_shutdown")?.();
    resolveConfig(configMocks.config);
    await startup;

    expect(harness.setWidget).not.toHaveBeenCalled();
    expect(nativeMocks.instances).toHaveLength(0);
  });
});
