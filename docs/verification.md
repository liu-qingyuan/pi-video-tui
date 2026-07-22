# Verification evidence

验证日期：2026-07-22。

## Automated suites

```text
TypeScript: 6 files, 10 tests passed
Rust: 5 tests passed (protocol, aligned renderer, frame-rate gate, latest-frame output)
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
- native 64-byte allocation alignment and header layout；
- 30→15 FPS alternating emit/skip and low-FPS passthrough；
- slow-pipe latest-frame replacement；
- stdin `EPIPE` handling and exact first Widget size。

## Native media probe

真实素材探针：

```text
video: H.264 1280x720 30.000 FPS
output: rgb0 80x40 at 15 FPS frame budget
frames: 45
pixel range: 0-255
non-black channels: 383,362
audio: AAC 44100Hz stereo
output backend: coreaudio
exit: 0
```

Native 探针 CPU：0.19s user + 0.06s system / 3.65s wall，约占一个 CPU core 的 7%。真实 Pi Overlay 另取 9 个一秒样本：Pi/Node 平均 17.0%、峰值 26.0%；native 平均 3.3%、峰值 12.4%；保守峰值和 38.4%，低于 80% 阈值。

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
TUI log bytes: 3,455,540
half-block characters: 90,480
24-bit color sequences: 181,661
alternate-screen enter sequences: 0
playback/config/protocol errors: 0
remaining pi-video-intro-native processes: 0
```

这些序列来自 `PI_TUI_WRITE_LOG`，即 Pi renderer 的最终输出。sidecar stdout 被 Node pipe 捕获并只含 PIV1 binary frames，因此该证据区分了“Pi Overlay 合成”与“mpv 直接接管终端”。

## Package discovery and failure recovery

使用隔离的 `PI_CODING_AGENT_DIR` 执行 `pi install /Users/liuqingyuan/work/pi-video-intro` 后，不传 `-e` 启动 Pi。package manifest 自动发现扩展并正常渲染视频，退出码 0，错误数 0，残留 sidecar 数 0。

另将约 30 KB tarball 安装到全新 production npm 项目。tarball 中 `target/` 文件数为 0，`postinstall` 从随包 Rust 源码成功生成可执行 sidecar，并链接 `/opt/homebrew/opt/mpv/lib/libmpv.2.dylib`。

随后在隔离用户配置中指定不存在的视频路径。扩展显示 `video is not accessible`，没有启动 sidecar；输入的 `ERROR_MARKER` 进入 Pi editor，证明配置/文件错误不会阻塞会话。

## Natural EOF and Pi recovery

另一次 pseudo-terminal 会话未发送跳过键，完整播放 31.2 秒视频。第 37 秒发送 `EOF_MARKER`，该文本出现在 Pi editor 的 TUI 日志中，证明 Overlay 已因 EOF 自动关闭且正常输入已恢复。

```text
Pi exit code: 0
TUI log bytes: 27,437,597
EOF_MARKER accepted by Pi editor: true
half-block characters: 726,024
24-bit color sequences: 1,456,956
alternate-screen enter sequences: 0
playback/config/protocol errors: 0
remaining pi-video-intro-native processes: 0
```
