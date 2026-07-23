# pi-video-tui

Pi Coding Agent TUI 视频扩展：使用 Rust sidecar 和 libmpv，在输入框正上方的原生 Widget 内播放视频，并由同一个 libmpv 实例输出系统音频。配置视频后，在初始 TUI session 启动时自动播放。

```text
video file -> libmpv -> CoreAudio
                    -> Software Render API (rgb0)
                    -> PIV1 IPC -> latest frame -> half-block -> Pi aboveEditor Widget
```

![100% 与 50% 视频高度对比](docs/images/pi-video-tui-height-comparison.png)

| `maxHeightPercent: 100` | `maxHeightPercent: 50` |
| --- | --- |
| ![100% 沉浸式视频高度](docs/images/pi-video-tui-height-100.png) | ![50% conversation 与视频并存](docs/images/pi-video-tui-height-50.png) |

截图来自真实 Pi Widget、PTY 输出和 libmpv framebuffer；演示媒体由用户本地提供，不随仓库或 npm package 分发。

## 已实现

- 只监听 `session_start` 的 `startup` 原因；挂载后立即返回，`reload/new/resume/fork` 不重播。
- 使用 `MPV_RENDER_API_TYPE_SW` 直接渲染 `rgb0` framebuffer。
- Widget 只提供可用 render box；native Module 使用 libmpv 的 post-filter display size，在 box 内按源视频比例做最大内接。支持横屏、竖屏、方形、超宽屏、非方形像素和常见的 container rotation metadata。
- Widget 把固定 UI 和 estimated editor rows 之外的 layout-available rows 按 `maxHeightPercent` 限制后交给 native；终端 resize 或 editor 折行/增行时重新 autofit 并水平居中，帧率为 15 FPS。
- 显式启用 mpv `keepaspect=yes` 作为保护，正常 autofit surface 不再产生整像素黑边。
- 读取 libmpv 源 FPS；30→15 时按帧预算一发一丢，用 `SKIP_RENDERING` 消费中间帧，不积压旧帧。
- 音频和视频由一个 libmpv handle 驱动，不使用独立音频定时器。
- Widget 使用 `placement: "aboveEditor"`，布局顺序为 `conversation -> video -> editor -> footer`。配置较低高度百分比并留下足够 conversation 空间时，普通流式尾部保持在 viewport 内；Widget 不抢焦点，普通字符和 Enter 继续进入 Pi，只有 Escape 或 Ctrl+C 可跳过，EOF 后自动消失。
- Ghostty 播放期间禁用 DEC 2026 incremental sync，并省略全宽视频行前多余的 `CSI 2K`，规避 Ghostty 1.3.1 的横线/渐进式显示损坏；结束后恢复原 terminal writer。
- shutdown、错误和跳过路径均停止 event/output threads，并释放 render context、mpv handle、pipe 和子进程。
- render loop 只调用 `mpv_render_*` 和 libmpv 明确标注 render-thread-safe 的 `mpv_command_async`；property 查询与 `mpv_wait_event` 在专用 event thread。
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

## 安装

```bash
pi install npm:pi-video-tui
```

Pi 安装 npm package 时会运行 `postinstall` 构建 native sidecar，因此安装机器必须先提供 Rust、libmpv 和 pkg-config。安装后配置 `videoPath` 并重新启动 Pi。

## 从源码构建

```bash
git clone https://github.com/liu-qingyuan/pi-video-tui.git
cd pi-video-tui
npm install              # postinstall 会构建 native sidecar
npm run build:native     # 可显式重建
npm run verify
```

构建脚本通过 `pkg-config mpv` 查找 libmpv，并在 macOS binary 中写入对应 rpath。也可通过 `MPV_LIB_DIR` 指定 libmpv 目录。

## 运行

不修改 Pi 配置的直接测试：

```bash
pi --no-extensions -e ./src/index.ts
```

作为本地 Pi package 安装：

```bash
pi install "$(pwd)"
```

配置 `videoPath` 并重启 Pi 后，扩展会在初始 TUI session 中自动播放。未配置时扩展只显示一条配置提示，不会启动 sidecar。开发时修改扩展后可使用 `/reload`，但 `reload` 明确不会再次自动播放。

## 配置

用户级配置：

```text
~/.pi/agent/pi-video-tui.json
```

受信任项目可覆盖：

```text
<project>/.pi/pi-video-tui.json
```

后加载的层覆盖先加载的层：默认值、用户级 JSON、项目 JSON、环境变量。只读取 canonical `pi-video-tui.json` 配置文件。

```json
{
  "enabled": true,
  "videoPath": "/absolute/path/to/video.mp4",
  "fps": 15,
  "maxWidth": null,
  "maxRows": null,
  "maxHeightPercent": 100,
  "volume": 100,
  "nativeBinary": "/optional/custom/pi-video-tui-native"
}
```

| 字段 | 范围 | 默认值 |
| --- | --- | --- |
| `enabled` | boolean | `true` |
| `videoPath` | 非空、可读的视频文件路径 | 未设置；必须由用户配置 |
| `fps` | 1–60 | `15` |
| `maxWidth` | `null` 或 20–1024 列；可选宽度上限 | `null`（终端可用宽度） |
| `maxRows` | `null` 或 1–512 行；独立绝对高度上限 | `null` |
| `maxHeightPercent` | 1–100；layout-available rows 的最大使用比例 | `100` |
| `volume` | 0–100 | `100` |
| `nativeBinary` | 可执行文件路径或省略 | 自动查找 |

`maxHeightPercent` 是最大 render box 比例，不保证实际媒体占满该高度；native 仍按 aspect-correct geometry 最大内接。需要边播放边查看 conversation 时，推荐从 `50` 开始。较低比例可避免普通 tail-only 流式更新反复重画视频，但 extension 无法保证任意长度 Markdown 回溯永远不触发 Pi core full redraw。

环境覆盖：

```bash
export PI_VIDEO_TUI_VIDEO=/path/to/video.mp4
export PI_VIDEO_TUI_NATIVE=/path/to/pi-video-tui-native
export PI_VIDEO_TUI_DISABLED=1
```

环境覆盖只支持以上三个 canonical `PI_VIDEO_TUI_*` 名称；布局比例只通过 JSON 配置。

## 可行性探针

探针默认播放约 30 个输出帧并启用音频输出链（测试音量为 0）：

```bash
npm run probe -- "/absolute/path/to/video.mp4"
```

无声音探针：

```bash
npm run probe -- --no-audio "/absolute/path/to/video.mp4"
```

探针验证 PIV1 framing、帧数量、80×40 render box 内的自适应几何、64 字节 stride 对齐、非黑像素和正常结束。详细本机结果见 [`docs/verification.md`](docs/verification.md)。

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

## 真实 Pi TUI 验收

仓库命令会在隔离 Pi 配置中启动确定性本地 streaming provider、真实 Pi TUI、当前 extension 和真实 native/libmpv 进程链，并输出机器可判定报告。媒体由调用者显式提供，不提交 fixture：

```bash
npm run acceptance:tui -- \
  --video "/absolute/path/含 空格/video.mp4" \
  --scenario baseline
```

使用 `--scenario all` 独立运行 baseline、terminal resize、editor wrap、自然 EOF、Ctrl+C、Ctrl+D 和 Ghostty writer trace。完整 prerequisites、选项、报告字段、artifact 和权限边界见 [`docs/acceptance.md`](docs/acceptance.md)。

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
  src/renderer.rs          aligned rgb0 surface and native autofit
  src/protocol.rs          PIV1 output and control commands
scripts/acceptance/
  run.ts                   isolated real Pi TUI acceptance command
  scenarios.ts             bounded input/resize scenario plans
  provider.ts              deterministic local SSE provider
  analyzer.ts              ANSI screen and phase analyzer
  report.ts                strict machine-verdict aggregation
  preflight.ts             dependency and media diagnostics
  process-supervisor.ts    helper timeout and PGID fallback cleanup
  widget-observer.ts       transparent Pi Widget lifecycle observer
  pty-driver.py            bounded PTY input/resize process owner
  native-proxy.py          byte-transparent PIV1 observer
docs/
  acceptance.md            real Pi TUI acceptance Interface
  architecture.md          implementation gate diagrams
  feasibility.md           Phase 1 results
  protocol.md              IPC contract
  verification.md          test evidence
```

## 设计资料

- [`docs/acceptance.md`](docs/acceptance.md)：真实 Pi TUI 验收命令、场景、报告与权限边界。
- [`docs/architecture.md`](docs/architecture.md)：初始实现的架构 gate 与固定设计决策。
- [`docs/arbitrary-aspect-design.md`](docs/arbitrary-aspect-design.md)：任意显示比例改造的 8 张当前/目标设计图。
- [`docs/protocol.md`](docs/protocol.md)：PIV1 binary framing 与 stdin control protocol。
- [`docs/feasibility.md`](docs/feasibility.md)：Homebrew libmpv、framebuffer、音频和 CPU 验证。

## 限制

- 当前只在 Apple Silicon macOS + Homebrew libmpv 上实测。
- npm tarball 包含 native 源码并在 `postinstall` 调用 Cargo，不包含本机 Cargo `target/`；因此源码包安装仍要求 Rust、libmpv 和 pkg-config。发布免工具链的跨平台 npm 包前应增加按平台预编译 binary。
- Software Render API 是 CPU renderer，配置大尺寸或高 FPS 会显著增加 TUI 与 ANSI 成本。
- 自动旋转覆盖常见的 container-level 0/90/180/270° metadata；其他旋转角度会明确报错。
- mpv 0.41 的 Software Render backend 对 frame-only H.264 display-orientation SEI 存在上游缺陷：rotation 可能在 event thread 读取前被消费。当前不启动 ffprobe 或第二个媒体解析实例，因此这类少见素材按编码像素方向显示；container display matrix 不受影响。mpv 后续已有对应的 [Software Render 修复](https://github.com/mpv-player/mpv/commit/7a94ec5719f3c09a6056cc6e5297a29c8ba2efdf)。

MIT
