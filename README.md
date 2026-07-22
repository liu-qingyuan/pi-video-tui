# pi-video-intro

Pi Coding Agent 启动扩展：使用 Rust sidecar 和 libmpv，在 Pi TUI 输入框正上方的原生 Widget 内播放视频，并由同一个 libmpv 实例输出系统音频。

```text
video file -> libmpv -> CoreAudio
                    -> Software Render API (rgb0)
                    -> PIV1 IPC -> latest frame -> half-block -> Pi aboveEditor Widget
```

当前默认素材：

```text
/Users/liuqingyuan/Downloads/五条悟视频.mp4
```

视频文件不提交到仓库。

## 已实现

- 只监听 `session_start` 的 `startup` 原因；挂载后立即返回，`reload/new/resume/fork` 不重播。
- 使用 `MPV_RENDER_API_TYPE_SW` 直接渲染 `rgb0` framebuffer。
- framebuffer 在 Widget 可用区域内按当前视频的 16:9 比例做最大内接，高度等于 Widget 行数乘二。
- 终端 resize 或 editor 折行/增行时重新 autofit 并水平居中；帧率为 15 FPS。
- 显式启用 mpv `keepaspect=yes` 作为保护，正常 autofit surface 不再产生整像素黑边。
- 读取 libmpv 源 FPS；30→15 时按帧预算一发一丢，用 `SKIP_RENDERING` 消费中间帧，不积压旧帧。
- 音频和视频由一个 libmpv handle 驱动，不使用独立音频定时器。
- Widget 使用 `placement: "aboveEditor"`，始终位于输入框上方且不抢焦点：普通字符和 Enter 继续进入 Pi，只有 Escape 或 Ctrl+C 可跳过；EOF 后自动消失。
- Ghostty 播放期间禁用 DEC 2026 incremental sync，并省略全宽视频行前多余的 `CSI 2K`，规避 Ghostty 1.3.1 的横线/渐进式显示损坏；结束后恢复原 terminal writer。
- shutdown、错误和跳过路径均停止 event/output threads，并释放 render context、mpv handle、pipe 和子进程。
- render thread 只调用 `mpv_render_*`；普通事件与 property 查询在专用 event thread。
- sidecar stdout 只承载 PIV1 二进制消息；独立 output thread 只保留一个 latest-frame slot，从不写终端 ANSI。

## 环境要求

当前已验证环境：Apple Silicon macOS、Pi 0.81.1、Node.js 25、Homebrew mpv 0.41、Rust 1.97。

```bash
brew install mpv rust pkgconf
```

确认 libmpv 和 Software Render API：

```bash
pkg-config --modversion mpv
rg 'MPV_RENDER_API_TYPE_SW' "$(brew --prefix mpv)/include/mpv/render.h"
```

## 构建

```bash
cd /Users/liuqingyuan/work/pi-video-intro
npm install              # postinstall 会构建 native sidecar
npm run build:native     # 可显式重建
npm run verify
```

构建脚本通过 `pkg-config mpv` 查找 libmpv，并在 macOS binary 中写入对应 rpath。也可通过 `MPV_LIB_DIR` 指定 libmpv 目录。

## 运行

不修改 Pi 配置的直接测试：

```bash
cd /Users/liuqingyuan/work/pi-video-intro
pi --no-extensions -e ./src/index.ts
```

作为本地 Pi package 安装：

```bash
pi install /Users/liuqingyuan/work/pi-video-intro
```

重启 Pi 后，扩展会在初始 TUI session 中自动播放。开发时修改扩展后可使用 `/reload`，但 `reload` 明确不会再次自动播放。

## 配置

用户级配置：

```text
~/.pi/agent/pi-video-intro.json
```

受信任项目可覆盖：

```text
<project>/.pi/pi-video-intro.json
```

后加载的层覆盖先加载的层：默认值、用户级 JSON、项目 JSON、环境变量。

```json
{
  "enabled": true,
  "videoPath": "/Users/liuqingyuan/Downloads/五条悟视频.mp4",
  "fps": 15,
  "maxWidth": null,
  "maxRows": null,
  "volume": 100,
  "nativeBinary": "/optional/custom/pi-video-intro-native"
}
```

| 字段 | 范围 | 默认值 |
| --- | --- | --- |
| `enabled` | boolean | `true` |
| `videoPath` | 可读文件路径 | 当前五条悟视频路径 |
| `fps` | 1–60 | `15` |
| `maxWidth` | `null` 或 20–1024 列；可选宽度上限 | `null`（终端可用宽度） |
| `maxRows` | `null` 或 1–512 行；可选高度上限 | `null`（输入区上方可用高度） |
| `volume` | 0–100 | `100` |
| `nativeBinary` | 可执行文件路径或省略 | 自动查找 |

早期配置中的 `minRows` 仍会被接受以便迁移，但响应式 Widget 不再使用该字段。

环境覆盖：

```bash
export PI_VIDEO_INTRO_VIDEO=/path/to/video.mp4
export PI_VIDEO_INTRO_NATIVE=/path/to/pi-video-intro-native
export PI_VIDEO_INTRO_DISABLED=1
```

## 可行性探针

探针默认播放约 30 个输出帧并启用声音：

```bash
npm run probe -- "/Users/liuqingyuan/Downloads/五条悟视频.mp4"
```

无声音探针：

```bash
npm run probe -- --no-audio "/Users/liuqingyuan/Downloads/五条悟视频.mp4"
```

探针验证 PIV1 framing、帧数量、80×40 几何、64 字节 stride 对齐、非黑像素和正常结束。详细本机结果见 [`docs/feasibility.md`](docs/feasibility.md)。

## 开发验证

```bash
npm run check
npm test
npm run test:native
cargo fmt --manifest-path native/Cargo.toml -- --check
cargo clippy --manifest-path native/Cargo.toml --all-targets -- -D warnings
npm pack --dry-run
```

Pi TUI 端到端证据见 [`docs/verification.md`](docs/verification.md)。

## 项目结构

```text
src/
  index.ts                 Pi lifecycle integration
  config.ts                layered validated config
  video-widget.ts          responsive aboveEditor Pi Component
  half-block-renderer.ts   rgb0 to true-color half blocks
  frame-buffer.ts          PIV1 stream parser and latest frame type
  input-controller.ts      video dismissal input
  native-client.ts         sidecar lifecycle and IPC
native/
  src/main.rs              player loop and frame throttling
  src/mpv.rs               libmpv FFI and resource ownership
  src/renderer.rs          aligned rgb0 surface
  src/protocol.rs          PIV1 output and control commands
docs/
  architecture.md          implementation gate diagrams
  feasibility.md           Phase 1 results
  protocol.md              IPC contract
  verification.md          test evidence
```

## 设计资料

- [`docs/architecture.md`](docs/architecture.md)：当前/目标架构、时序、状态和类图。
- [`docs/protocol.md`](docs/protocol.md)：PIV1 binary framing 与 stdin control protocol。
- [`docs/feasibility.md`](docs/feasibility.md)：Homebrew libmpv、framebuffer、音频和 CPU 验证。

## 限制

- 当前只在 Apple Silicon macOS + Homebrew libmpv 上实测。
- npm tarball 包含 native 源码并在 `postinstall` 调用 Cargo，不包含本机 Cargo `target/`；因此源码包安装仍要求 Rust、libmpv 和 pkg-config。发布免工具链的跨平台 npm 包前应增加按平台预编译 binary。
- Software Render API 是 CPU renderer，配置大尺寸或高 FPS 会显著增加 TUI 与 ANSI 成本。

MIT
