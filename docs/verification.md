# Verification evidence

验证日期：2026-07-22。

## Automated suites

```text
TypeScript: 8 files, 19 tests passed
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
- config layering, legacy `minRows` migration, and validation；
- latest-frame replacement and resize deduplication；
- capped 16:9 autofit Widget geometry, terminal resize, and dismissal；
- startup-only lifecycle gate；
- native 64-byte allocation alignment and header layout；
- 30→15 FPS alternating emit/skip and low-FPS passthrough；
- slow-pipe latest-frame replacement；
- stdin `EPIPE` handling and exact first Widget size；
- Escape/Ctrl+C-only dismissal and character-key passthrough；
- `aboveEditor` Widget placement, multiline editor sizing, Ghostty output workaround, immediate handler completion, keyed cleanup, and shutdown/config-load race。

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

Native 探针 CPU：0.19s user + 0.06s system / 3.65s wall，约占一个 CPU core 的 7%。此前的大面积压力测试在 160×50 终端取 8 个一秒样本：Pi/Node + native 平均 16.1%、峰值 22.1%；在 240×70 终端取 5 个样本：平均 29.4%、峰值 31.6%。两组均低于 80% 阈值。

## Pi TUI end-to-end

使用 pseudo-terminal 启动真实 Pi 0.81.1：

```bash
PI_TUI_WRITE_LOG=/tmp/pi-video-intro-tui.log \
PI_OFFLINE=1 \
pi --offline --no-extensions -e ./src/index.ts
```

视频播放期间向 Pi 输入 `qINPUT_KEPT`，画面继续播放；随后按 Ctrl+C 关闭视频并追加 `_AFTER`。最终 editor 中 `qINPUT_KEPT_AFTER` 完整可见，证明 `q` 不会跳过，且播放 listener 消费 Ctrl+C 时不会清空 Pi 输入。结果：

```text
Pi exit code: 0
TUI log bytes: 7,744,799
qINPUT_KEPT visible during playback: true
video active after q: true
qINPUT_KEPT_AFTER preserved after Ctrl+C: true
video removed after Ctrl+C: true
half-block characters: 201,840
24-bit color sequences: 404,683
alternate-screen enter sequences: 0
playback/config/protocol errors: 0
remaining pi-video-intro-native processes: 0
```

另在视频播放中对空 editor 发送 Ctrl+D，Pi 通过 `session_shutdown` 正常退出且 sidecar 已释放。播放期间提交 `/reload` 也会移除旧 Widget 并将 sidecar 降到 0；新 session 的 reason 为 `reload`，不会重复播放。

位置与 resize 另用固定尺寸 pseudo-terminal 验证：120×40 时视频为 117×33，居中在第 2–118 列、editor 输入占第 37 行；窗口改为 160×50 后，视频自动变为 152×43，居中在第 5–156 列、editor 输入占第 47 行。两次视频末行都严格位于 editor 上方。在 120×40 中把 editor 从 1 行扩展到 10 行时，视频从 33 行自动缩到 24 行，`line-1` 到 `line-10` 均可见。

对 `117×66`、`152×86`、`85×48`、`160×90` 四组 framebuffer 各检查 30 帧，四组均没有整像素黑边。另检查完整源视频的 468 帧及 8 个 libmpv 时间分段共 480 帧，均没有孤立黑横线，确认故障发生在 framebuffer 之后。

Ghostty 1.3.1 的 DEC 2026 incremental-update 压力循环并行播放 8 个时间分段，每段抓取 70 个彩色 TUI 快照。修复前检测到 6 条内部黑横线；视频期间移除 sync 标记及视频行前冗余 `CSI 2K` 后为 0。该行为与 Ghostty 已知的 [DEC 2026 incremental rendering corruption](https://github.com/ghostty-org/ghostty/discussions/11002) 一致。

这些序列来自 Pi renderer 的最终输出。sidecar stdout 被 Node pipe 捕获并只含 PIV1 binary frames，因此该证据区分了“Pi Widget 合成”与“mpv 直接接管终端”。

## Package discovery and failure recovery

使用隔离的 `PI_CODING_AGENT_DIR` 执行 `pi install /Users/liuqingyuan/work/pi-video-intro` 后，不传 `-e` 启动 Pi。package manifest 自动发现扩展并正常渲染视频，退出码 0，错误数 0，残留 sidecar 数 0。

另将约 30 KB tarball 安装到全新 production npm 项目。tarball 中 `target/` 文件数为 0，`postinstall` 从随包 Rust 源码成功生成可执行 sidecar，并链接 `/opt/homebrew/opt/mpv/lib/libmpv.2.dylib`。

随后在隔离用户配置中指定不存在的视频路径。扩展显示 `video is not accessible`，没有启动 sidecar；输入的 `ERROR_MARKER` 进入 Pi editor，证明配置/文件错误不会阻塞会话。

## Natural EOF and Pi recovery

另一次 pseudo-terminal 会话未发送跳过键，完整播放 31.2 秒视频。第 29 秒画面仍存在，第 34 秒 Widget 已自动移除；随后 `EOF_WIDGET_MARKER` 正常进入 Pi editor。会话退出码为 0，且没有 alternate-screen 序列、播放错误或残留 sidecar。

```text
Pi exit code: 0
TUI log bytes: 69,828,100
video active at 29 seconds: true
video removed at 34 seconds: true
EOF_WIDGET_MARKER accepted by Pi editor: true
half-block characters: 1,843,800
alternate-screen enter sequences: 0
playback/config/protocol errors: 0
remaining pi-video-intro-native processes: 0
```
