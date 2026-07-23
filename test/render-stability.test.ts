import { TUI, type Component, type Terminal } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { computeAvailableVideoRows } from "../src/index.ts";

const FULL_SCREEN_CLEAR = "\x1b[2J\x1b[H\x1b[3J";

class MutableLines implements Component {
  lines: string[];

  constructor(lines: string[]) {
    this.lines = lines;
  }

  render(): string[] {
    return this.lines;
  }

  invalidate(): void {}
}

class RecordingTerminal implements Terminal {
  readonly columns = 120;
  readonly rows = 40;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];

  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

describe("streaming render stability", () => {
  it("updates visible conversation and video lines without clearing the screen", async () => {
    const terminal = new RecordingTerminal();
    const tui = new TUI(terminal);
    const conversation = new MutableLines([
      "conversation-1",
      "conversation-2",
      "conversation-3",
      "conversation-4",
      "streaming response",
      "status",
      "spacer",
    ]);
    const videoRows = computeAvailableVideoRows(terminal.rows, terminal.columns, "", 50);
    const video = new MutableLines(Array(videoRows).fill("frame-a"));
    const editorAndFooter = new MutableLines(["editor-1", "editor-2", "editor-3", "footer", "footer-spacer"]);
    tui.addChild(conversation);
    tui.addChild(video);
    tui.addChild(editorAndFooter);

    try {
      tui.requestRender();
      await vi.waitFor(() => expect(terminal.writes.join("")).toContain("frame-a"));
      terminal.writes.length = 0;

      conversation.lines[4] = "streaming response token";
      video.lines = Array(videoRows).fill("frame-b");
      tui.requestRender();
      await vi.waitFor(() => expect(terminal.writes.join("")).toContain("frame-b"));

      expect(terminal.writes.join("")).not.toContain(FULL_SCREEN_CLEAR);
    } finally {
      tui.stop();
    }
  });
});
