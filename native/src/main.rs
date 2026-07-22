use pi_video_intro_native::mpv::{MpvPlayer, NextFrameKind, PlayerEvent};
use pi_video_intro_native::protocol::{ControlCommand, LatestFrameWriter, parse_control_command};
use pi_video_intro_native::renderer::{FrameRateGate, Rgb0Surface, SurfaceError, SurfaceSize};
use std::env;
use std::error::Error;
use std::io::{self, BufRead};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

#[derive(Debug)]
struct Options {
    video_path: PathBuf,
    max_width: u16,
    max_height: u16,
    fps: u16,
    volume: u8,
    audio_enabled: bool,
    max_frames: Option<u32>,
}

fn main() -> ExitCode {
    let options = match parse_args(env::args().skip(1)) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}\n\n{}", usage());
            return ExitCode::from(2);
        }
    };

    let writer = match LatestFrameWriter::new(io::stdout()) {
        Ok(writer) => writer,
        Err(error) => {
            eprintln!("failed to start native output thread: {error}");
            return ExitCode::FAILURE;
        }
    };

    match run(options, &writer) {
        Ok(reason) => match writer.finish_end(&reason) {
            Ok(stats) => {
                if stats.dropped_frames > 0 {
                    eprintln!(
                        "native output replaced {} pending frame(s)",
                        stats.dropped_frames
                    );
                }
                ExitCode::SUCCESS
            }
            Err(error) => {
                eprintln!("failed to finish native output: {error}");
                ExitCode::FAILURE
            }
        },
        Err(error) => {
            let message = error.to_string();
            eprintln!("pi-video-intro-native: {message}");
            let _ = writer.finish_error(&message);
            ExitCode::FAILURE
        }
    }
}

fn run(options: Options, writer: &LatestFrameWriter) -> Result<String, Box<dyn Error>> {
    let mut player = MpvPlayer::new(&options.video_path, options.volume, options.audio_enabled)?;
    let mut max_width = options.max_width;
    let mut max_height = options.max_height;
    let mut display_size: Option<(u32, u32)> = None;
    let mut surface: Option<Rgb0Surface> = None;

    let controls = spawn_control_reader();
    let target_fps = f64::from(options.fps);
    let mut frame_rate_gate = FrameRateGate::new(target_fps, target_fps)?;
    let mut sequence = 0_u32;
    let mut emitted_frames = 0_u32;
    let mut file_loaded = false;
    let mut playback_started = false;
    let mut ready_sent = false;

    loop {
        writer.check_error()?;
        while let Ok(command) = controls.try_recv() {
            match command {
                ControlCommand::Stop => return Ok("stopped".to_owned()),
                ControlCommand::Resize { width, height } => {
                    if width == max_width && height == max_height {
                        continue;
                    }
                    max_width = width;
                    max_height = height;
                    if let Some((display_width, display_height)) = display_size {
                        let size = refit_surface(
                            &mut surface,
                            max_width,
                            max_height,
                            display_width,
                            display_height,
                        )?;
                        if let Some(size) = size {
                            writer.send_info(&format!(
                                "resized={}x{}",
                                size.width(),
                                size.height()
                            ))?;
                        }
                    }
                }
            }
        }

        while let Some(event) = player.poll_event() {
            match event {
                PlayerEvent::FileLoaded {
                    source_fps,
                    has_video,
                    diagnostics,
                } => {
                    if !has_video {
                        return Err("media has no playable video track".into());
                    }
                    file_loaded = true;
                    frame_rate_gate =
                        FrameRateGate::new(source_fps.unwrap_or(target_fps), target_fps)?;
                    eprintln!("libmpv file loaded: {diagnostics}");
                    writer.send_info(&diagnostics)?;
                }
                PlayerEvent::VideoReconfigured {
                    display_width,
                    display_height,
                    diagnostics,
                } => {
                    if !file_loaded {
                        continue;
                    }
                    let (Some(display_width), Some(display_height)) =
                        (display_width, display_height)
                    else {
                        continue;
                    };
                    display_size = Some((display_width, display_height));
                    if let Some(size) = refit_surface(
                        &mut surface,
                        max_width,
                        max_height,
                        display_width,
                        display_height,
                    )? {
                        writer.send_info(&format!(
                            "reconfigured={}x{}",
                            size.width(),
                            size.height()
                        ))?;
                    }
                    if !playback_started {
                        player.start_playback()?;
                        playback_started = true;
                    }
                    eprintln!("libmpv video configured: {diagnostics}");
                    writer.send_info(&diagnostics)?;
                }
                PlayerEvent::AudioReconfigured { diagnostics } => {
                    eprintln!("libmpv audio configured: {diagnostics}");
                    writer.send_info(&diagnostics)?;
                }
                PlayerEvent::End { reason, error } => {
                    if error < 0 {
                        return Err(
                            format!("playback ended with {reason}: libmpv error {error}").into(),
                        );
                    }
                    if emitted_frames == 0 {
                        return Err(format!(
                            "playback ended with {reason} before the first video frame"
                        )
                        .into());
                    }
                    return Ok(reason.to_owned());
                }
                PlayerEvent::Failure { message } => return Err(message.into()),
                PlayerEvent::Shutdown if emitted_frames == 0 => {
                    return Err("libmpv shut down before the first video frame".into());
                }
                PlayerEvent::Shutdown => return Ok("shutdown".to_owned()),
            }
        }

        if !file_loaded || surface.is_none() {
            thread::sleep(Duration::from_millis(5));
            continue;
        }
        if !player.wait_for_frame_update(Duration::from_millis(5)) {
            continue;
        }
        let frame_kind = player.next_frame_kind()?;
        if frame_kind == NextFrameKind::Unavailable {
            continue;
        }
        if ready_sent && frame_kind != NextFrameKind::New {
            player.skip_frame()?;
            continue;
        }

        if file_loaded
            && let Some(surface) = surface.as_mut()
            && frame_rate_gate.should_emit()
        {
            player.render_frame(surface)?;
            if !ready_sent {
                writer.send_ready(surface.width(), surface.height())?;
                ready_sent = true;
            }
            sequence = sequence.wrapping_add(1);
            writer.send_frame(
                surface.width(),
                surface.height(),
                surface.stride(),
                sequence,
                surface.bytes(),
            )?;
            emitted_frames += 1;

            if options.max_frames == Some(emitted_frames) {
                return Ok("probe-complete".to_owned());
            }
        } else {
            player.skip_frame()?;
        }
    }
}

fn refit_surface(
    surface: &mut Option<Rgb0Surface>,
    max_width: u16,
    max_height: u16,
    display_width: u32,
    display_height: u32,
) -> Result<Option<SurfaceSize>, SurfaceError> {
    let size = SurfaceSize::fit(max_width, max_height, display_width, display_height)?;
    let unchanged = surface.as_ref().is_some_and(|current| {
        current.width() == size.width() && current.height() == size.height()
    });
    if unchanged {
        return Ok(None);
    }

    *surface = Some(Rgb0Surface::new(size.width(), size.height())?);
    Ok(Some(size))
}

fn spawn_control_reader() -> Receiver<ControlCommand> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let stdin = io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else {
                break;
            };
            match parse_control_command(&line) {
                Ok(command) => {
                    if sender.send(command).is_err() {
                        break;
                    }
                }
                Err(error) => eprintln!("ignoring invalid control command: {error}"),
            }
        }
    });
    receiver
}

fn parse_args(args: impl Iterator<Item = String>) -> Result<Options, String> {
    let mut video_path = None;
    let mut width = 80_u16;
    let mut height = 40_u16;
    let mut fps = 15_u16;
    let mut volume = 100_u8;
    let mut audio_enabled = true;
    let mut max_frames = None;
    let mut args = args.peekable();

    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--video" => video_path = Some(PathBuf::from(next_value(&mut args, "--video")?)),
            "--width" => width = parse_value(&mut args, "--width")?,
            "--height" => height = parse_value(&mut args, "--height")?,
            "--fps" => fps = parse_value(&mut args, "--fps")?,
            "--volume" => volume = parse_value(&mut args, "--volume")?,
            "--max-frames" => max_frames = Some(parse_value(&mut args, "--max-frames")?),
            "--no-audio" => audio_enabled = false,
            "--help" | "-h" => return Err(usage().to_owned()),
            _ => return Err(format!("unknown argument: {argument}")),
        }
    }

    let video_path = video_path.ok_or_else(|| "--video is required".to_owned())?;
    if !video_path.is_file() {
        return Err(format!(
            "video file does not exist: {}",
            video_path.display()
        ));
    }
    if width == 0 || height < 2 {
        return Err("--width must be positive and --height must be at least 2".to_owned());
    }
    if !(1..=60).contains(&fps) {
        return Err("--fps must be between 1 and 60".to_owned());
    }
    if volume > 100 {
        return Err("--volume must be between 0 and 100".to_owned());
    }
    if max_frames == Some(0) {
        return Err("--max-frames must be positive".to_owned());
    }

    Ok(Options {
        video_path,
        max_width: width,
        max_height: height,
        fps,
        volume,
        audio_enabled,
        max_frames,
    })
}

fn next_value(args: &mut impl Iterator<Item = String>, option: &str) -> Result<String, String> {
    args.next()
        .ok_or_else(|| format!("{option} requires a value"))
}

fn parse_value<T: std::str::FromStr>(
    args: &mut impl Iterator<Item = String>,
    option: &str,
) -> Result<T, String> {
    next_value(args, option)?
        .parse::<T>()
        .map_err(|_| format!("{option} has an invalid value"))
}

fn usage() -> &'static str {
    "Usage: pi-video-intro-native --video <path> [--width 80] [--height 40] [--fps 15] [--volume 100] [--no-audio] [--max-frames N]"
}
