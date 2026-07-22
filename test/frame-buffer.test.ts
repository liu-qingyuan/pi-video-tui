import { describe, expect, it } from "vitest";
import { NativeFrameParser, NativeMessageKind } from "../src/frame-buffer.ts";

const HEADER_SIZE = 20;

function frameMessage(width: number, height: number, stride: number, sequence: number, pixels: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  header.write("PIV1", 0, "ascii");
  header.writeUInt8(NativeMessageKind.Frame, 4);
  header.writeUInt8(0, 5);
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header.writeUInt16LE(stride, 10);
  header.writeUInt32LE(pixels.length, 12);
  header.writeUInt32LE(sequence, 16);
  return Buffer.concat([header, pixels]);
}

describe("NativeFrameParser", () => {
  it("returns one rgb0 frame only after a fragmented message is complete", () => {
    const pixels = Buffer.from([
      255, 0, 0, 0,
      0, 255, 0, 0,
    ]);
    const message = frameMessage(2, 1, 8, 17, pixels);
    const parser = new NativeFrameParser();

    expect(parser.push(message.subarray(0, 7))).toEqual([]);
    expect(parser.push(message.subarray(7, 22))).toEqual([]);
    expect(parser.push(message.subarray(22))).toEqual([
      {
        kind: NativeMessageKind.Frame,
        frame: {
          width: 2,
          height: 1,
          stride: 8,
          sequence: 17,
          pixels,
        },
      },
    ]);
  });
});
