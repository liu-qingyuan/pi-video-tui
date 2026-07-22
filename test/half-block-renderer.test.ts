import { describe, expect, it } from "vitest";
import type { VideoFrame } from "../src/frame-buffer.ts";
import { renderHalfBlock } from "../src/half-block-renderer.ts";

describe("renderHalfBlock", () => {
  it("maps two rgb0 pixel rows to foreground and background colors while ignoring stride padding", () => {
    const pixels = Buffer.alloc(32, 99);
    Buffer.from([
      255, 0, 0, 0,
      0, 255, 0, 0,
    ]).copy(pixels, 0);
    Buffer.from([
      0, 0, 255, 0,
      255, 255, 255, 0,
    ]).copy(pixels, 16);

    const frame: VideoFrame = {
      width: 2,
      height: 2,
      stride: 16,
      sequence: 1,
      pixels,
    };

    expect(renderHalfBlock(frame, 2, 1)).toEqual([
      "\x1b[38;2;255;0;0m\x1b[48;2;0;0;255m▀" +
      "\x1b[38;2;0;255;0m\x1b[48;2;255;255;255m▀\x1b[0m",
    ]);
  });
});
