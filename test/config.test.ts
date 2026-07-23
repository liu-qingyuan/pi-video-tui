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
  it("defaults to the full available height and accepts a percentage cap", () => {
    expect(DEFAULT_CONFIG.videoPath).toBeUndefined();
    expect(DEFAULT_CONFIG.maxWidth).toBeNull();
    expect(DEFAULT_CONFIG.maxRows).toBeNull();
    expect(DEFAULT_CONFIG.maxHeightPercent).toBe(100);
    expect(resolveVideoTuiConfig({ maxHeightPercent: 50 })).toMatchObject({
      maxHeightPercent: 50,
    });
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

  it("requires configured video paths to be non-empty strings", () => {
    expect(resolveVideoTuiConfig()).toMatchObject({ videoPath: undefined });
    expect(resolveVideoTuiConfig({ videoPath: "/tmp/demo.mp4" })).toMatchObject({
      videoPath: "/tmp/demo.mp4",
    });
    expect(() => resolveVideoTuiConfig({ videoPath: "" })).toThrow("videoPath");
    expect(() => resolveVideoTuiConfig({ videoPath: null })).toThrow("videoPath");
    expect(() => resolveVideoTuiConfig({ videoPath: 42 })).toThrow("videoPath");
  });

  it("rejects unknown keys and invalid height percentages", () => {
    expect(() => resolveVideoTuiConfig({ minRows: 12 })).toThrow(
      "Unknown pi-video-tui config key: minRows",
    );
    expect(() => resolveVideoTuiConfig({ maxHeightPercent: 0 })).toThrow("maxHeightPercent");
    expect(() => resolveVideoTuiConfig({ maxHeightPercent: 101 })).toThrow("maxHeightPercent");
    expect(() => resolveVideoTuiConfig({ maxHeightPercent: 50.5 })).toThrow("maxHeightPercent");
    expect(() => resolveVideoTuiConfig({ maxHeightPercent: "50" })).toThrow("maxHeightPercent");
    expect(() => resolveVideoTuiConfig({ maxHeightPercent: null })).toThrow("maxHeightPercent");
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

  it("loads only canonical user and trusted-project config in order", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-video-tui-config-"));
    const agentDirectory = join(root, "agent");
    const projectDirectory = join(root, "project");
    const projectConfigDirectory = join(projectDirectory, ".pi");
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;

    try {
      await mkdir(agentDirectory, { recursive: true });
      await mkdir(projectConfigDirectory, { recursive: true });
      await writeFile(join(agentDirectory, "pi-video-intro.json"), "{invalid");
      await writeFile(join(agentDirectory, "pi-video-tui.json"), '{"fps":12,"maxHeightPercent":75}');
      await writeFile(join(projectConfigDirectory, "pi-video-intro.json"), "{invalid");
      await writeFile(join(projectConfigDirectory, "pi-video-tui.json"), '{"volume":30,"maxHeightPercent":50}');
      process.env.PI_CODING_AGENT_DIR = agentDirectory;

      await expect(loadVideoTuiConfig(projectDirectory, true)).resolves.toMatchObject({
        fps: 12,
        maxHeightPercent: 50,
        volume: 30,
      });
    } finally {
      restoreEnvironment("PI_CODING_AGENT_DIR", previousAgentDirectory);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies canonical environment overrides", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-video-tui-env-"));
    const previous = new Map(
      [
        "PI_CODING_AGENT_DIR",
        "PI_VIDEO_TUI_VIDEO",
        "PI_VIDEO_TUI_NATIVE",
        "PI_VIDEO_TUI_DISABLED",
      ].map((name) => [name, process.env[name]]),
    );

    try {
      process.env.PI_CODING_AGENT_DIR = root;
      process.env.PI_VIDEO_TUI_VIDEO = "/video.mp4";
      process.env.PI_VIDEO_TUI_NATIVE = "/native";
      process.env.PI_VIDEO_TUI_DISABLED = "no";

      await expect(loadVideoTuiConfig("/untrusted", false)).resolves.toMatchObject({
        enabled: true,
        videoPath: "/video.mp4",
        nativeBinary: "/native",
      });
    } finally {
      for (const [name, value] of previous) restoreEnvironment(name, value);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores intro environment variables", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-video-tui-intro-env-"));
    const names = [
      "PI_CODING_AGENT_DIR",
      "PI_VIDEO_TUI_VIDEO",
      "PI_VIDEO_TUI_NATIVE",
      "PI_VIDEO_TUI_DISABLED",
      "PI_VIDEO_INTRO_VIDEO",
      "PI_VIDEO_INTRO_NATIVE",
      "PI_VIDEO_INTRO_DISABLED",
    ];
    const previous = new Map(names.map((name) => [name, process.env[name]]));

    try {
      process.env.PI_CODING_AGENT_DIR = root;
      delete process.env.PI_VIDEO_TUI_VIDEO;
      delete process.env.PI_VIDEO_TUI_NATIVE;
      delete process.env.PI_VIDEO_TUI_DISABLED;
      process.env.PI_VIDEO_INTRO_VIDEO = "/ignored/video.mp4";
      process.env.PI_VIDEO_INTRO_NATIVE = "/ignored/native";
      process.env.PI_VIDEO_INTRO_DISABLED = "yes";

      await expect(loadVideoTuiConfig("/untrusted", false)).resolves.toEqual(DEFAULT_CONFIG);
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
