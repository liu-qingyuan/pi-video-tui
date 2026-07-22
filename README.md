# pi-video-intro

一个 Pi Coding Agent 扩展：Pi 启动时，通过 Rust sidecar 和 libmpv 在真正的 Pi TUI Overlay 内播放视频，同时由同一个 libmpv 实例输出系统音频。

## 目标链路

```text
video file -> libmpv -> Software Render API (rgb0) -> sidecar IPC
           -> system audio                         -> Pi half-block overlay
```

设计约束：

- 不让 mpv 或 sidecar 写入 Pi 的终端 stdout。
- 不使用 Ghostty Split、tmux Pane、独立窗口或 alternate screen。
- 音频和视频都由同一个 libmpv 播放实例驱动。
- Overlay 只消费最新帧；渲染落后时丢弃旧帧。
- 默认目标为 15 FPS、最多 80 列和 20 行。

## 当前测试素材

默认视频路径：

```text
/Users/liuqingyuan/Downloads/五条悟视频.mp4
```

视频不会提交到仓库。路径、帧率、尺寸和音量可通过配置覆盖。

## 开发命令

```bash
npm install
npm run build:native
npm run verify
npm run probe -- "/Users/liuqingyuan/Downloads/五条悟视频.mp4"
pi --no-extensions -e ./src/index.ts
```

完整安装、配置、协议和验证结果将在实现完成后记录于本 README 和 `docs/`。

## 架构

实现前的 Mermaid gate 和目标设计见 [`docs/architecture.md`](docs/architecture.md)，本机可行性记录见 `docs/feasibility.md`。
