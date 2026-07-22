use std::alloc::{Layout, alloc_zeroed, dealloc};
use std::error::Error;
use std::fmt::{Display, Formatter};
use std::ptr::NonNull;
use std::slice;

const ALIGNMENT: usize = 64;
const BYTES_PER_PIXEL: usize = 4;
const MAX_DIMENSION: usize = 1024;

#[derive(Debug, Eq, PartialEq)]
pub enum SurfaceError {
    InvalidDimensions,
    AllocationFailed,
}

impl Display for SurfaceError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidDimensions => write!(
                formatter,
                "surface dimensions must be between 1 and {MAX_DIMENSION}"
            ),
            Self::AllocationFailed => write!(formatter, "failed to allocate aligned rgb0 surface"),
        }
    }
}

impl Error for SurfaceError {}

#[derive(Debug, Eq, PartialEq)]
pub struct FrameRateError;

impl Display for FrameRateError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("frame rates must be finite positive numbers")
    }
}

impl Error for FrameRateError {}

pub struct FrameRateGate {
    source_fps: f64,
    target_fps: f64,
    budget: f64,
}

impl FrameRateGate {
    pub fn new(source_fps: f64, target_fps: f64) -> Result<Self, FrameRateError> {
        if !source_fps.is_finite()
            || !target_fps.is_finite()
            || source_fps <= 0.0
            || target_fps <= 0.0
        {
            return Err(FrameRateError);
        }

        Ok(Self {
            source_fps,
            target_fps,
            budget: (source_fps - target_fps).max(0.0),
        })
    }

    pub fn should_emit(&mut self) -> bool {
        if self.target_fps >= self.source_fps {
            return true;
        }

        self.budget += self.target_fps;
        if self.budget + self.source_fps * 1e-9 < self.source_fps {
            return false;
        }

        self.budget = (self.budget - self.source_fps).max(0.0);
        true
    }
}

pub struct Rgb0Surface {
    pointer: NonNull<u8>,
    layout: Layout,
    width: u16,
    height: u16,
    stride: u16,
}

impl Rgb0Surface {
    pub fn new(width: u16, height: u16) -> Result<Self, SurfaceError> {
        let width_usize = usize::from(width);
        let height_usize = usize::from(height);
        if width_usize == 0
            || height_usize == 0
            || width_usize > MAX_DIMENSION
            || height_usize > MAX_DIMENSION
        {
            return Err(SurfaceError::InvalidDimensions);
        }

        let row_bytes = width_usize * BYTES_PER_PIXEL;
        let stride = row_bytes.next_multiple_of(ALIGNMENT);
        let stride_u16 = u16::try_from(stride).map_err(|_| SurfaceError::InvalidDimensions)?;
        let layout = Layout::from_size_align(stride * height_usize, ALIGNMENT)
            .map_err(|_| SurfaceError::InvalidDimensions)?;
        let pointer =
            NonNull::new(unsafe { alloc_zeroed(layout) }).ok_or(SurfaceError::AllocationFailed)?;

        Ok(Self {
            pointer,
            layout,
            width,
            height,
            stride: stride_u16,
        })
    }

    pub fn width(&self) -> u16 {
        self.width
    }

    pub fn height(&self) -> u16 {
        self.height
    }

    pub fn stride(&self) -> u16 {
        self.stride
    }

    pub fn as_ptr(&self) -> *const u8 {
        self.pointer.as_ptr()
    }

    pub fn as_mut_ptr(&mut self) -> *mut u8 {
        self.pointer.as_ptr()
    }

    pub fn bytes(&self) -> &[u8] {
        unsafe { slice::from_raw_parts(self.pointer.as_ptr(), self.layout.size()) }
    }
}

impl Drop for Rgb0Surface {
    fn drop(&mut self) {
        unsafe { dealloc(self.pointer.as_ptr(), self.layout) };
    }
}
