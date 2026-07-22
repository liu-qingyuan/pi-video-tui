use pi_video_intro_native::mpv::{MpvPlayer, PlayerEvent};
use pi_video_intro_native::protocol::{ControlCommand, ProtocolWriter, parse_control_command};
use pi_video_intro_native::renderer::Rgb0Surface;
use std::env;
use std::error::Error;
use std::io::{self, BufRead, StdoutLock};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug)]
struct Options {
    video_path: PathBuf,
    width: u16,
    height: u16,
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

    let stdout = io::stdout();
    let mut writer = ProtocolWriter::new(stdout.lock());
    match run(options, &mut writer) {
        Ok(reason) => {
            if let Err(error) = writer.send_end(&reason) {
                eprintln!("failed to send end message: {error}");
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            let message = error.to_string();
            eprintln!("pi-video-intro-native: {message}");
            let _ = writer.send_error(&message);
            ExitCode::FAILURE
        }
    }
}

fn run(
    options: Options,
    writer: &mut ProtocolWriter<StdoutLock<'_>>,
) -> Result<String, Box<dyn Error>> {
    let mut surface = Rgb0Surface::new(options.width, options.height)?;
    let mut player = MpvPlayer::new(&options.video_path, options.volume, options.audio_enabled)?;
    writer.send_ready(surface.width(), surface.height())?;

    let controls = spawn_control_reader();
    let output_interval = Duration::from_secs_f64(1.0 / f64::from(options.fps));
    let mut last_output = Instant::now()
        .checked_sub(output_interval)
        .unwrap_or_else(Instant::now);
    let mut sequence = 0_u32;
    let mut emitted_frames = 0_u32;
    let mut file_loaded = false;

    loop {
        while let Ok(command) = controls.try_recv() {
            match command {
                ControlCommand::Stop => return Ok("stopped".to_owned()),
                ControlCommand::Resize { width, height } => {
                    if width != surface.width() || height != surface.height() {
                        surface = Rgb0Surface::new(width, height)?;
                        writer.send_info(&format!("resized={width}x{height}"))?;
                    }
                }
            }
        }

        match player.poll_event(0.005) {
            PlayerEvent::None => {}
            PlayerEvent::FileLoaded => {
                file_loaded = true;
                let diagnostics = player.diagnostics();
                eprintln!("libmpv file loaded: {diagnostics}");
                writer.send_info(&diagnostics)?;
            }
            PlayerEvent::AudioReconfigured => {
                let diagnostics = player.diagnostics();
                eprintln!("libmpv audio configured: {diagnostics}");
                writer.send_info(&diagnostics)?;
            }
            PlayerEvent::End { reason, error } => {
                if error < 0 {
                    return Err(
                        format!("playback ended with {reason}: libmpv error {error}").into(),
                    );
                }
                return Ok(reason.to_owned());
            }
            PlayerEvent::Shutdown => return Ok("shutdown".to_owned()),
        }

        if !player.take_frame_update() {
            continue;
        }

        if file_loaded && last_output.elapsed() >= output_interval {
            player.render_frame(&mut surface)?;
            sequence = sequence.wrapping_add(1);
            writer.send_frame(
                surface.width(),
                surface.height(),
                surface.stride(),
                sequence,
                surface.bytes(),
            )?;
            emitted_frames += 1;
            last_output = Instant::now();

            if options.max_frames == Some(emitted_frames) {
                return Ok("probe-complete".to_owned());
            }
        } else {
            player.skip_frame()?;
        }
    }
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
    if width == 0 || height == 0 {
        return Err("--width and --height must be positive".to_owned());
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
        width,
        height,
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
