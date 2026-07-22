use crate::renderer::Rgb0Surface;
use std::error::Error;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::fmt::{Display, Formatter};
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MPV_EVENT_NONE: c_int = 0;
const MPV_EVENT_SHUTDOWN: c_int = 1;
const MPV_EVENT_COMMAND_REPLY: c_int = 5;
const MPV_EVENT_END_FILE: c_int = 7;
const MPV_EVENT_FILE_LOADED: c_int = 8;
const MPV_EVENT_VIDEO_RECONFIG: c_int = 17;
const MPV_EVENT_AUDIO_RECONFIG: c_int = 18;

const MPV_FORMAT_INT64: c_int = 4;

const COMMAND_LOAD_FILE: u64 = 1;
const COMMAND_ROTATE: u64 = 2;
const COMMAND_START_PLAYBACK: u64 = 3;

const MPV_RENDER_PARAM_INVALID: c_int = 0;
const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
const MPV_RENDER_PARAM_NEXT_FRAME_INFO: c_int = 11;
const MPV_RENDER_PARAM_SKIP_RENDERING: c_int = 13;
const MPV_RENDER_PARAM_SW_SIZE: c_int = 17;
const MPV_RENDER_PARAM_SW_FORMAT: c_int = 18;
const MPV_RENDER_PARAM_SW_STRIDE: c_int = 19;
const MPV_RENDER_PARAM_SW_POINTER: c_int = 20;
const MPV_RENDER_UPDATE_FRAME: u64 = 1;
const MPV_RENDER_FRAME_INFO_PRESENT: u64 = 1;
const MPV_RENDER_FRAME_INFO_REDRAW: u64 = 1 << 1;
const MPV_RENDER_FRAME_INFO_REPEAT: u64 = 1 << 2;

#[repr(C)]
struct MpvHandle {
    _private: [u8; 0],
}

#[repr(C)]
struct MpvRenderContext {
    _private: [u8; 0],
}

#[repr(C)]
struct MpvRenderParam {
    kind: c_int,
    data: *mut c_void,
}

#[repr(C)]
struct MpvEvent {
    event_id: c_int,
    error: c_int,
    reply_userdata: u64,
    data: *mut c_void,
}

#[repr(C)]
struct MpvEventEndFile {
    reason: c_int,
    error: c_int,
    playlist_entry_id: i64,
    playlist_insert_id: i64,
    playlist_insert_num_entries: c_int,
}

#[repr(C)]
struct MpvRenderFrameInfo {
    flags: u64,
    target_time: i64,
}

type RenderUpdateCallback = Option<unsafe extern "C" fn(*mut c_void)>;

#[link(name = "mpv")]
unsafe extern "C" {
    fn mpv_create() -> *mut MpvHandle;
    fn mpv_initialize(handle: *mut MpvHandle) -> c_int;
    fn mpv_terminate_destroy(handle: *mut MpvHandle);
    fn mpv_set_option_string(
        handle: *mut MpvHandle,
        name: *const c_char,
        value: *const c_char,
    ) -> c_int;
    fn mpv_command_async(
        handle: *mut MpvHandle,
        reply_userdata: u64,
        args: *const *const c_char,
    ) -> c_int;
    fn mpv_wait_event(handle: *mut MpvHandle, timeout: f64) -> *const MpvEvent;
    fn mpv_wakeup(handle: *mut MpvHandle);
    fn mpv_get_property(
        handle: *mut MpvHandle,
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    ) -> c_int;
    fn mpv_get_property_string(handle: *mut MpvHandle, name: *const c_char) -> *mut c_char;
    fn mpv_free(data: *mut c_void);
    fn mpv_error_string(error: c_int) -> *const c_char;

    fn mpv_render_context_create(
        context: *mut *mut MpvRenderContext,
        handle: *mut MpvHandle,
        params: *mut MpvRenderParam,
    ) -> c_int;
    fn mpv_render_context_set_update_callback(
        context: *mut MpvRenderContext,
        callback: RenderUpdateCallback,
        callback_context: *mut c_void,
    );
    fn mpv_render_context_update(context: *mut MpvRenderContext) -> u64;
    fn mpv_render_context_get_info(context: *mut MpvRenderContext, param: MpvRenderParam) -> c_int;
    fn mpv_render_context_render(
        context: *mut MpvRenderContext,
        params: *mut MpvRenderParam,
    ) -> c_int;
    fn mpv_render_context_free(context: *mut MpvRenderContext);
}

#[derive(Debug)]
pub struct MpvError(String);

impl Display for MpvError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Error for MpvError {}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NextFrameKind {
    New,
    RedrawOrRepeat,
    Unavailable,
}

#[derive(Debug)]
pub enum PlayerEvent {
    FileLoaded {
        source_fps: Option<f64>,
        has_video: bool,
        diagnostics: String,
    },
    VideoReconfigured {
        display_width: Option<u32>,
        display_height: Option<u32>,
        diagnostics: String,
    },
    AudioReconfigured {
        diagnostics: String,
    },
    End {
        reason: &'static str,
        error: c_int,
    },
    Failure {
        message: String,
    },
    Shutdown,
}

struct RenderUpdateSignal {
    pending: AtomicBool,
    mutex: Mutex<()>,
    changed: Condvar,
}

struct SendMpvHandle(*mut MpvHandle);

// libmpv permits different threads to use one handle concurrently; only
// mpv_wait_event itself must have a single caller for a given handle.
unsafe impl Send for SendMpvHandle {}

pub struct MpvPlayer {
    handle: *mut MpvHandle,
    render_context: *mut MpvRenderContext,
    update_signal: Box<RenderUpdateSignal>,
    events: Receiver<PlayerEvent>,
    event_stop: Arc<AtomicBool>,
    event_thread: Option<JoinHandle<()>>,
}

impl MpvPlayer {
    pub fn new(video_path: &Path, volume: u8, audio_enabled: bool) -> Result<Self, MpvError> {
        let handle = unsafe { mpv_create() };
        if handle.is_null() {
            return Err(MpvError("mpv_create returned null".to_owned()));
        }

        let (event_sender, event_receiver) = mpsc::channel();
        let event_stop = Arc::new(AtomicBool::new(false));
        let mut player = Self {
            handle,
            render_context: ptr::null_mut(),
            update_signal: Box::new(RenderUpdateSignal {
                pending: AtomicBool::new(false),
                mutex: Mutex::new(()),
                changed: Condvar::new(),
            }),
            events: event_receiver,
            event_stop,
            event_thread: None,
        };

        // mpv 0.41's SW backend advertises 90-degree rotation but cannot render it;
        // the event thread materializes observable rotation as pixel filters instead.
        for (name, value) in [
            ("config", "no"),
            ("terminal", "no"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("osc", "no"),
            ("load-scripts", "no"),
            ("vo", "libmpv"),
            ("profile", "sw-fast"),
            ("hwdec", "no"),
            ("audio-display", "no"),
            ("keepaspect", "yes"),
            ("video-rotate", "no"),
            ("pause", "yes"),
            ("keep-open", "no"),
            ("force-window", "no"),
            ("audio-client-name", "pi-video-intro"),
        ] {
            player.set_option(name, value)?;
        }
        player.set_option("volume", &volume.to_string())?;
        if !audio_enabled {
            player.set_option("audio", "no")?;
        }

        check(unsafe { mpv_initialize(player.handle) }, "mpv_initialize")?;

        let api_type = CString::new("sw").expect("static string has no null bytes");
        let mut create_params = [
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_API_TYPE,
                data: api_type.as_ptr().cast_mut().cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_INVALID,
                data: ptr::null_mut(),
            },
        ];
        check(
            unsafe {
                mpv_render_context_create(
                    &mut player.render_context,
                    player.handle,
                    create_params.as_mut_ptr(),
                )
            },
            "mpv_render_context_create(sw)",
        )?;

        let callback_context =
            player.update_signal.as_ref() as *const RenderUpdateSignal as *mut c_void;
        unsafe {
            mpv_render_context_set_update_callback(
                player.render_context,
                Some(render_update_callback),
                callback_context,
            )
        };

        player.load_file(video_path)?;
        let event_handle = SendMpvHandle(player.handle);
        let worker_stop = Arc::clone(&player.event_stop);
        player.event_thread = Some(
            thread::Builder::new()
                .name("pi-video-intro-mpv-events".to_owned())
                .spawn(move || event_loop(event_handle, event_sender, worker_stop))
                .map_err(|error| MpvError(format!("failed to start mpv event thread: {error}")))?,
        );
        Ok(player)
    }

    pub fn poll_event(&mut self) -> Option<PlayerEvent> {
        match self.events.try_recv() {
            Ok(event) => Some(event),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => Some(PlayerEvent::Shutdown),
        }
    }

    pub fn start_playback(&self) -> Result<(), MpvError> {
        set_playback_paused(self.handle, false)
    }

    pub fn wait_for_frame_update(&mut self, timeout: Duration) -> bool {
        if !self.update_signal.pending.load(Ordering::Acquire) {
            let guard = self
                .update_signal
                .mutex
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let _ = self
                .update_signal
                .changed
                .wait_timeout_while(guard, timeout, |_| {
                    !self.update_signal.pending.load(Ordering::Acquire)
                })
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }

        if !self.update_signal.pending.swap(false, Ordering::AcqRel) {
            return false;
        }
        unsafe { mpv_render_context_update(self.render_context) & MPV_RENDER_UPDATE_FRAME != 0 }
    }

    pub fn next_frame_kind(&self) -> Result<NextFrameKind, MpvError> {
        let mut info = MpvRenderFrameInfo {
            flags: 0,
            target_time: 0,
        };
        let param = MpvRenderParam {
            kind: MPV_RENDER_PARAM_NEXT_FRAME_INFO,
            data: (&mut info as *mut MpvRenderFrameInfo).cast(),
        };
        check(
            unsafe { mpv_render_context_get_info(self.render_context, param) },
            "mpv_render_context_get_info(next frame)",
        )?;
        Ok(classify_frame_info(info.flags))
    }

    pub fn render_frame(&mut self, surface: &mut Rgb0Surface) -> Result<(), MpvError> {
        let mut size = [i32::from(surface.width()), i32::from(surface.height())];
        let format = CString::new("rgb0").expect("static string has no null bytes");
        let mut stride = usize::from(surface.stride());
        let mut params = [
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_SW_SIZE,
                data: size.as_mut_ptr().cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_SW_FORMAT,
                data: format.as_ptr().cast_mut().cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_SW_STRIDE,
                data: (&mut stride as *mut usize).cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_SW_POINTER,
                data: surface.as_mut_ptr().cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_INVALID,
                data: ptr::null_mut(),
            },
        ];

        check(
            unsafe { mpv_render_context_render(self.render_context, params.as_mut_ptr()) },
            "mpv_render_context_render(rgb0)",
        )
    }

    pub fn skip_frame(&mut self) -> Result<(), MpvError> {
        let mut skip: c_int = 1;
        let mut params = [
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_SKIP_RENDERING,
                data: (&mut skip as *mut c_int).cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_INVALID,
                data: ptr::null_mut(),
            },
        ];
        check(
            unsafe { mpv_render_context_render(self.render_context, params.as_mut_ptr()) },
            "mpv_render_context_render(skip)",
        )
    }

    fn set_option(&mut self, name: &str, value: &str) -> Result<(), MpvError> {
        let name = c_string(name, "option name")?;
        let value = c_string(value, "option value")?;
        check(
            unsafe { mpv_set_option_string(self.handle, name.as_ptr(), value.as_ptr()) },
            "mpv_set_option_string",
        )
    }

    fn load_file(&mut self, video_path: &Path) -> Result<(), MpvError> {
        let command = c_string("loadfile", "command")?;
        let path = c_string(&video_path.to_string_lossy(), "video path")?;
        let replace = c_string("replace", "load mode")?;
        let args = [
            command.as_ptr(),
            path.as_ptr(),
            replace.as_ptr(),
            ptr::null(),
        ];
        check(
            unsafe { mpv_command_async(self.handle, COMMAND_LOAD_FILE, args.as_ptr()) },
            "mpv_command_async(loadfile)",
        )
    }
}

impl Drop for MpvPlayer {
    fn drop(&mut self) {
        self.event_stop.store(true, Ordering::Release);
        if !self.handle.is_null() {
            unsafe { mpv_wakeup(self.handle) };
        }
        if let Some(event_thread) = self.event_thread.take() {
            let _ = event_thread.join();
        }

        if !self.render_context.is_null() {
            unsafe {
                mpv_render_context_set_update_callback(self.render_context, None, ptr::null_mut());
                mpv_render_context_free(self.render_context);
            }
            self.render_context = ptr::null_mut();
        }
        if !self.handle.is_null() {
            unsafe { mpv_terminate_destroy(self.handle) };
            self.handle = ptr::null_mut();
        }
    }
}

unsafe extern "C" fn render_update_callback(context: *mut c_void) {
    if let Some(signal) = unsafe { (context as *const RenderUpdateSignal).as_ref() } {
        signal.pending.store(true, Ordering::Release);
        signal.changed.notify_one();
    }
}

fn event_loop(handle: SendMpvHandle, sender: Sender<PlayerEvent>, stop: Arc<AtomicBool>) {
    let mut file_loaded = false;
    let mut source_rotation = None;
    let mut rotation_pending = false;
    let mut rotation_configured = false;

    while !stop.load(Ordering::Acquire) {
        let event = unsafe { mpv_wait_event(handle.0, -1.0) };
        if stop.load(Ordering::Acquire) || event.is_null() {
            break;
        }

        let event = unsafe { &*event };
        let message = match event.event_id {
            MPV_EVENT_NONE => None,
            MPV_EVENT_COMMAND_REPLY if event.error < 0 => Some(PlayerEvent::Failure {
                message: format!(
                    "{} failed: {} ({})",
                    async_command_name(event.reply_userdata),
                    mpv_error_message(event.error),
                    event.error
                ),
            }),
            MPV_EVENT_COMMAND_REPLY
                if event.reply_userdata == COMMAND_ROTATE && rotation_pending =>
            {
                rotation_pending = false;
                rotation_configured = true;
                Some(video_reconfigured_event(
                    handle.0,
                    source_rotation.unwrap_or(0),
                ))
            }
            MPV_EVENT_COMMAND_REPLY => None,
            MPV_EVENT_FILE_LOADED => {
                file_loaded = true;
                source_rotation = property_i64(handle.0, "video-dec-params/rotate");
                rotation_configured = false;
                Some(PlayerEvent::FileLoaded {
                    source_fps: video_fps(handle.0),
                    has_video: property_string(handle.0, "video-format") != "n/a",
                    diagnostics: diagnostics(handle.0),
                })
            }
            MPV_EVENT_VIDEO_RECONFIG if !file_loaded => None,
            MPV_EVENT_VIDEO_RECONFIG => match source_rotation_needs_reconfigure(
                handle.0,
                &mut source_rotation,
                &mut rotation_pending,
                &mut rotation_configured,
            ) {
                Ok(true) => None,
                Ok(false) => Some(video_reconfigured_event(
                    handle.0,
                    source_rotation.unwrap_or(0),
                )),
                Err(error) => Some(PlayerEvent::Failure {
                    message: error.to_string(),
                }),
            },
            MPV_EVENT_AUDIO_RECONFIG => Some(PlayerEvent::AudioReconfigured {
                diagnostics: diagnostics(handle.0),
            }),
            MPV_EVENT_SHUTDOWN => Some(PlayerEvent::Shutdown),
            MPV_EVENT_END_FILE if !event.data.is_null() => {
                let end = unsafe { &*(event.data as *const MpvEventEndFile) };
                Some(PlayerEvent::End {
                    reason: end_reason_name(end.reason),
                    error: end.error,
                })
            }
            MPV_EVENT_END_FILE => Some(PlayerEvent::End {
                reason: "unknown",
                error: event.error,
            }),
            _ => None,
        };

        if message.is_some_and(|message| sender.send(message).is_err()) {
            break;
        }
    }
}

fn video_reconfigured_event(handle: *mut MpvHandle, source_rotation: i64) -> PlayerEvent {
    let (display_width, display_height) = display_size(handle, source_rotation)
        .map(|(width, height)| (Some(width), Some(height)))
        .unwrap_or((None, None));
    PlayerEvent::VideoReconfigured {
        display_width,
        display_height,
        diagnostics: diagnostics(handle),
    }
}

fn source_rotation_needs_reconfigure(
    handle: *mut MpvHandle,
    source_rotation: &mut Option<i64>,
    pending: &mut bool,
    configured: &mut bool,
) -> Result<bool, MpvError> {
    if *pending {
        return Ok(true);
    }
    if *configured {
        return Ok(false);
    }
    let Some(rotation) =
        source_rotation.or_else(|| property_i64(handle, "video-dec-params/rotate"))
    else {
        return Ok(true);
    };

    *source_rotation = Some(rotation);
    if apply_source_rotation(handle, rotation)? {
        *pending = true;
        Ok(true)
    } else {
        *configured = true;
        Ok(false)
    }
}

fn apply_source_rotation(handle: *mut MpvHandle, rotation: i64) -> Result<bool, MpvError> {
    let Some(filter) = rotation_filter(rotation)? else {
        return Ok(false);
    };
    let command = c_string("vf", "command")?;
    let add = c_string("add", "vf operation")?;
    let filter = c_string(filter, "rotation filter")?;
    let args = [command.as_ptr(), add.as_ptr(), filter.as_ptr(), ptr::null()];
    check(
        unsafe { mpv_command_async(handle, COMMAND_ROTATE, args.as_ptr()) },
        "mpv_command_async(vf add rotation)",
    )?;
    Ok(true)
}

fn set_playback_paused(handle: *mut MpvHandle, paused: bool) -> Result<(), MpvError> {
    let command = c_string("set", "command")?;
    let property = c_string("pause", "property")?;
    let value = c_string(if paused { "yes" } else { "no" }, "pause value")?;
    let args = [
        command.as_ptr(),
        property.as_ptr(),
        value.as_ptr(),
        ptr::null(),
    ];
    check(
        unsafe { mpv_command_async(handle, COMMAND_START_PLAYBACK, args.as_ptr()) },
        "mpv_command_async(set pause)",
    )
}

fn diagnostics(handle: *mut MpvHandle) -> String {
    let video = property_string(handle, "video-format");
    let video_width = property_string(handle, "video-params/w");
    let video_height = property_string(handle, "video-params/h");
    let video_fps = video_fps(handle)
        .map(|fps| format!("{fps:.3}fps"))
        .unwrap_or_else(|| "n/a fps".to_owned());
    let display_width = property_string(handle, "dwidth");
    let display_height = property_string(handle, "dheight");
    let source_display_width = property_string(handle, "video-dec-params/dw");
    let source_display_height = property_string(handle, "video-dec-params/dh");
    let source_rotation = property_string(handle, "video-dec-params/rotate");
    let audio = property_string(handle, "audio-codec-name");
    let sample_rate = property_string(handle, "audio-out-params/samplerate");
    let channels = property_string(handle, "audio-out-params/channels");
    let audio_output = property_string(handle, "current-ao");
    let audio_device = property_string(handle, "audio-device");
    format!(
        "video={video} {video_width}x{video_height} display={display_width}x{display_height} source-display={source_display_width}x{source_display_height} rotate={source_rotation} {video_fps}; audio={audio} {sample_rate}Hz {channels}; ao={audio_output}; device={audio_device}"
    )
}

fn display_size(handle: *mut MpvHandle, source_rotation: i64) -> Option<(u32, u32)> {
    let width = positive_u32_property(handle, "video-out-params/dw")?;
    let height = positive_u32_property(handle, "video-out-params/dh")?;
    let rotation = source_rotation.rem_euclid(360);

    if rotation == 90 || rotation == 270 {
        let source_width = positive_u32_property(handle, "video-dec-params/dw")?;
        let source_height = positive_u32_property(handle, "video-dec-params/dh")?;
        if !display_orientation_matches(width, height, source_width, source_height, rotation) {
            return None;
        }
    }

    Some((width, height))
}

fn video_fps(handle: *mut MpvHandle) -> Option<f64> {
    ["container-fps", "estimated-vf-fps"]
        .into_iter()
        .find_map(|name| property_string(handle, name).parse::<f64>().ok())
        .filter(|fps| fps.is_finite() && *fps > 0.0)
}

fn display_orientation_matches(
    width: u32,
    height: u32,
    source_width: u32,
    source_height: u32,
    rotation: i64,
) -> bool {
    match rotation.rem_euclid(360) {
        90 | 270 => width == source_height && height == source_width,
        _ => true,
    }
}

fn positive_u32_property(handle: *mut MpvHandle, name: &str) -> Option<u32> {
    let value = u32::try_from(property_i64(handle, name)?).ok()?;
    (value > 0).then_some(value)
}

fn property_i64(handle: *mut MpvHandle, name: &str) -> Option<i64> {
    let name = CString::new(name).ok()?;
    let mut value = 0_i64;
    let result = unsafe {
        mpv_get_property(
            handle,
            name.as_ptr(),
            MPV_FORMAT_INT64,
            (&mut value as *mut i64).cast(),
        )
    };
    (result >= 0).then_some(value)
}

fn property_string(handle: *mut MpvHandle, name: &str) -> String {
    let Ok(name) = CString::new(name) else {
        return "n/a".to_owned();
    };
    let value = unsafe { mpv_get_property_string(handle, name.as_ptr()) };
    if value.is_null() {
        return "n/a".to_owned();
    }

    let result = unsafe { CStr::from_ptr(value) }
        .to_string_lossy()
        .into_owned();
    unsafe { mpv_free(value.cast()) };
    result
}

fn c_string(value: &str, description: &str) -> Result<CString, MpvError> {
    CString::new(value).map_err(|_| MpvError(format!("{description} contains a null byte")))
}

fn check(code: c_int, operation: &str) -> Result<(), MpvError> {
    if code >= 0 {
        return Ok(());
    }
    Err(MpvError(format!(
        "{operation} failed: {} ({code})",
        mpv_error_message(code)
    )))
}

fn mpv_error_message(code: c_int) -> String {
    unsafe {
        let value = mpv_error_string(code);
        if value.is_null() {
            "unknown libmpv error".to_owned()
        } else {
            CStr::from_ptr(value).to_string_lossy().into_owned()
        }
    }
}

fn async_command_name(userdata: u64) -> &'static str {
    match userdata {
        COMMAND_LOAD_FILE => "loadfile",
        COMMAND_ROTATE => "rotation filter",
        COMMAND_START_PLAYBACK => "unpause",
        _ => "asynchronous libmpv command",
    }
}

fn rotation_filter(rotation: i64) -> Result<Option<&'static str>, MpvError> {
    match rotation.rem_euclid(360) {
        0 => Ok(None),
        90 => Ok(Some("lavfi=[transpose=clock]")),
        180 => Ok(Some("lavfi=[hflip,vflip]")),
        270 => Ok(Some("lavfi=[transpose=cclock]")),
        normalized => Err(MpvError(format!(
            "unsupported source rotation: {normalized} degrees"
        ))),
    }
}

fn classify_frame_info(flags: u64) -> NextFrameKind {
    if flags & MPV_RENDER_FRAME_INFO_PRESENT == 0 {
        NextFrameKind::Unavailable
    } else if flags & (MPV_RENDER_FRAME_INFO_REDRAW | MPV_RENDER_FRAME_INFO_REPEAT) != 0 {
        NextFrameKind::RedrawOrRepeat
    } else {
        NextFrameKind::New
    }
}

fn end_reason_name(reason: c_int) -> &'static str {
    match reason {
        0 => "eof",
        2 => "stop",
        3 => "quit",
        4 => "error",
        5 => "redirect",
        _ => "unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::{
        MPV_RENDER_FRAME_INFO_PRESENT, MPV_RENDER_FRAME_INFO_REDRAW, MPV_RENDER_FRAME_INFO_REPEAT,
        NextFrameKind, classify_frame_info, display_orientation_matches, rotation_filter,
    };

    #[test]
    fn waits_for_quarter_turn_filters_to_update_display_geometry() {
        assert!(!display_orientation_matches(640, 480, 640, 480, 270));
        assert!(display_orientation_matches(480, 640, 640, 480, 270));
        assert!(display_orientation_matches(640, 480, 640, 480, 180));
    }

    #[test]
    fn distinguishes_media_frames_from_redraws_and_repeats() {
        assert_eq!(
            classify_frame_info(MPV_RENDER_FRAME_INFO_PRESENT),
            NextFrameKind::New
        );
        assert_eq!(
            classify_frame_info(MPV_RENDER_FRAME_INFO_PRESENT | MPV_RENDER_FRAME_INFO_REDRAW),
            NextFrameKind::RedrawOrRepeat
        );
        assert_eq!(
            classify_frame_info(MPV_RENDER_FRAME_INFO_PRESENT | MPV_RENDER_FRAME_INFO_REPEAT),
            NextFrameKind::RedrawOrRepeat
        );
        assert_eq!(classify_frame_info(0), NextFrameKind::Unavailable);
    }

    #[test]
    fn maps_standard_source_rotations_to_pixel_filters() {
        assert_eq!(rotation_filter(0).unwrap(), None);
        assert_eq!(
            rotation_filter(90).unwrap(),
            Some("lavfi=[transpose=clock]")
        );
        assert_eq!(rotation_filter(180).unwrap(), Some("lavfi=[hflip,vflip]"));
        assert_eq!(
            rotation_filter(270).unwrap(),
            Some("lavfi=[transpose=cclock]")
        );
        assert_eq!(
            rotation_filter(-90).unwrap(),
            Some("lavfi=[transpose=cclock]")
        );
        assert!(rotation_filter(45).is_err());
    }
}
