# Verification evidence

验证日期：2026-07-22。

## Automated suites

```text
TypeScript: 6 files, 8 tests passed
Rust: protocol + aligned renderer tests passed
TypeScript typecheck: passed
rustfmt: passed
clippy -D warnings: passed
npm audit --omit=dev: 0 vulnerabilities
```

覆盖行为：

- fragmented PIV1 message parsing；
- `rgb0` stride padding；
- true-color half-block mapping；
- config layering and validation；
- latest-frame replacement and resize deduplication；
- stable Overlay line width/height and dismissal；
- startup-only lifecycle gate；
- native 64-byte allocation alignment and header layout。

## Native media probe

真实素材探针：

```text
video: H.264 1280x720 30 FPS
output: rgb0 80x40 at 15 FPS
frames: 45
pixel range: 0-255
non-black channels: 383,362
audio: AAC 44100Hz stereo
output backend: coreaudio
exit: 0
```

CPU 样本：0.30s user + 0.07s system / 5.24s wall，约占一个 CPU core 的 7%，低于 80% 阈值。

## Pi TUI end-to-end

使用 pseudo-terminal 启动真实 Pi 0.81.1：

```bash
PI_TUI_WRITE_LOG=/tmp/pi-video-intro-tui.log \
PI_OFFLINE=1 \
pi --offline --no-extensions -e ./src/index.ts
```

播放 5 秒后向 Overlay 发送 `q`，再正常退出 Pi。结果：

```text
Pi exit code: 0
TUI log bytes: 2,268,555
half-block characters: 59,280
24-bit color sequences: 119,161
alternate-screen enter sequences: 0
playback/config/protocol errors: 0
remaining pi-video-intro-native processes: 0
```

这些序列来自 `PI_TUI_WRITE_LOG`，即 Pi renderer 的最终输出。sidecar stdout 被 Node pipe 捕获并只含 PIV1 binary frames，因此该证据区分了“Pi Overlay 合成”与“mpv 直接接管终端”。

## Natural EOF and Pi recovery

另一次 pseudo-terminal 会话未发送跳过键，完整播放 31.2 秒视频。第 37 秒发送 `EOF_MARKER`，该文本出现在 Pi editor 的 TUI 日志中，证明 Overlay 已因 EOF 自动关闭且正常输入已恢复。

```text
Pi exit code: 0
TUI log bytes: 18,317,943
EOF_MARKER accepted by Pi editor: true
half-block characters: 485,628
24-bit color sequences: 973,136
alternate-screen enter sequences: 0
playback/config/protocol errors: 0
remaining pi-video-intro-native processes: 0
```
