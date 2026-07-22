use pi_video_intro_native::protocol::{
    HEADER_LEN, MessageHeader, MessageKind, parse_control_command,
};

#[test]
fn frame_header_has_the_documented_piv1_wire_layout() {
    let encoded = MessageHeader::frame(80, 40, 320, 29, 12_800).encode();

    assert_eq!(encoded.len(), HEADER_LEN);
    assert_eq!(&encoded[0..4], b"PIV1");
    assert_eq!(encoded[4], MessageKind::Frame as u8);
    assert_eq!(u16::from_le_bytes(encoded[6..8].try_into().unwrap()), 80);
    assert_eq!(u16::from_le_bytes(encoded[8..10].try_into().unwrap()), 40);
    assert_eq!(u16::from_le_bytes(encoded[10..12].try_into().unwrap()), 320);
    assert_eq!(
        u32::from_le_bytes(encoded[12..16].try_into().unwrap()),
        12_800
    );
    assert_eq!(u32::from_le_bytes(encoded[16..20].try_into().unwrap()), 29);
}

#[test]
fn resize_requires_enough_pixels_for_one_half_block_row() {
    assert!(parse_control_command("resize 80 2").is_ok());
    assert_eq!(
        parse_control_command("resize 80 1").unwrap_err(),
        "resize width must be positive and height must be at least 2"
    );
}
