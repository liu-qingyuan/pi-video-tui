use pi_video_intro_native::protocol::LatestFrameWriter;
use std::io::{self, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

struct SlowWriter {
    bytes: Arc<Mutex<Vec<u8>>>,
}

impl Write for SlowWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        thread::sleep(Duration::from_millis(2));
        self.bytes.lock().unwrap().extend_from_slice(buffer);
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn slow_output_replaces_pending_frames_instead_of_building_a_backlog() {
    let bytes = Arc::new(Mutex::new(Vec::new()));
    let output = LatestFrameWriter::new(SlowWriter {
        bytes: Arc::clone(&bytes),
    })
    .unwrap();

    output.send_ready(1, 1).unwrap();
    for sequence in 1..=100 {
        output
            .send_frame(1, 1, 4, sequence, &[sequence as u8, 0, 0, 0])
            .unwrap();
    }
    let stats = output.finish_end("eof").unwrap();

    let messages = parse_headers(&bytes.lock().unwrap());
    let frame_sequences: Vec<u32> = messages
        .iter()
        .filter(|message| message.kind == 2)
        .map(|message| message.sequence)
        .collect();

    assert!(stats.dropped_frames > 0);
    assert!(frame_sequences.len() < 100);
    assert_eq!(frame_sequences.last(), Some(&100));
    assert_eq!(messages.last().map(|message| message.kind), Some(3));
}

#[derive(Debug)]
struct Header {
    kind: u8,
    sequence: u32,
}

fn parse_headers(bytes: &[u8]) -> Vec<Header> {
    let mut offset = 0;
    let mut headers = Vec::new();
    while offset < bytes.len() {
        assert_eq!(&bytes[offset..offset + 4], b"PIV1");
        let payload_len =
            u32::from_le_bytes(bytes[offset + 12..offset + 16].try_into().unwrap()) as usize;
        headers.push(Header {
            kind: bytes[offset + 4],
            sequence: u32::from_le_bytes(bytes[offset + 16..offset + 20].try_into().unwrap()),
        });
        offset += 20 + payload_len;
    }
    headers
}
