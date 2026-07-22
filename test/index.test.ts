import { describe, expect, it } from "vitest";
import { shouldAutoplay } from "../src/index.ts";

describe("shouldAutoplay", () => {
  it("allows only the initial interactive TUI session", () => {
    expect(shouldAutoplay("startup", "tui", true)).toBe(true);
    expect(shouldAutoplay("reload", "tui", true)).toBe(false);
    expect(shouldAutoplay("new", "tui", true)).toBe(false);
    expect(shouldAutoplay("startup", "print", true)).toBe(false);
    expect(shouldAutoplay("startup", "tui", false)).toBe(false);
  });
});
