import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { VideoTuiConfig } from "../src/config.ts";
import type { VideoFrame } from "../src/frame-buffer.ts";
import { VideoWidget } from "../src/video-widget.ts";

const config: VideoTuiConfig = {
  enabled: true,
  videoPath: "/tmp/video.mp4",
  fps: 15,
  maxWidth: 80,
  maxRows: 20,
  maxHeightPercent: 100,
  volume: 100,
  nativeBinary: undefined,
};

function blackFrame(width = 80, height = 40): VideoFrame {
  return {
    width,
    height,
    stride: width * 4,
    sequence: 1,
    pixels: Buffer.alloc(width * height * 4),
  };
}

describe("VideoWidget", () => {
  it("passes the capped render box to the source and centers its frame", () => {
    const start = vi.fn();
    const resize = vi.fn();
    const widget = new VideoWidget(
      { latestFrame: blackFrame, start, resize, stop: vi.fn() },
      config,
      vi.fn(),
      () => 30,
    );

    const first = widget.render(120);
    const second = widget.render(120);

    expect(first).toHaveLength(20);
    expect(first.every((line) => visibleWidth(line) === 120)).toBe(true);
    expect(second).toHaveLength(20);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(80, 40);
    expect(resize).not.toHaveBeenCalled();
  });

  it("uses the full available surface and follows terminal resizes by default", () => {
    const start = vi.fn();
    const resize = vi.fn();
    let availableRows = 33;
    const widget = new VideoWidget(
      { latestFrame: () => undefined, start, resize, stop: vi.fn() },
      { ...config, maxWidth: null, maxRows: null },
      vi.fn(),
      () => availableRows,
    );

    expect(widget.render(120)).toEqual([]);
    expect(start).toHaveBeenCalledWith(120, 66);

    availableRows = 43;
    widget.render(160);
    expect(resize).toHaveBeenCalledOnce();
    expect(resize).toHaveBeenCalledWith(160, 86);
  });

  it("clamps extreme terminals to the native framebuffer limit", () => {
    const start = vi.fn();
    const widget = new VideoWidget(
      { latestFrame: () => undefined, start, resize: vi.fn(), stop: vi.fn() },
      { ...config, maxWidth: null, maxRows: null },
      vi.fn(),
      () => 600,
    );

    widget.render(2000);

    expect(start).toHaveBeenCalledWith(1024, 1024);
  });

  it("renders arbitrary frame aspects without exceeding the current box", () => {
    const portrait = blackFrame(48, 86);
    let frame: VideoFrame | undefined = portrait;
    const widget = new VideoWidget(
      { latestFrame: () => frame, start: vi.fn(), resize: vi.fn(), stop: vi.fn() },
      { ...config, maxWidth: null, maxRows: null },
      vi.fn(),
      () => 43,
    );

    const portraitLines = widget.render(160);
    expect(portraitLines).toHaveLength(43);
    expect(portraitLines.every((line) => visibleWidth(line) === 160)).toBe(true);

    frame = blackFrame(160, 86);
    const staleLines = widget.render(120);
    expect(staleLines).toEqual([]);
  });

  it("ignores character keys and closes on Escape", () => {
    const stop = vi.fn();
    const close = vi.fn();
    const widget = new VideoWidget(
      { latestFrame: () => undefined, start: vi.fn(), resize: vi.fn(), stop },
      config,
      close,
      () => 20,
    );

    widget.handleInput("q");
    expect(stop).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    widget.handleInput("\x1b");
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
