import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, resolveIntroConfig } from "../src/config.ts";

describe("resolveIntroConfig", () => {
  it("applies later config layers while preserving validated defaults", () => {
    const config = resolveIntroConfig(
      { fps: 12, maxWidth: 72, volume: 40 },
      { fps: 15, videoPath: "/tmp/intro.mp4" },
    );

    expect(config).toEqual({
      ...DEFAULT_CONFIG,
      fps: 15,
      maxWidth: 72,
      volume: 40,
      videoPath: "/tmp/intro.mp4",
    });
  });

  it("rejects a minimum row count greater than the maximum", () => {
    expect(() => resolveIntroConfig({ minRows: 21, maxRows: 20 }))
      .toThrow("minRows must not exceed maxRows");
  });
});
