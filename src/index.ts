import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { loadIntroConfig, type IntroConfig } from "./config.ts";
import { NativeClient, resolveNativeBinary } from "./native-client.ts";
import { computeVideoLayout, VideoOverlay } from "./video-overlay.ts";

interface ActivePlayback {
  client: NativeClient;
  overlay: VideoOverlay;
}

export default function videoIntroExtension(pi: ExtensionAPI): void {
  let activePlayback: ActivePlayback | undefined;

  pi.on("session_start", async (event, ctx) => {
    if (!shouldAutoplay(event.reason, ctx.mode, true)) return;

    let config: IntroConfig;
    try {
      config = await loadIntroConfig(ctx.cwd, ctx.isProjectTrusted());
    } catch (error) {
      ctx.ui.notify(`pi-video-intro config error: ${errorMessage(error)}`, "error");
      return;
    }
    if (!shouldAutoplay(event.reason, ctx.mode, config.enabled)) return;

    const binaryPath = resolveNativeBinary(config.nativeBinary);
    try {
      await assertFile(config.videoPath, "video", fsConstants.R_OK);
      await assertFile(
        binaryPath,
        "native sidecar (run `npm run build:native` in pi-video-intro)",
        process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
      );
    } catch (error) {
      ctx.ui.notify(`pi-video-intro: ${errorMessage(error)}`, "error");
      return;
    }

    let playbackError: Error | undefined;
    let localPlayback: ActivePlayback | undefined;

    try {
      await ctx.ui.custom<void>(
        (tui, _theme, _keybindings, done) => {
          let closed = false;
          let overlay: VideoOverlay;
          const close = () => {
            if (closed) return;
            closed = true;
            overlay.dispose();
            done(undefined);
          };

          const visibleRows = () => Math.max(1, tui.terminal.rows - 2);
          const initialLayout = computeVideoLayout(config.maxWidth, config, visibleRows());
          const client = new NativeClient(
            {
              binaryPath,
              videoPath: config.videoPath,
              fps: config.fps,
              volume: config.volume,
              initialWidth: initialLayout.columns,
              initialHeight: initialLayout.pixelHeight,
            },
            {
              onReady: () => tui.requestRender(),
              onFrame: () => tui.requestRender(),
              onEnd: close,
              onError: (error) => {
                playbackError = error;
                close();
              },
            },
          );

          overlay = new VideoOverlay(client, config, close, visibleRows);
          localPlayback = { client, overlay };
          activePlayback = localPlayback;
          client.start();
          return overlay;
        },
        {
          overlay: true,
          overlayOptions: {
            width: config.maxWidth,
            maxHeight: config.maxRows,
            anchor: "center",
            margin: 1,
          },
        },
      );
    } catch (error) {
      playbackError = error instanceof Error ? error : new Error(String(error));
    } finally {
      localPlayback?.overlay.dispose();
      await localPlayback?.client.dispose();
      if (activePlayback === localPlayback) activePlayback = undefined;
    }

    if (playbackError) {
      ctx.ui.notify(`pi-video-intro playback failed: ${playbackError.message}`, "error");
    }
  });

  pi.on("session_shutdown", async () => {
    const playback = activePlayback;
    activePlayback = undefined;
    playback?.overlay.dispose();
    await playback?.client.dispose();
  });
}

export function shouldAutoplay(reason: string, mode: string, enabled: boolean): boolean {
  return enabled && reason === "startup" && mode === "tui";
}

async function assertFile(path: string, description: string, mode: number): Promise<void> {
  try {
    await access(path, mode);
  } catch {
    throw new Error(`${description} is not accessible: ${path}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
