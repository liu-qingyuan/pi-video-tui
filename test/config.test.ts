import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, resolveIntroConfig } from "../src/config.ts";

describe("resolveIntroConfig", () => {
  it("defaults to the full terminal surface", () => {
    expect(DEFAULT_CONFIG.maxWidth).toBeNull();
    expect(DEFAULT_CONFIG.maxRows).toBeNull();
  });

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

  it("accepts the legacy minRows key without applying it", () => {
    expect(resolveIntroConfig({ minRows: 12, maxRows: 20 })).toMatchObject({
      maxRows: 20,
    });
    expect(resolveIntroConfig({ minRows: 12 })).not.toHaveProperty("minRows");
  });

  it("accepts null or bounded numeric size caps", () => {
    expect(resolveIntroConfig({ maxWidth: null, maxRows: null })).toMatchObject({
      maxWidth: null,
      maxRows: null,
    });
    expect(resolveIntroConfig({ maxWidth: 160, maxRows: 40 })).toMatchObject({
      maxWidth: 160,
      maxRows: 40,
    });
    expect(() => resolveIntroConfig({ maxWidth: 0 })).toThrow("maxWidth");
    expect(() => resolveIntroConfig({ maxWidth: 1025 })).toThrow("maxWidth");
    expect(() => resolveIntroConfig({ maxRows: 513 })).toThrow("maxRows");
  });
});
