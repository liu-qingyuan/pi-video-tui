import type { Component } from "@earendil-works/pi-tui";
import type { IntroConfig } from "./config.ts";
import type { VideoFrame } from "./frame-buffer.ts";
import { renderBlankFrame, renderHalfBlock } from "./half-block-renderer.ts";
import { shouldDismissVideo } from "./input-controller.ts";

const MAX_FRAMEBUFFER_WIDTH = 1024;
const MAX_FRAMEBUFFER_ROWS = 512;

export interface VideoFrameSource {
  latestFrame(): VideoFrame | undefined;
  start(width: number, height: number): void;
  resize(width: number, height: number): void;
  stop(): void;
}

export interface VideoLayout {
  columns: number;
  rows: number;
  pixelHeight: number;
}

export class VideoWidget implements Component {
  private readonly source: VideoFrameSource;
  private readonly config: IntroConfig;
  private readonly onClose: () => void;
  private readonly availableRows: (width: number) => number;
  private lastRequestedSize: string | undefined;
  private closed = false;

  constructor(
    source: VideoFrameSource,
    config: IntroConfig,
    onClose: () => void,
    availableRows: (width: number) => number,
  ) {
    this.source = source;
    this.config = config;
    this.onClose = onClose;
    this.availableRows = availableRows;
  }

  render(width: number): string[] {
    if (this.closed) return [];

    const layout = computeVideoLayout(width, this.config, this.availableRows(width));
    const sizeKey = `${layout.columns}x${layout.pixelHeight}`;
    if (this.lastRequestedSize === undefined) {
      this.lastRequestedSize = sizeKey;
      this.source.start(layout.columns, layout.pixelHeight);
    } else if (sizeKey !== this.lastRequestedSize) {
      this.lastRequestedSize = sizeKey;
      this.source.resize(layout.columns, layout.pixelHeight);
    }

    const frame = this.source.latestFrame();
    return frame
      ? renderHalfBlock(frame, layout.columns, layout.rows)
      : renderBlankFrame(layout.columns, layout.rows);
  }

  handleInput(data: string): void {
    if (!this.closed && shouldDismissVideo(data)) {
      this.source.stop();
      this.dispose();
      this.onClose();
    }
  }

  invalidate(): void {}

  dispose(): void {
    this.closed = true;
  }
}

export function computeVideoLayout(
  width: number,
  config: IntroConfig,
  availableRows: number,
): VideoLayout {
  const availableColumns = Math.max(1, Math.floor(width));
  const availableTerminalRows = Math.max(1, Math.floor(availableRows));
  const columns = Math.min(
    availableColumns,
    config.maxWidth ?? availableColumns,
    MAX_FRAMEBUFFER_WIDTH,
  );
  const rows = Math.min(
    availableTerminalRows,
    config.maxRows ?? availableTerminalRows,
    MAX_FRAMEBUFFER_ROWS,
  );
  return { columns, rows, pixelHeight: rows * 2 };
}
