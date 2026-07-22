use crate::renderer::Rgb0Surface;
use std::error::Error;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::fmt::{Display, Formatter};
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};

const MPV_EVENT_NONE: c_int = 0;
const MPV_EVENT_SHUTDOWN: c_int = 1;
const MPV_EVENT_END_FILE: c_int = 7;
const MPV_EVENT_FILE_LOADED: c_int = 8;
const MPV_EVENT_AUDIO_RECONFIG: c_int = 18;

const MPV_RENDER_PARAM_INVALID: c_int = 0;
const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
const MPV_RENDER_PARAM_SKIP_RENDERING: c_int = 13;
const MPV_RENDER_PARAM_SW_SIZE: c_int = 17;
const MPV_RENDER_PARAM_SW_FORMAT: c_int = 18;
const MPV_RENDER_PARAM_SW_STRIDE: c_int = 19;
const MPV_RENDER_PARAM_SW_POINTER: c_int = 20;
const MPV_RENDER_UPDATE_FRAME: u64 = 1;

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
    fn mpv_command(handle: *mut MpvHandle, args: *const *const c_char) -> c_int;
    fn mpv_wait_event(handle: *mut MpvHandle, timeout: f64) -> *const MpvEvent;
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

#[derive(Debug, Eq, PartialEq)]
pub enum PlayerEvent {
    None,
    FileLoaded,
    AudioReconfigured,
    End { reason: &'static str, error: c_int },
    Shutdown,
}

pub struct MpvPlayer {
    handle: *mut MpvHandle,
    render_context: *mut MpvRenderContext,
    update_pending: Box<AtomicBool>,
}

impl MpvPlayer {
    pub fn new(video_path: &Path, volume: u8, audio_enabled: bool) -> Result<Self, MpvError> {
        let handle = unsafe { mpv_create() };
        if handle.is_null() {
            return Err(MpvError("mpv_create returned null".to_owned()));
        }

        let mut player = Self {
            handle,
            render_context: ptr::null_mut(),
            update_pending: Box::new(AtomicBool::new(false)),
        };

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

        let callback_context = player.update_pending.as_ref() as *const AtomicBool as *mut c_void;
        unsafe {
            mpv_render_context_set_update_callback(
                player.render_context,
                Some(render_update_callback),
                callback_context,
            )
        };

        player.load_file(video_path)?;
        Ok(player)
    }

    pub fn poll_event(&mut self, timeout_seconds: f64) -> PlayerEvent {
        let event = unsafe { mpv_wait_event(self.handle, timeout_seconds) };
        if event.is_null() {
            return PlayerEvent::None;
        }

        let event = unsafe { &*event };
        match event.event_id {
            MPV_EVENT_NONE => PlayerEvent::None,
            MPV_EVENT_FILE_LOADED => PlayerEvent::FileLoaded,
            MPV_EVENT_AUDIO_RECONFIG => PlayerEvent::AudioReconfigured,
            MPV_EVENT_SHUTDOWN => PlayerEvent::Shutdown,
            MPV_EVENT_END_FILE if !event.data.is_null() => {
                let end = unsafe { &*(event.data as *const MpvEventEndFile) };
                PlayerEvent::End {
                    reason: end_reason_name(end.reason),
                    error: end.error,
                }
            }
            MPV_EVENT_END_FILE => PlayerEvent::End {
                reason: "unknown",
                error: event.error,
            },
            _ => PlayerEvent::None,
        }
    }

    pub fn take_frame_update(&mut self) -> bool {
        if !self.update_pending.swap(false, Ordering::AcqRel) {
            return false;
        }
        unsafe { mpv_render_context_update(self.render_context) & MPV_RENDER_UPDATE_FRAME != 0 }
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

    pub fn diagnostics(&self) -> String {
        let video = self.property_string("video-format");
        let video_width = self.property_string("video-params/w");
        let video_height = self.property_string("video-params/h");
        let audio = self.property_string("audio-codec-name");
        let sample_rate = self.property_string("audio-out-params/samplerate");
        let channels = self.property_string("audio-out-params/channels");
        let audio_output = self.property_string("current-ao");
        let audio_device = self.property_string("audio-device");
        format!(
            "video={video} {video_width}x{video_height}; audio={audio} {sample_rate}Hz {channels}; ao={audio_output}; device={audio_device}"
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
            unsafe { mpv_command(self.handle, args.as_ptr()) },
            "mpv_command(loadfile)",
        )
    }

    fn property_string(&self, name: &str) -> String {
        let Ok(name) = CString::new(name) else {
            return "n/a".to_owned();
        };
        let value = unsafe { mpv_get_property_string(self.handle, name.as_ptr()) };
        if value.is_null() {
            return "n/a".to_owned();
        }

        let result = unsafe { CStr::from_ptr(value) }
            .to_string_lossy()
            .into_owned();
        unsafe { mpv_free(value.cast()) };
        result
    }
}

impl Drop for MpvPlayer {
    fn drop(&mut self) {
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
    if let Some(pending) = unsafe { (context as *const AtomicBool).as_ref() } {
        pending.store(true, Ordering::Release);
    }
}

fn c_string(value: &str, description: &str) -> Result<CString, MpvError> {
    CString::new(value).map_err(|_| MpvError(format!("{description} contains a null byte")))
}

fn check(code: c_int, operation: &str) -> Result<(), MpvError> {
    if code >= 0 {
        return Ok(());
    }
    let message = unsafe {
        let value = mpv_error_string(code);
        if value.is_null() {
            "unknown libmpv error".to_owned()
        } else {
            CStr::from_ptr(value).to_string_lossy().into_owned()
        }
    };
    Err(MpvError(format!("{operation} failed: {message} ({code})")))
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
