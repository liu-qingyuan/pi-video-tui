import { describe, expect, it } from "vitest";
import { computeAvailableVideoRows, shouldAutoplay } from "../src/index.ts";

describe("shouldAutoplay", () => {
  it("allows only the initial interactive TUI session", () => {
    expect(shouldAutoplay("startup", "tui", true)).toBe(true);
    expect(shouldAutoplay("reload", "tui", true)).toBe(false);
    expect(shouldAutoplay("new", "tui", true)).toBe(false);
    expect(shouldAutoplay("startup", "print", true)).toBe(false);
    expect(shouldAutoplay("startup", "tui", false)).toBe(false);
  });
});

describe("computeAvailableVideoRows", () => {
  it("shrinks the video as the editor gains visible wrapped lines", () => {
    expect(computeAvailableVideoRows(40, 120, "")).toBe(33);
    expect(computeAvailableVideoRows(40, 120, Array(10).fill("line").join("\n"))).toBe(24);
    expect(computeAvailableVideoRows(40, 20, "x".repeat(30))).toBe(31);
  });
});
