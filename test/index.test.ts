import { describe, expect, it } from "vitest";
import type { Terminal } from "@earendil-works/pi-tui";
import {
  computeAvailableVideoRows,
  installGhosttyOutputWorkaround,
  shouldAutoplay,
} from "../src/index.ts";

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
  it("caps layout-available rows by the configured height percentage", () => {
    expect(computeAvailableVideoRows(40, 120, "", 100)).toBe(33);
    expect(computeAvailableVideoRows(40, 120, "", 50)).toBe(16);
    expect(
      computeAvailableVideoRows(40, 120, Array(10).fill("line").join("\n"), 50),
    ).toBe(12);
    expect(computeAvailableVideoRows(40, 20, "x".repeat(30), 50)).toBe(15);
    expect(computeAvailableVideoRows(80, 120, "", 75)).toBe(54);
    expect(computeAvailableVideoRows(1, 1, "", 1)).toBe(1);
  });
});

describe("installGhosttyOutputWorkaround", () => {
  it("removes Ghostty-unsafe sync markers and video-line erases until restored", () => {
    const writes: string[] = [];
    const terminal = {
      write: (data: string) => writes.push(data),
    } as unknown as Terminal;

    const restore = installGhosttyOutputWorkaround(terminal, "ghostty");
    terminal.write(
      "\x1b[?2026h\r\x1b[2K\x1b[38;2;1;2;3m▀   \r\n\x1b[2Ktext\x1b[?2026l",
    );
    restore();
    terminal.write("\x1b[?2026hafter\x1b[?2026l");

    expect(writes).toEqual([
      "\r\x1b[38;2;1;2;3m▀   \r\n\x1b[2Ktext",
      "\x1b[?2026hafter\x1b[?2026l",
    ]);
  });

  it("leaves other terminals unchanged", () => {
    const writes: string[] = [];
    const terminal = {
      write: (data: string) => writes.push(data),
    } as unknown as Terminal;

    installGhosttyOutputWorkaround(terminal, "Apple_Terminal");
    terminal.write("\x1b[?2026hframe\x1b[?2026l");

    expect(writes).toEqual(["\x1b[?2026hframe\x1b[?2026l"]);
  });
});
