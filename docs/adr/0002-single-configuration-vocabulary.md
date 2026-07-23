# Keep one configuration vocabulary

Status: accepted

The extension reads only `pi-video-tui.json` and the canonical `PI_VIDEO_TUI_*` environment variables. Legacy `pi-video-intro.json`, `PI_VIDEO_INTRO_*`, and the no-op `minRows` key are removed without dedicated detection or migration branches so the configuration Module has one small Interface and no permanent compatibility Adapter.

## Consequences

Legacy files and environment variables are ignored rather than diagnosed. Unknown keys inside canonical JSON continue to fail through the normal validation error, and migration guidance belongs in documentation or release notes instead of runtime code.
