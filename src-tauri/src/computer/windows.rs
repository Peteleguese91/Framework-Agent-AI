//! Windows 10/11 Win32 adapter. The command layer uses stable HWND strings;
//! these imports are target-gated so Linux builds never link Win32 libraries.
use windows_sys::Win32::UI::Input::KeyboardAndMouse::SendInput;
use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetForegroundWindow};

#[derive(Debug, Default)]
pub struct NativeComputerBackend;

impl NativeComputerBackend {
    pub const fn name(&self) -> &'static str {
        "win32"
    }
    pub fn api_symbols() -> (usize, usize, usize) {
        (
            SendInput as usize,
            EnumWindows as usize,
            GetForegroundWindow as usize,
        )
    }
}
