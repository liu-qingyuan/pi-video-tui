use pi_video_intro_native::renderer::FrameRateGate;

#[test]
fn thirty_fps_source_emits_every_other_frame_at_fifteen_fps() {
    let mut gate = FrameRateGate::new(30.0, 15.0).unwrap();
    let decisions: Vec<bool> = (0..8).map(|_| gate.should_emit()).collect();

    assert_eq!(
        decisions,
        [true, false, true, false, true, false, true, false]
    );
}

#[test]
fn source_below_the_output_limit_emits_every_frame() {
    let mut gate = FrameRateGate::new(12.0, 15.0).unwrap();

    assert!((0..20).all(|_| gate.should_emit()));
}
