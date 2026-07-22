import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { IntroConfig } from "../src/config.ts";
import type { VideoFrame } from "../src/frame-buffer.ts";
import { VideoOverlay } from "../src/video-overlay.ts";

const config: IntroConfig = {
  enabled: true,
  videoPath: "/tmp/video.mp4",
  fps: 15,
  maxWidth: 80,
  minRows: 12,
  maxRows: 20,
  volume: 100,
  nativeBinary: undefined,
};

function blackFrame(): VideoFrame {
  return {
    width: 80,
    height: 40,
    stride: 320,
    sequence: 1,
    pixels: Buffer.alloc(80 * 40 * 4),
  };
}

describe("VideoOverlay", () => {
  it("renders a stable 80 by 20 half-block surface and requests its framebuffer size once", () => {
    const start = vi.fn();
    const resize = vi.fn();
    const overlay = new VideoOverlay(
      { latestFrame: blackFrame, start, resize, stop: vi.fn() },
      config,
      vi.fn(),
    );

    const first = overlay.render(80);
    const second = overlay.render(80);

    expect(first).toHaveLength(20);
    expect(first.every((line) => visibleWidth(line) === 80)).toBe(true);
    expect(second).toHaveLength(20);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(80, 40);
    expect(resize).not.toHaveBeenCalled();
  });

  it("starts the sidecar with the first narrow Widget dimensions", () => {
    const start = vi.fn();
    const overlay = new VideoOverlay(
      { latestFrame: () => undefined, start, resize: vi.fn(), stop: vi.fn() },
      config,
      vi.fn(),
    );

    overlay.render(50);

    expect(start).toHaveBeenCalledWith(50, 28);
  });

  it("stops playback and closes on q", () => {
    const stop = vi.fn();
    const close = vi.fn();
    const overlay = new VideoOverlay(
      { latestFrame: () => undefined, start: vi.fn(), resize: vi.fn(), stop },
      config,
      close,
    );

    overlay.handleInput("q");

    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
