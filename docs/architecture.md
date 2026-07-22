# Architecture gate

本工作改变 Pi 扩展边界、native adapter contract、启动时序和播放器状态机，因此 Mermaid gate 判定为需要图。以下 8 张图是在写实现代码前确定的当前与目标设计。

## 架构/调用关系图：当前

```mermaid
flowchart LR
    user["用户"] --> shell["Ghostty shell"]
    shell --> cli["mpv --vo=tct"]
    cli --> audio["系统音频设备"]
    cli --> terminal["全局终端 stdout"]
    pi["Pi TUI"] -. "不能同时安全拥有 stdout" .-> terminal
```

## 架构/调用关系图：目标

```mermaid
flowchart LR
    video["视频文件"] --> mpv["libmpv 播放实例"]
    mpv --> audio["系统音频设备"]
    mpv --> sw["Software Render API rgb0"]
    sw --> sidecar["Rust render thread"]
    sidecar --> slot["单槽 latest frame"]
    slot --> output["Rust output thread"]
    output -->|"PIV1 二进制帧"| client["TypeScript NativeClient"]
    client --> latest["Latest-frame buffer"]
    latest --> renderer["Half-block renderer"]
    renderer --> overlay["Pi TUI Overlay"]
    overlay --> tui["Pi TUI renderer"]
    client -->|"resize / stop"| sidecar
    mpv --> events["Rust event thread"]
```

## 时序图：当前

```mermaid
sequenceDiagram
    actor User as 用户
    participant Shell as Ghostty shell
    participant Mpv as mpv tct
    participant Terminal as 终端
    User->>Shell: 运行 mpv 命令
    Shell->>Mpv: 启动播放器
    Mpv->>Terminal: 接管屏幕、光标和 ANSI 输出
    Mpv-->>User: 播放画面与声音
    Mpv->>Terminal: 恢复终端
```

## 时序图：目标

```mermaid
sequenceDiagram
    participant Pi as Pi runtime
    participant Ext as VideoIntroExtension
    participant UI as Pi Overlay
    participant Client as NativeClient
    participant Native as Rust render thread
    participant Output as Latest-frame output
    participant Events as mpv event thread
    participant Mpv as libmpv
    participant Audio as 系统音频
    Pi->>Ext: session_start reason=startup
    Ext->>UI: custom overlay
    Ext->>Client: start config
    Client->>Native: spawn(video, size, fps)
    Native->>Mpv: create + initialize + render context
    Native->>Events: start event loop
    Mpv->>Audio: 播放音频
    loop 最多 15 FPS
        Mpv-->>Native: render update
        Native->>Output: replace latest rgb0 frame
        Output-->>Client: PIV1 frame
        Client->>Client: 替换 latest frame
        Client-->>UI: requestRender
        UI->>UI: half-block render
    end
    Mpv-->>Native: end-file
    Native-->>Client: end
    Client-->>UI: close
    Ext->>Client: dispose
    Ext-->>Pi: session_start handler 完成
```

## 状态图：当前

```mermaid
stateDiagram-v2
    [*] --> PiIdle: Pi 已启动
    PiIdle --> ExternalPlayback: 用户离开 Pi 执行 mpv
    ExternalPlayback --> TerminalOwnedByMpv: tct 接管全局终端
    TerminalOwnedByMpv --> PiIdle: mpv 退出并恢复终端
    PiIdle --> [*]
```

## 状态图：目标

```mermaid
stateDiagram-v2
    [*] --> Dormant
    Dormant --> Starting: session_start startup 且 TUI 可用
    Dormant --> Skipped: 非 startup、禁用或非 TUI
    Starting --> Playing: sidecar ready
    Starting --> Failed: 配置、spawn 或 libmpv 错误
    Playing --> Resizing: Overlay 尺寸稳定变化
    Resizing --> Playing: 新 framebuffer 生效
    Playing --> Stopping: EOF、跳过或 session shutdown
    Stopping --> Finished: render context、mpv、pipe 已释放
    Failed --> Finished
    Skipped --> [*]
    Finished --> [*]
```

## 类图：当前

```mermaid
classDiagram
    class UserCommand {
        +runMpvTct()
    }
    class MpvCli {
        +decodeVideo()
        +playAudio()
        +writeAnsi()
    }
    class GhosttyTerminal {
        +stdout
        +alternateScreen
    }
    UserCommand --> MpvCli
    MpvCli --> GhosttyTerminal
```

## 类图：目标

```mermaid
classDiagram
    class VideoIntroExtension {
        +onSessionStart(event, context)
        +onSessionShutdown()
    }
    class IntroConfig {
        +videoPath: string
        +fps: number
        +maxWidth: number
        +maxRows: number
        +volume: number
    }
    class VideoOverlay {
        +render(width) string[]
        +handleInput(data)
        +dispose()
    }
    class NativeClient {
        +start()
        +resize(width, height)
        +stop()
        +latestFrame()
    }
    class FrameParser {
        +push(chunk)
    }
    class HalfBlockRenderer {
        +render(frame, cols, rows) string[]
    }
    class NativeSidecar {
        +run(config)
        +handleCommand(command)
    }
    class FrameRateGate {
        +new(sourceFps, targetFps)
        +shouldEmit() bool
    }
    class LatestFrameWriter {
        +sendFrame(frame)
        +finishEnd(reason)
    }
    class MpvEventThread {
        +waitEvent()
        +readProperties()
    }
    class MpvPlayer {
        +initialize()
        +renderRgb0(surface)
        +shutdown()
    }
    VideoIntroExtension --> IntroConfig
    VideoIntroExtension --> VideoOverlay
    VideoOverlay --> NativeClient
    VideoOverlay --> HalfBlockRenderer
    NativeClient --> FrameParser
    NativeClient --> NativeSidecar: stdin/stdout IPC
    NativeSidecar --> FrameRateGate
    NativeSidecar --> LatestFrameWriter
    NativeSidecar --> MpvEventThread
    NativeSidecar --> MpvPlayer
```

## 固定设计决策

1. mpv 是唯一的播放时钟和音频输出者；TypeScript 的刷新节流不控制媒体时间。
2. sidecar 按 libmpv 源 FPS 和配置目标 FPS 维护帧预算；每个更新执行 emit 或 skip，不排队补发。
3. IPC 的 stdout 只承载带长度前缀的 `PIV1` 二进制消息；日志只写 stderr。
4. framebuffer 使用 `rgb0`，每行 stride 向 64 字节对齐，目标高度为 Overlay 行数乘二。
5. 只有 `session_start.reason === "startup"` 才自动播放；`reload/new/resume/fork` 不重复播放。
6. 播放结束后先停止 event thread，再释放 render context、销毁 mpv handle；output thread 最后刷出 END 并退出。
