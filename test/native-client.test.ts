import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { NativeMessageKind } from "../src/frame-buffer.ts";
import { NativeClient } from "../src/native-client.ts";

class FakeSidecar extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function frameMessage(sequence: number, red: number): Buffer {
  const pixels = Buffer.from([red, 0, 0, 0]);
  const header = Buffer.alloc(20);
  header.write("PIV1", 0, "ascii");
  header.writeUInt8(NativeMessageKind.Frame, 4);
  header.writeUInt16LE(1, 6);
  header.writeUInt16LE(1, 8);
  header.writeUInt16LE(4, 10);
  header.writeUInt32LE(pixels.length, 12);
  header.writeUInt32LE(sequence, 16);
  return Buffer.concat([header, pixels]);
}

describe("NativeClient", () => {
  it("keeps only the latest frame from a chunk and deduplicates resize commands", async () => {
    const process = new FakeSidecar();
    const onFrame = vi.fn();
    let stdin = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { stdin += chunk; });

    const client = new NativeClient(
      {
        binaryPath: "/fake/sidecar",
        videoPath: "/fake/video.mp4",
        fps: 15,
        volume: 100,
      },
      { onFrame },
      () => process as unknown as ChildProcessWithoutNullStreams,
    );

    client.start(80, 40);
    process.stdout.write(Buffer.concat([frameMessage(1, 20), frameMessage(2, 40)]));

    expect(client.latestFrame()?.sequence).toBe(2);
    expect(client.latestFrame()?.pixels[0]).toBe(40);
    expect(onFrame).toHaveBeenCalledTimes(1);

    expect(() => client.resize(72, 1)).toThrow("height must be at least 2");
    client.resize(72, 36);
    client.resize(72, 36);

    expect(client.latestFrame()?.sequence).toBe(2);
    expect(stdin).toBe("resize 72 36\n");

    process.exitCode = 0;
    process.emit("close", 0, null);
    await client.dispose();
  });

  it("rejects a render box that cannot hold a half-block row", () => {
    const spawnSidecar = vi.fn();
    const client = new NativeClient(
      {
        binaryPath: "/fake/sidecar",
        videoPath: "/fake/video.mp4",
        fps: 15,
        volume: 100,
      },
      {},
      spawnSidecar,
    );

    expect(() => client.start(80, 1)).toThrow("height must be at least 2");
    expect(spawnSidecar).not.toHaveBeenCalled();
  });

  it("reports an unexpected stdin EPIPE without an unhandled stream error", async () => {
    const process = new FakeSidecar();
    const onError = vi.fn();
    const client = new NativeClient(
      {
        binaryPath: "/fake/sidecar",
        videoPath: "/fake/video.mp4",
        fps: 15,
        volume: 100,
      },
      { onError },
      () => process as unknown as ChildProcessWithoutNullStreams,
    );

    client.start(80, 40);
    process.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0].message).toContain("EPIPE");

    process.exitCode = 1;
    process.emit("close", 1, null);
    await client.dispose();
  });
});
