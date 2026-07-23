import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  loadVideoTuiConfig,
  resolveVideoTuiConfig,
} from "../src/config.ts";

describe("resolveVideoTuiConfig", () => {
  it("defaults to the full terminal surface", () => {
    expect(DEFAULT_CONFIG.maxWidth).toBeNull();
    expect(DEFAULT_CONFIG.maxRows).toBeNull();
  });

  it("applies later config layers while preserving validated defaults", () => {
    const config = resolveVideoTuiConfig(
      { fps: 12, maxWidth: 72, volume: 40 },
      { fps: 15, videoPath: "/tmp/intro.mp4" },
    );

    expect(config).toEqual({
      ...DEFAULT_CONFIG,
      fps: 15,
      maxWidth: 72,
      volume: 40,
      videoPath: "/tmp/intro.mp4",
    });
  });

  it("accepts the legacy minRows key without applying it", () => {
    expect(resolveVideoTuiConfig({ minRows: 12, maxRows: 20 })).toMatchObject({
      maxRows: 20,
    });
    expect(resolveVideoTuiConfig({ minRows: 12 })).not.toHaveProperty("minRows");
  });

  it("accepts null or bounded numeric size caps", () => {
    expect(resolveVideoTuiConfig({ maxWidth: null, maxRows: null })).toMatchObject({
      maxWidth: null,
      maxRows: null,
    });
    expect(resolveVideoTuiConfig({ maxWidth: 160, maxRows: 40 })).toMatchObject({
      maxWidth: 160,
      maxRows: 40,
    });
    expect(() => resolveVideoTuiConfig({ maxWidth: 0 })).toThrow("maxWidth");
    expect(() => resolveVideoTuiConfig({ maxWidth: 1025 })).toThrow("maxWidth");
    expect(() => resolveVideoTuiConfig({ maxRows: 513 })).toThrow("maxRows");
  });

  it("prefers renamed config files while accepting legacy files", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-video-tui-config-"));
    const agentDirectory = join(root, "agent");
    const projectDirectory = join(root, "project");
    const projectConfigDirectory = join(projectDirectory, ".pi");
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;

    try {
      await mkdir(agentDirectory, { recursive: true });
      await mkdir(projectConfigDirectory, { recursive: true });
      await writeFile(join(agentDirectory, "pi-video-intro.json"), '{"fps":10,"volume":10}');
      await writeFile(join(agentDirectory, "pi-video-tui.json"), '{"fps":12}');
      await writeFile(join(projectConfigDirectory, "pi-video-intro.json"), '{"volume":20}');
      await writeFile(join(projectConfigDirectory, "pi-video-tui.json"), '{"volume":30}');
      process.env.PI_CODING_AGENT_DIR = agentDirectory;

      await expect(loadVideoTuiConfig(projectDirectory, true)).resolves.toMatchObject({
        fps: 12,
        volume: 30,
      });
    } finally {
      restoreEnvironment("PI_CODING_AGENT_DIR", previousAgentDirectory);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prefers renamed environment variables while accepting legacy variables", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-video-tui-env-"));
    const previous = new Map(
      [
        "PI_CODING_AGENT_DIR",
        "PI_VIDEO_TUI_VIDEO",
        "PI_VIDEO_TUI_NATIVE",
        "PI_VIDEO_TUI_DISABLED",
        "PI_VIDEO_INTRO_VIDEO",
        "PI_VIDEO_INTRO_NATIVE",
        "PI_VIDEO_INTRO_DISABLED",
      ].map((name) => [name, process.env[name]]),
    );

    try {
      process.env.PI_CODING_AGENT_DIR = root;
      process.env.PI_VIDEO_INTRO_VIDEO = "/legacy/video.mp4";
      process.env.PI_VIDEO_INTRO_NATIVE = "/legacy/native";
      process.env.PI_VIDEO_INTRO_DISABLED = "yes";
      process.env.PI_VIDEO_TUI_VIDEO = "/new/video.mp4";
      process.env.PI_VIDEO_TUI_NATIVE = "/new/native";
      process.env.PI_VIDEO_TUI_DISABLED = "no";

      await expect(loadVideoTuiConfig("/untrusted", false)).resolves.toMatchObject({
        enabled: true,
        videoPath: "/new/video.mp4",
        nativeBinary: "/new/native",
      });
    } finally {
      for (const [name, value] of previous) restoreEnvironment(name, value);
      await rm(root, { recursive: true, force: true });
    }
  });
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
