//! Linux adapter. Runtime selection supports X11/xdotool, KWin and the
//! Wayland xdg-desktop-portal implementation exposed by the command layer.
#[derive(Debug, Default)]
pub struct NativeComputerBackend;

impl NativeComputerBackend {
    pub const fn name(&self) -> &'static str {
        "x11-or-wayland"
    }
}
