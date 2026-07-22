# PIV1 IPC protocol

sidecar 的 stdout 只发送 PIV1 binary messages，stderr 只发送诊断日志。TypeScript 到 sidecar 的控制命令使用 stdin 文本行。两个方向互不混用。

## Binary header

每条 stdout message 由固定 20-byte little-endian header 和可选 payload 组成。

| Offset | Size | Type | Meaning |
| --- | ---: | --- | --- |
| 0 | 4 | ASCII | magic `PIV1` |
| 4 | 1 | u8 | message kind |
| 5 | 1 | u8 | flags，当前为 0 |
| 6 | 2 | u16 LE | framebuffer width |
| 8 | 2 | u16 LE | framebuffer height |
| 10 | 2 | u16 LE | framebuffer stride |
| 12 | 4 | u32 LE | payload length |
| 16 | 4 | u32 LE | frame sequence |

message kinds：

| Value | Name | Payload |
| ---: | --- | --- |
| 1 | READY | empty；header 带初始 width/height |
| 2 | FRAME | `stride × height` bytes 的 `rgb0` surface |
| 3 | END | UTF-8 reason |
| 4 | ERROR | UTF-8 error message |
| 5 | INFO | UTF-8 diagnostics |

FRAME 的每个像素为四字节 `R G B unused`。每一行从 `payload + y × stride` 开始；renderer 只读取前 `width × 4` 字节。stride 和 surface pointer 在 native 端均按 64 字节对齐。

Node stream chunk 与 PIV1 message 没有一一对应关系。`NativeFrameParser` 支持 header/payload 被任意拆分，也支持一个 chunk 内包含多条消息。`NativeClient` 在一个 chunk 出现多帧时只发布最后一帧。

native render thread 不直接写 pipe。独立 output thread 最多持有一个正在写的 frame 和一个可替换的 `latest_frame` slot；pipe 变慢时，新帧覆盖该 slot。因而跨 chunk 也不会形成无界旧帧队列，END 始终排在最后一个 latest frame 之后。

## Control lines

stdin 接受 LF 结尾命令：

```text
resize <width> <height>
stop
```

首次尺寸来自 Pi `Component.render(width)` 的真实 Widget 宽度以及当前终端可用行数。终端 resize 或标准 editor 的可见折行数变化后，`VideoWidget` 在可用区域内重新计算 16:9 autofit surface；重复尺寸在 `VideoWidget`、NativeClient 和 Rust loop 三处均会被去重。`stop` 使播放循环结束；`MpvPlayer` 依次停止 event thread、释放 render context、销毁 mpv handle，output thread 随后刷出 END 并退出。

## Limits

- TypeScript parser 最大 payload：8 MiB。
- native surface 最大单边：1024 pixels。
- extension 默认在终端宽度和 editor 上方可用高度内做 16:9 最大内接；可选 cap 最大为 1024 columns、512 rows（即 1024 pixels 高）。
- 未知 kind、错误 magic、错误 stride 或 geometry mismatch 均为 protocol error，播放立即停止。
