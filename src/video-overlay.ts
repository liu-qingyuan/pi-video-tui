import type { Component } from "@earendil-works/pi-tui";
import type { IntroConfig } from "./config.ts";
import type { VideoFrame } from "./frame-buffer.ts";
import { renderBlankFrame, renderHalfBlock } from "./half-block-renderer.ts";
import { shouldDismissVideo } from "./input-controller.ts";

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

export class VideoOverlay implements Component {
  private readonly source: VideoFrameSource;
  private readonly config: IntroConfig;
  private readonly onClose: () => void;
  private readonly availableRows: () => number;
  private lastRequestedSize: string | undefined;
  private closed = false;

  constructor(
    source: VideoFrameSource,
    config: IntroConfig,
    onClose: () => void,
    availableRows: () => number = () => config.maxRows,
  ) {
    this.source = source;
    this.config = config;
    this.onClose = onClose;
    this.availableRows = availableRows;
  }

  render(width: number): string[] {
    if (this.closed) return [];

    const layout = computeVideoLayout(width, this.config, this.availableRows());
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
  availableRows: number = config.maxRows,
): VideoLayout {
  const availableColumns = Math.max(1, Math.floor(width));
  const columns = Math.min(availableColumns, config.maxWidth);
  const rowLimit = Math.max(1, Math.min(config.maxRows, Math.floor(availableRows)));
  const minimumRows = Math.min(config.minRows, rowLimit);
  const aspectRows = Math.round((columns * 9) / 32);
  const rows = Math.min(rowLimit, Math.max(minimumRows, aspectRows));
  return { columns, rows, pixelHeight: rows * 2 };
}
