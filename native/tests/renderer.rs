use pi_video_intro_native::renderer::Rgb0Surface;

#[test]
fn rgb0_surface_aligns_its_pointer_and_every_row_to_64_bytes() {
    let surface = Rgb0Surface::new(81, 7).unwrap();

    assert_eq!(surface.width(), 81);
    assert_eq!(surface.height(), 7);
    assert_eq!(surface.stride(), 384);
    assert_eq!(surface.as_ptr() as usize % 64, 0);
    assert_eq!(surface.bytes().len(), 384 * 7);
}
