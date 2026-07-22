use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

pub const HEADER_LEN: usize = 20;
const MAGIC: &[u8; 4] = b"PIV1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum MessageKind {
    Ready = 1,
    Frame = 2,
    End = 3,
    Error = 4,
    Info = 5,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MessageHeader {
    kind: MessageKind,
    flags: u8,
    width: u16,
    height: u16,
    stride: u16,
    payload_len: u32,
    sequence: u32,
}

impl MessageHeader {
    pub fn frame(width: u16, height: u16, stride: u16, sequence: u32, payload_len: u32) -> Self {
        Self::new(
            MessageKind::Frame,
            width,
            height,
            stride,
            sequence,
            payload_len,
        )
    }

    fn new(
        kind: MessageKind,
        width: u16,
        height: u16,
        stride: u16,
        sequence: u32,
        payload_len: u32,
    ) -> Self {
        Self {
            kind,
            flags: 0,
            width,
            height,
            stride,
            payload_len,
            sequence,
        }
    }

    pub fn encode(self) -> [u8; HEADER_LEN] {
        let mut bytes = [0_u8; HEADER_LEN];
        bytes[0..4].copy_from_slice(MAGIC);
        bytes[4] = self.kind as u8;
        bytes[5] = self.flags;
        bytes[6..8].copy_from_slice(&self.width.to_le_bytes());
        bytes[8..10].copy_from_slice(&self.height.to_le_bytes());
        bytes[10..12].copy_from_slice(&self.stride.to_le_bytes());
        bytes[12..16].copy_from_slice(&self.payload_len.to_le_bytes());
        bytes[16..20].copy_from_slice(&self.sequence.to_le_bytes());
        bytes
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ControlCommand {
    Resize { width: u16, height: u16 },
    Stop,
}

pub fn parse_control_command(line: &str) -> Result<ControlCommand, String> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    match fields.as_slice() {
        ["stop"] => Ok(ControlCommand::Stop),
        ["resize", width, height] => {
            let width = width
                .parse::<u16>()
                .map_err(|_| "resize width must be an unsigned integer".to_owned())?;
            let height = height
                .parse::<u16>()
                .map_err(|_| "resize height must be an unsigned integer".to_owned())?;
            if width == 0 || height < 2 {
                return Err(
                    "resize width must be positive and height must be at least 2".to_owned(),
                );
            }
            Ok(ControlCommand::Resize { width, height })
        }
        _ => Err("expected `resize <width> <height>` or `stop`".to_owned()),
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct OutputStats {
    pub dropped_frames: u64,
}

pub struct LatestFrameWriter {
    shared: Arc<SharedOutput>,
    worker: Option<JoinHandle<()>>,
}

struct SharedOutput {
    state: Mutex<OutputState>,
    changed: Condvar,
}

#[derive(Default)]
struct OutputState {
    controls: VecDeque<OutputMessage>,
    latest_frame: Option<FrameMessage>,
    terminal: Option<OutputMessage>,
    closing: bool,
    dropped_frames: u64,
    failure: Option<OutputFailure>,
}

struct FrameMessage {
    width: u16,
    height: u16,
    stride: u16,
    sequence: u32,
    pixels: Vec<u8>,
}

enum OutputMessage {
    Ready { width: u16, height: u16 },
    Text { kind: MessageKind, text: String },
}

#[derive(Clone)]
struct OutputFailure {
    kind: io::ErrorKind,
    message: String,
}

impl LatestFrameWriter {
    pub fn new<W>(output: W) -> io::Result<Self>
    where
        W: Write + Send + 'static,
    {
        let shared = Arc::new(SharedOutput {
            state: Mutex::new(OutputState::default()),
            changed: Condvar::new(),
        });
        let worker_shared = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("pi-video-intro-output".to_owned())
            .spawn(move || output_loop(ProtocolWriter::new(output), worker_shared))?;
        Ok(Self {
            shared,
            worker: Some(worker),
        })
    }

    pub fn send_ready(&self, width: u16, height: u16) -> io::Result<()> {
        self.enqueue_control(OutputMessage::Ready { width, height })
    }

    pub fn send_info(&self, message: &str) -> io::Result<()> {
        self.enqueue_control(OutputMessage::Text {
            kind: MessageKind::Info,
            text: message.to_owned(),
        })
    }

    pub fn send_frame(
        &self,
        width: u16,
        height: u16,
        stride: u16,
        sequence: u32,
        pixels: &[u8],
    ) -> io::Result<()> {
        let mut state = self.lock_state()?;
        check_output_state(&state)?;
        if state
            .latest_frame
            .replace(FrameMessage {
                width,
                height,
                stride,
                sequence,
                pixels: pixels.to_vec(),
            })
            .is_some()
        {
            state.dropped_frames += 1;
        }
        self.shared.changed.notify_one();
        Ok(())
    }

    pub fn check_error(&self) -> io::Result<()> {
        let state = self.lock_state()?;
        check_output_state(&state)
    }

    pub fn finish_end(self, reason: &str) -> io::Result<OutputStats> {
        self.finish(MessageKind::End, reason, false)
    }

    pub fn finish_error(self, message: &str) -> io::Result<OutputStats> {
        self.finish(MessageKind::Error, message, true)
    }

    fn enqueue_control(&self, message: OutputMessage) -> io::Result<()> {
        let mut state = self.lock_state()?;
        check_output_state(&state)?;
        state.controls.push_back(message);
        self.shared.changed.notify_one();
        Ok(())
    }

    fn finish(
        mut self,
        kind: MessageKind,
        text: &str,
        discard_latest_frame: bool,
    ) -> io::Result<OutputStats> {
        {
            let mut state = self.lock_state()?;
            if discard_latest_frame {
                state.latest_frame = None;
            }
            if state.failure.is_none() {
                state.terminal = Some(OutputMessage::Text {
                    kind,
                    text: text.to_owned(),
                });
            }
            state.closing = true;
            self.shared.changed.notify_all();
        }

        if let Some(worker) = self.worker.take() {
            worker
                .join()
                .map_err(|_| io::Error::other("native output thread panicked"))?;
        }

        let state = self.lock_state()?;
        check_output_failure(&state)?;
        Ok(OutputStats {
            dropped_frames: state.dropped_frames,
        })
    }

    fn lock_state(&self) -> io::Result<MutexGuard<'_, OutputState>> {
        self.shared
            .state
            .lock()
            .map_err(|_| io::Error::other("native output state was poisoned"))
    }
}

impl Drop for LatestFrameWriter {
    fn drop(&mut self) {
        if self.worker.is_none() {
            return;
        }
        if let Ok(mut state) = self.shared.state.lock() {
            state.controls.clear();
            state.latest_frame = None;
            state.terminal = None;
            state.closing = true;
            self.shared.changed.notify_all();
        }
        self.worker.take();
    }
}

fn output_loop<W: Write>(mut writer: ProtocolWriter<W>, shared: Arc<SharedOutput>) {
    loop {
        let message = {
            let mut state = match shared.state.lock() {
                Ok(state) => state,
                Err(_) => return,
            };
            loop {
                if state.failure.is_some() {
                    return;
                }
                if let Some(control) = state.controls.pop_front() {
                    break Some(OutputWork::Control(control));
                }
                if let Some(frame) = state.latest_frame.take() {
                    break Some(OutputWork::Frame(frame));
                }
                if let Some(terminal) = state.terminal.take() {
                    break Some(OutputWork::Control(terminal));
                }
                if state.closing {
                    break None;
                }
                state = match shared.changed.wait(state) {
                    Ok(state) => state,
                    Err(_) => return,
                };
            }
        };

        let Some(message) = message else {
            return;
        };
        if let Err(error) = write_output_work(&mut writer, message) {
            if let Ok(mut state) = shared.state.lock() {
                state.failure = Some(OutputFailure {
                    kind: error.kind(),
                    message: error.to_string(),
                });
                state.controls.clear();
                state.latest_frame = None;
                state.terminal = None;
                state.closing = true;
                shared.changed.notify_all();
            }
            return;
        }
    }
}

enum OutputWork {
    Control(OutputMessage),
    Frame(FrameMessage),
}

fn write_output_work<W: Write>(writer: &mut ProtocolWriter<W>, work: OutputWork) -> io::Result<()> {
    match work {
        OutputWork::Control(OutputMessage::Ready { width, height }) => {
            writer.send_ready(width, height)
        }
        OutputWork::Control(OutputMessage::Text { kind, text }) => match kind {
            MessageKind::End => writer.send_end(&text),
            MessageKind::Error => writer.send_error(&text),
            MessageKind::Info => writer.send_info(&text),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid queued text message kind",
            )),
        },
        OutputWork::Frame(frame) => writer.send_frame(
            frame.width,
            frame.height,
            frame.stride,
            frame.sequence,
            &frame.pixels,
        ),
    }
}

fn check_output_failure(state: &OutputState) -> io::Result<()> {
    if let Some(failure) = &state.failure {
        return Err(io::Error::new(failure.kind, failure.message.clone()));
    }
    Ok(())
}

fn check_output_state(state: &OutputState) -> io::Result<()> {
    check_output_failure(state)?;
    if state.closing {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "native output is closing",
        ));
    }
    Ok(())
}

pub struct ProtocolWriter<W: Write> {
    output: W,
}

impl<W: Write> ProtocolWriter<W> {
    pub fn new(output: W) -> Self {
        Self { output }
    }

    pub fn send_ready(&mut self, width: u16, height: u16) -> io::Result<()> {
        self.write_message(
            MessageHeader::new(MessageKind::Ready, width, height, 0, 0, 0),
            &[],
        )
    }

    pub fn send_frame(
        &mut self,
        width: u16,
        height: u16,
        stride: u16,
        sequence: u32,
        pixels: &[u8],
    ) -> io::Result<()> {
        let payload_len = u32::try_from(pixels.len()).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "frame payload is too large")
        })?;
        self.write_message(
            MessageHeader::frame(width, height, stride, sequence, payload_len),
            pixels,
        )
    }

    pub fn send_end(&mut self, reason: &str) -> io::Result<()> {
        self.send_text(MessageKind::End, reason)
    }

    pub fn send_error(&mut self, message: &str) -> io::Result<()> {
        self.send_text(MessageKind::Error, message)
    }

    pub fn send_info(&mut self, message: &str) -> io::Result<()> {
        self.send_text(MessageKind::Info, message)
    }

    fn send_text(&mut self, kind: MessageKind, text: &str) -> io::Result<()> {
        let payload = text.as_bytes();
        let payload_len = u32::try_from(payload.len()).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "text payload is too large")
        })?;
        self.write_message(MessageHeader::new(kind, 0, 0, 0, 0, payload_len), payload)
    }

    fn write_message(&mut self, header: MessageHeader, payload: &[u8]) -> io::Result<()> {
        self.output.write_all(&header.encode())?;
        self.output.write_all(payload)?;
        self.output.flush()
    }
}
