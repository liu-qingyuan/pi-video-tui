use std::io::{self, Write};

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
            if width == 0 || height == 0 {
                return Err("resize dimensions must be positive".to_owned());
            }
            Ok(ControlCommand::Resize { width, height })
        }
        _ => Err("expected `resize <width> <height>` or `stop`".to_owned()),
    }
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
