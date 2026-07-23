import { createHash } from "node:crypto";
import headless from "@xterm/headless";
import type { Terminal as HeadlessTerminal } from "@xterm/headless";

const { Terminal } = headless;

const FULL_SCREEN_CLEAR = /\x1b\[2J\x1b\[H\x1b\[3J/g;
const SYNCHRONIZED_OUTPUT_MARKER = /\x1b\[\?2026[hl]/g;
const VIDEO_LINE_ERASE = /\x1b\[2K(?=[^\r\n]*\x1b\[38;2;[^\r\n]*▀)/g;

export interface TerminalSize {
  columns: number;
  rows: number;
}

export type TerminalTraceEvent =
  | { type: "output"; data: string | Uint8Array }
  | { type: "resize"; columns: number; rows: number }
  | { type: "checkpoint"; name: string };

export interface ScreenCell {
  chars: string;
  foreground: number;
  foregroundMode: number;
  background: number;
  backgroundMode: number;
}

export interface ScreenSnapshot {
  columns: number;
  rows: number;
  cursorColumn: number;
  cursorRow: number;
  lines: string[];
  cells: ScreenCell[][];
}

export interface LayoutExpectation {
  conversationMarker: string;
  footerMarker: string;
  expectedVideoColumns: number;
  expectedVideoRows: number;
}

export interface LayoutAnalysis {
  conversationVisible: boolean;
  videoVisible: boolean;
  editorVisible: boolean;
  footerVisible: boolean;
  ordered: boolean;
  completeVideoRows: number;
  observedVideoRows: number;
  partialVideoRows: number;
  videoRowsContiguous: boolean;
  expectedVideoRows: number;
  conversationRow: number | null;
  firstVideoRow: number | null;
  lastVideoRow: number | null;
  editorRow: number | null;
  footerRow: number | null;
  videoSignature: string;
}

export function analyzeAnsiPhase(data: string | Uint8Array): {
  fullScreenClears: number;
  synchronizedOutputMarkers: number;
  videoLineErases: number;
} {
  const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
  return {
    fullScreenClears: countMatches(text, FULL_SCREEN_CLEAR),
    synchronizedOutputMarkers: countMatches(text, SYNCHRONIZED_OUTPUT_MARKER),
    videoLineErases: countMatches(text, VIDEO_LINE_ERASE),
  };
}

export async function replayTerminalTrace(
  initialSize: TerminalSize,
  events: readonly TerminalTraceEvent[],
): Promise<Map<string, ScreenSnapshot>> {
  const terminal = new Terminal({
    allowProposedApi: true,
    cols: initialSize.columns,
    rows: initialSize.rows,
    scrollback: 10_000,
  });
  const snapshots = new Map<string, ScreenSnapshot>();

  try {
    for (const event of events) {
      if (event.type === "output") {
        await writeTerminal(terminal, event.data);
      } else if (event.type === "resize") {
        terminal.resize(event.columns, event.rows);
      } else {
        snapshots.set(event.name, captureSnapshot(terminal));
      }
    }
  } finally {
    terminal.dispose();
  }

  return snapshots;
}

export function analyzeLayout(
  snapshot: ScreenSnapshot,
  expectation: LayoutExpectation,
): LayoutAnalysis {
  const conversationRow = findLine(snapshot.lines, expectation.conversationMarker);
  const footerRow = findLine(snapshot.lines, expectation.footerMarker);
  const videoRows = snapshot.lines
    .map((line, row) => ({ row, blocks: countCharacters(line, "▀") }))
    .filter(({ blocks }) => blocks > 0);
  const firstVideoRow = videoRows.at(0)?.row ?? null;
  const lastVideoRow = videoRows.at(-1)?.row ?? null;
  const completeVideoRows = videoRows.filter(
    ({ blocks }) => blocks === expectation.expectedVideoColumns,
  ).length;
  const partialVideoRows = videoRows.length - completeVideoRows;
  const videoRowsContiguous = videoRows.length > 0
    && videoRows.every(({ row }, index) => (
      index === 0 || row === videoRows[index - 1]!.row + 1
    ));
  const editorRow = snapshot.cursorRow >= 0 && snapshot.cursorRow < snapshot.rows
    ? snapshot.cursorRow
    : null;
  const editorVisible = editorRow !== null
    && lastVideoRow !== null
    && footerRow !== null
    && editorRow > lastVideoRow
    && editorRow < footerRow;
  const ordered = conversationRow !== null
    && firstVideoRow !== null
    && lastVideoRow !== null
    && editorRow !== null
    && footerRow !== null
    && conversationRow < firstVideoRow
    && lastVideoRow < editorRow
    && editorRow < footerRow;

  return {
    conversationVisible: conversationRow !== null,
    videoVisible: videoRows.length > 0,
    editorVisible,
    footerVisible: footerRow !== null,
    ordered,
    completeVideoRows,
    observedVideoRows: videoRows.length,
    partialVideoRows,
    videoRowsContiguous,
    expectedVideoRows: expectation.expectedVideoRows,
    conversationRow,
    firstVideoRow,
    lastVideoRow,
    editorRow,
    footerRow,
    videoSignature: buildVideoSignature(snapshot, videoRows.map(({ row }) => row)),
  };
}

function captureSnapshot(terminal: HeadlessTerminal): ScreenSnapshot {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  const cells: ScreenCell[][] = [];

  for (let row = 0; row < terminal.rows; row += 1) {
    const line = buffer.getLine(buffer.viewportY + row);
    lines.push(line?.translateToString(true) ?? "");
    const screenRow: ScreenCell[] = [];
    for (let column = 0; column < terminal.cols; column += 1) {
      const cell = line?.getCell(column);
      screenRow.push({
        chars: cell?.getChars() ?? "",
        foreground: cell?.getFgColor() ?? 0,
        foregroundMode: cell?.getFgColorMode() ?? 0,
        background: cell?.getBgColor() ?? 0,
        backgroundMode: cell?.getBgColorMode() ?? 0,
      });
    }
    cells.push(screenRow);
  }

  return {
    columns: terminal.cols,
    rows: terminal.rows,
    cursorColumn: buffer.cursorX,
    cursorRow: buffer.cursorY,
    lines,
    cells,
  };
}

function buildVideoSignature(snapshot: ScreenSnapshot, videoRows: readonly number[]): string {
  if (videoRows.length === 0) return "";
  const hash = createHash("sha256");
  for (const row of videoRows) {
    for (const cell of snapshot.cells[row] ?? []) {
      if (cell.chars !== "▀") {
        hash.update("_");
        continue;
      }
      hash.update(`${cell.foregroundMode}:${cell.foreground.toString(16)}:${cell.backgroundMode}:${cell.background.toString(16)},`);
    }
    hash.update("|");
  }
  return hash.digest("hex");
}

function writeTerminal(terminal: HeadlessTerminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

function countMatches(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  return Array.from(text.matchAll(pattern)).length;
}

function findLine(lines: readonly string[], marker: string): number | null {
  const row = lines.findIndex((line) => line.includes(marker));
  return row === -1 ? null : row;
}

function countCharacters(text: string, character: string): number {
  return Array.from(text).filter((value) => value === character).length;
}
