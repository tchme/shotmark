use serde::{Deserialize, Serialize};
use std::{
    cell::RefCell,
    sync::{Mutex, mpsc},
    thread::{self, JoinHandle},
    time::Duration,
};
use windows::Win32::{
    Foundation::{LPARAM, LRESULT, WPARAM},
    System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentThreadId},
    UI::{
        Input::KeyboardAndMouse::GetAsyncKeyState,
        WindowsAndMessaging::{
            CallNextHookEx, GetMessageW, KBDLLHOOKSTRUCT, MSG, PM_NOREMOVE, PeekMessageW,
            PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, WH_KEYBOARD_LL, WM_APP,
            WM_QUIT,
        },
    },
};

const PRINT_SCREEN: u32 = 0x2c;
const KEY_UP: u32 = 0x80;
const ALT_CONTEXT: u32 = 0x20;
const MODIFIER_KEYS: [u32; 8] = [0xa2, 0xa3, 0xa4, 0xa5, 0xa0, 0xa1, 0x5b, 0x5c];
const COMMAND: u32 = WM_APP + 1;
const ACTIVATION: u32 = WM_APP + 2;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Shortcut {
    pub vk: u32,
    pub mask: u8,
    pub label: String,
}

impl Shortcut {
    pub fn matches(&self, vk: u32, mask: u8) -> bool {
        self.vk == vk && self.mask == mask
    }

    pub fn validate(&self) -> Result<(), String> {
        if !(8..255).contains(&self.vk)
            || self.mask > 15
            || self.label.is_empty()
            || self.label.encode_utf16().count() > 64
            || self.label.chars().any(|character| character <= '\u{001f}')
            || matches!(self.vk, 0x10..=0x12)
            || MODIFIER_KEYS.contains(&self.vk)
            || matches!((self.vk, self.mask), (0x53, 12) | (0x4c, 8) | (0x2e, 3))
        {
            return Err("Reserved or invalid hotkey.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CaptureMode {
    Quick,
    Editor,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct Shortcuts {
    pub quick: Shortcut,
    #[serde(alias = "shortcut")]
    pub editor: Shortcut,
}

impl Default for Shortcuts {
    fn default() -> Self {
        Self {
            quick: Shortcut {
                vk: PRINT_SCREEN,
                mask: 0,
                label: "Print Screen".into(),
            },
            editor: Shortcut {
                vk: PRINT_SCREEN,
                mask: 2,
                label: "Alt+Print Screen".into(),
            },
        }
    }
}

impl Shortcuts {
    pub fn conflicts(&self) -> bool {
        self.quick.matches(self.editor.vk, self.editor.mask)
    }

    fn validate(&self) -> Result<(), String> {
        self.quick.validate()?;
        self.editor.validate()?;
        if self.conflicts() {
            return Err("Both hotkeys use the same shortcut.".into());
        }
        Ok(())
    }
}

pub enum Event {
    Hit(CaptureMode),
    Record(u8),
}

enum Command {
    Set(Shortcuts),
    Pause(bool),
}

struct Request {
    command: Command,
    response: mpsc::SyncSender<()>,
}

pub struct Hotkey {
    id: u32,
    requests: Mutex<mpsc::Sender<Request>>,
    worker: Option<JoinHandle<()>>,
}

impl Hotkey {
    pub fn start(
        shortcuts: Shortcuts,
        callback: impl Fn(Event) + Send + 'static,
    ) -> Result<Self, String> {
        shortcuts.validate()?;
        let (requests, receiver) = mpsc::channel::<Request>();
        let (ready, ready_reply) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("kadr-hotkey".into())
            .spawn(move || {
                let id = unsafe { GetCurrentThreadId() };
                let mut message = MSG::default();
                let hook = unsafe {
                    // This call creates the Windows message queue before start returns.
                    let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
                    GetModuleHandleW(None).and_then(|module| {
                        SetWindowsHookExW(WH_KEYBOARD_LL, Some(filter), Some(module.into()), 0)
                    })
                };
                let hook = match hook {
                    Ok(hook) => hook,
                    Err(error) => {
                        let _ = ready.send(Err(error.to_string()));
                        return;
                    }
                };
                struct Unhook(windows::Win32::UI::WindowsAndMessaging::HHOOK);
                impl Drop for Unhook {
                    fn drop(&mut self) {
                        let _ = unsafe { UnhookWindowsHookEx(self.0) };
                    }
                }
                let _unhook = Unhook(hook);
                let mut keys = KeyFilter::new(shortcuts);
                keys.sync_modifiers();
                FILTER.with(|filter| filter.replace(Some(keys)));
                if ready.send(Ok(id)).is_err() {
                    return;
                }
                while unsafe { GetMessageW(&mut message, None, 0, 0).0 } > 0 {
                    match message.message {
                        COMMAND => {
                            let Ok(request) = receiver.try_recv() else {
                                continue;
                            };
                            FILTER.with(|filter| {
                                if let Some(keys) = filter.borrow_mut().as_mut() {
                                    match request.command {
                                        Command::Set(shortcuts) => keys.shortcuts = shortcuts,
                                        Command::Pause(active) => {
                                            keys.paused = active;
                                            if !active {
                                                keys.sync_modifiers();
                                            }
                                        }
                                    }
                                }
                            });
                            let _ = request.response.send(());
                        }
                        ACTIVATION => {
                            let event = match message.wParam.0 {
                                0 => Event::Hit(CaptureMode::Quick),
                                1 => Event::Hit(CaptureMode::Editor),
                                _ => Event::Record(message.lParam.0 as u8),
                            };
                            callback(event);
                        }
                        _ => {}
                    }
                }
            })
            .map_err(|error| error.to_string())?;
        let id = ready_reply
            .recv_timeout(RESPONSE_TIMEOUT)
            .map_err(|error| error.to_string())??;
        Ok(Self {
            id,
            requests: Mutex::new(requests),
            worker: Some(worker),
        })
    }

    pub fn set(&self, shortcuts: Shortcuts) -> Result<(), String> {
        shortcuts.validate()?;
        self.request(Command::Set(shortcuts))
    }

    pub fn pause(&self, paused: bool) -> Result<(), String> {
        self.request(Command::Pause(paused))
    }

    fn request(&self, command: Command) -> Result<(), String> {
        let requests = self.requests.lock().map_err(|error| error.to_string())?;
        let (response, reply) = mpsc::sync_channel(1);
        requests
            .send(Request { command, response })
            .map_err(|error| error.to_string())?;
        unsafe { PostThreadMessageW(self.id, COMMAND, WPARAM(0), LPARAM(0)) }
            .map_err(|error| error.to_string())?;
        reply
            .recv_timeout(RESPONSE_TIMEOUT)
            .map_err(|error| error.to_string())
    }
}

impl Drop for Hotkey {
    fn drop(&mut self) {
        let _ = unsafe { PostThreadMessageW(self.id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

thread_local! {
    static FILTER: RefCell<Option<KeyFilter>> = const { RefCell::new(None) };
}

unsafe extern "system" fn filter(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == 0 {
        let event = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let decision = FILTER.with(|slot| {
            slot.borrow_mut().as_mut().map_or(Decision::Pass, |keys| {
                keys.handle(event.vkCode, event.flags.0)
            })
        });
        let notification = match decision {
            Decision::Hit(CaptureMode::Quick) => Some((0, 0)),
            Decision::Hit(CaptureMode::Editor) => Some((1, 0)),
            Decision::Record(mask) => Some((2, isize::from(mask))),
            _ => None,
        };
        if let Some((kind, mask)) = notification {
            if unsafe {
                PostThreadMessageW(GetCurrentThreadId(), ACTIVATION, WPARAM(kind), LPARAM(mask))
            }
            .is_err()
            {
                return unsafe { CallNextHookEx(None, code, wparam, lparam) };
            }
        }
        if decision != Decision::Pass {
            return LRESULT(1);
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Pass,
    Suppress,
    Hit(CaptureMode),
    Record(u8),
}

struct KeyFilter {
    shortcuts: Shortcuts,
    pressed: [bool; 256],
    intercepted: [bool; 256],
    modifiers: u8,
    paused: bool,
}

impl KeyFilter {
    fn new(shortcuts: Shortcuts) -> Self {
        Self {
            shortcuts,
            pressed: [false; 256],
            intercepted: [false; 256],
            modifiers: 0,
            paused: false,
        }
    }

    fn sync_modifiers(&mut self) {
        self.modifiers = 0;
        for (index, vk) in MODIFIER_KEYS.into_iter().enumerate() {
            if unsafe { GetAsyncKeyState(vk as i32) } < 0 {
                self.modifiers |= 1 << index;
            }
        }
    }

    fn handle(&mut self, vk: u32, flags: u32) -> Decision {
        let key = vk as usize;
        if key >= self.pressed.len() {
            return Decision::Pass;
        }
        let up = flags & KEY_UP != 0;
        if let Some(index) = MODIFIER_KEYS.iter().position(|&modifier| modifier == vk) {
            let bit = 1 << index;
            if up {
                self.modifiers &= !bit;
            } else {
                self.modifiers |= bit;
            }
            return Decision::Pass;
        }

        let was_pressed = self.pressed[key];
        self.pressed[key] = !up;
        if self.intercepted[key] {
            if up {
                self.intercepted[key] = false;
            }
            return Decision::Suppress;
        }
        let recording = self.paused && vk == PRINT_SCREEN;
        if (!recording
            && (self.paused || (vk != self.shortcuts.quick.vk && vk != self.shortcuts.editor.vk)))
            || was_pressed
            || (up && vk != PRINT_SCREEN)
        {
            return Decision::Pass;
        }

        let mut active = if flags & ALT_CONTEXT != 0 { 2 } else { 0 };
        for index in 0..4 {
            if self.modifiers & (3 << (index * 2)) != 0 {
                active |= 1 << index;
            }
        }
        let decision = if recording {
            Decision::Record(active)
        } else if self.shortcuts.quick.matches(vk, active) {
            Decision::Hit(CaptureMode::Quick)
        } else if self.shortcuts.editor.matches(vk, active) {
            Decision::Hit(CaptureMode::Editor)
        } else {
            Decision::Pass
        };
        self.intercepted[key] = !up && decision != Decision::Pass;
        decision
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shortcut(vk: u32, mask: u8) -> Shortcut {
        Shortcut {
            vk,
            mask,
            label: "Test".into(),
        }
    }

    #[test]
    fn print_screen_pairs_release_and_keeps_windows_chords() {
        let mut keys = KeyFilter::new(Shortcuts::default());
        assert_eq!(
            keys.handle(PRINT_SCREEN, 0),
            Decision::Hit(CaptureMode::Quick)
        );
        assert_eq!(keys.handle(PRINT_SCREEN, 0), Decision::Suppress);
        assert_eq!(keys.handle(PRINT_SCREEN, KEY_UP), Decision::Suppress);
        assert_eq!(
            keys.handle(PRINT_SCREEN, KEY_UP),
            Decision::Hit(CaptureMode::Quick)
        );
        assert_eq!(keys.handle(0x5b, 0), Decision::Pass);
        assert_eq!(keys.handle(PRINT_SCREEN, 0), Decision::Pass);
        assert_eq!(keys.handle(0x5b, KEY_UP), Decision::Pass);
        assert_eq!(keys.handle(PRINT_SCREEN, KEY_UP), Decision::Pass);
        assert_eq!(
            keys.handle(PRINT_SCREEN, ALT_CONTEXT),
            Decision::Hit(CaptureMode::Editor)
        );
        assert_eq!(keys.handle(PRINT_SCREEN, ALT_CONTEXT), Decision::Suppress);
        assert_eq!(keys.handle(PRINT_SCREEN, KEY_UP), Decision::Suppress);
        assert_eq!(
            keys.handle(PRINT_SCREEN, KEY_UP | ALT_CONTEXT),
            Decision::Hit(CaptureMode::Editor)
        );
        assert_eq!(keys.handle(0xa0, 0), Decision::Pass);
        assert_eq!(keys.handle(0x5b, 0), Decision::Pass);
        assert_eq!(keys.handle(0x53, 0), Decision::Pass);
        assert_eq!(keys.handle(0x53, KEY_UP), Decision::Pass);
        for (key, mask) in [(0x53, 12), (0x4c, 8), (0x2e, 3)] {
            assert!(shortcut(key, mask).validate().is_err());
        }
    }

    #[test]
    fn records_print_screen_and_preserves_a_consumed_key_during_rebind() {
        let mut keys = KeyFilter::new(Shortcuts::default());
        keys.paused = true;
        assert_eq!(keys.handle(0x4b, 0), Decision::Pass);
        assert_eq!(keys.handle(0x4b, KEY_UP), Decision::Pass);
        assert_eq!(keys.handle(PRINT_SCREEN, 0), Decision::Record(0));
        assert_eq!(keys.handle(PRINT_SCREEN, 0), Decision::Suppress);
        assert_eq!(keys.handle(PRINT_SCREEN, KEY_UP), Decision::Suppress);
        assert_eq!(
            keys.handle(PRINT_SCREEN, KEY_UP | ALT_CONTEXT),
            Decision::Record(2)
        );
        keys.paused = false;
        keys.shortcuts.quick = shortcut(0x4b, 5);
        assert_eq!(keys.handle(0xa3, 0), Decision::Pass);
        assert_eq!(keys.handle(0xa0, 0), Decision::Pass);
        assert_eq!(keys.handle(0x4b, 0), Decision::Hit(CaptureMode::Quick));
        keys.shortcuts.quick = shortcut(0x75, 5);
        assert_eq!(keys.handle(0x4b, KEY_UP), Decision::Suppress);
        assert_eq!(keys.handle(0x75, 0), Decision::Hit(CaptureMode::Quick));
    }
}
