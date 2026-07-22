use pi_video_intro_native::renderer::{Rgb0Surface, SurfaceSize};

#[test]
fn rgb0_surface_aligns_its_pointer_and_every_row_to_64_bytes() {
    let surface = Rgb0Surface::new(81, 7).unwrap();

    assert_eq!(surface.width(), 81);
    assert_eq!(surface.height(), 7);
    assert_eq!(surface.stride(), 384);
    assert_eq!(surface.as_ptr() as usize % 64, 0);
    assert_eq!(surface.bytes().len(), 384 * 7);
}

#[test]
fn surface_size_fits_common_display_aspects_into_terminal_bounds() {
    assert_eq!(fitted(160, 86, 1920, 1080), (152, 86));
    assert_eq!(fitted(160, 86, 640, 480), (114, 86));
    assert_eq!(fitted(160, 86, 360, 640), (48, 86));
    assert_eq!(fitted(160, 86, 2520, 1080), (158, 68));
}

#[test]
fn surface_size_keeps_half_block_height_even_and_rejects_invalid_geometry() {
    assert_eq!(fitted(10, 10, 10_000, 1), (10, 2));
    assert_eq!(fitted(10, 10, 1, 10_000), (1, 10));
    assert!(SurfaceSize::fit(160, 86, 0, 1080).is_err());
    assert!(SurfaceSize::fit(160, 1, 1920, 1080).is_err());
}

fn fitted(max_width: u16, max_height: u16, display_width: u32, display_height: u32) -> (u16, u16) {
    let size = SurfaceSize::fit(max_width, max_height, display_width, display_height).unwrap();
    (size.width(), size.height())
}
