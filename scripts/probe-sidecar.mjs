import { access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binary = process.env.PI_VIDEO_TUI_NATIVE
  ?? process.env.PI_VIDEO_INTRO_NATIVE
  ?? join(root, "native", "target", "release", "pi-video-tui-native");
const video = process.argv.slice(2).find((argument) => !argument.startsWith("--"))
  ?? process.env.PI_VIDEO_TUI_VIDEO
  ?? process.env.PI_VIDEO_INTRO_VIDEO
  ?? "/Users/liuqingyuan/Downloads/五条悟视频.mp4";
const noAudio = process.argv.includes("--no-audio");
const expectedFrames = 30;
const expectedEofFramesArgument = process.argv.find((argument) =>
  argument.startsWith("--expect-eof-frames="),
);
const expectedEofFrames = expectedEofFramesArgument
  ? Number(expectedEofFramesArgument.slice("--expect-eof-frames=".length))
  : undefined;
if (expectedEofFrames !== undefined && (!Number.isInteger(expectedEofFrames) || expectedEofFrames < 1)) {
  throw new Error("--expect-eof-frames must be a positive integer");
}

await access(binary).catch(() => {
  throw new Error(`Native sidecar not found at ${binary}; run npm run build:native first`);
});
await access(video).catch(() => {
  throw new Error(`Video not found at ${video}`);
});

const args = [
  "--video", video,
  "--width", "80",
  "--height", "40",
  "--fps", "15",
  "--volume", "0",
  "--max-frames", String(expectedFrames),
];
if (noAudio) args.push("--no-audio");

const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
let pending = Buffer.alloc(0);
let stderr = "";
let ready = false;
let frameWidth = 0;
let frameHeight = 0;
let frames = 0;
let minChannel = 255;
let maxChannel = 0;
let nonBlackChannels = 0;
let endReason = "";
const info = [];

child.stdout.on("data", (chunk) => {
  pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
  parseMessages();
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});

const [code, signal] = await new Promise((resolveClose, reject) => {
  child.once("error", reject);
  child.once("close", (exitCode, exitSignal) => resolveClose([exitCode, exitSignal]));
});

if (pending.length !== 0) throw new Error(`Probe ended with ${pending.length} unparsed bytes`);
if (code !== 0) throw new Error(`Sidecar failed with code ${code}, signal ${signal ?? "none"}:\n${stderr}`);
if (!ready) throw new Error("Sidecar never sent READY");
if (frames === 0) throw new Error("Sidecar did not emit a frame");
if (endReason === "probe-complete" && frames !== expectedFrames) {
  throw new Error(`Expected ${expectedFrames} frames, received ${frames}`);
}
if (endReason === "eof" && expectedEofFrames !== undefined && frames !== expectedEofFrames) {
  throw new Error(`Expected ${expectedEofFrames} EOF frames, received ${frames}`);
}
if (endReason !== "probe-complete" && endReason !== "eof") {
  throw new Error(`Unexpected end reason: ${endReason}`);
}
if (maxChannel === 0 || nonBlackChannels === 0) throw new Error("All decoded frames were black");

console.log(JSON.stringify({
  video,
  audioEnabled: !noAudio,
  frames,
  dimensions: `${frameWidth}x${frameHeight}`,
  minChannel,
  maxChannel,
  nonBlackChannels,
  endReason,
  diagnostics: info.filter((message) => message.includes("video=")),
}, null, 2));

function parseMessages() {
  while (pending.length >= 20) {
    if (pending.toString("ascii", 0, 4) !== "PIV1") throw new Error("Invalid PIV1 magic");
    const kind = pending.readUInt8(4);
    const width = pending.readUInt16LE(6);
    const height = pending.readUInt16LE(8);
    const stride = pending.readUInt16LE(10);
    const payloadLength = pending.readUInt32LE(12);
    if (payloadLength > 8 * 1024 * 1024) throw new Error("Probe payload exceeded 8 MiB");
    if (pending.length < 20 + payloadLength) return;

    const payload = pending.subarray(20, 20 + payloadLength);
    if (kind === 1) {
      if (width < 1 || width > 80 || height < 2 || height > 40 || height % 2 !== 0) {
        throw new Error(`READY geometry ${width}x${height} does not fit the 80x40 render box`);
      }
      ready = true;
    } else if (kind === 2) {
      validateFrame(width, height, stride, payload);
      frameWidth = width;
      frameHeight = height;
      frames += 1;
      inspectPixels(width, height, stride, payload);
    } else if (kind === 3) {
      endReason = payload.toString("utf8");
    } else if (kind === 4) {
      throw new Error(`Sidecar error: ${payload.toString("utf8")}`);
    } else if (kind === 5) {
      info.push(payload.toString("utf8"));
    } else {
      throw new Error(`Unknown PIV1 message kind ${kind}`);
    }
    pending = pending.subarray(20 + payloadLength);
  }
}

function validateFrame(width, height, stride, payload) {
  if (!ready) throw new Error("Sidecar sent FRAME before READY");
  if (width < 1 || width > 80 || height < 2 || height > 40 || height % 2 !== 0) {
    throw new Error(`Frame geometry ${width}x${height} does not fit the 80x40 render box`);
  }
  if (stride < width * 4 || stride % 64 !== 0) throw new Error(`Invalid aligned stride ${stride}`);
  if (payload.length !== stride * height) throw new Error("Frame payload length mismatch");
}

function inspectPixels(width, height, stride, payload) {
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = y * stride + x * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const value = payload[offset + channel];
        minChannel = Math.min(minChannel, value);
        maxChannel = Math.max(maxChannel, value);
        if (value !== 0) nonBlackChannels += 1;
      }
    }
  }
}
