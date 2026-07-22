import { describe, expect, it } from "vitest";
import { shouldDismissVideo } from "../src/input-controller.ts";

describe("shouldDismissVideo", () => {
  it("dismisses only on Escape or Ctrl+C", () => {
    expect(shouldDismissVideo("\x1b")).toBe(true);
    expect(shouldDismissVideo("\x03")).toBe(true);
    expect(shouldDismissVideo("q")).toBe(false);
    expect(shouldDismissVideo("Q")).toBe(false);
    expect(shouldDismissVideo("hello")).toBe(false);
  });
});
