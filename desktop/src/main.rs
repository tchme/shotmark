#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod export;
mod hotkey;
mod preferences;

use hotkey::{CaptureMode, Event, Hotkey, Shortcut, Shortcuts};
use image::RgbaImage;
use preferences::Preferences;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread,
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
    ipc::{InvokeBody, Request, Response},
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, PageLoadEvent},
};
use tauri_plugin_dialog::DialogExt;
use windows::Win32::Foundation::RECT;

const CAPTURE: &str = "capture-";
const EDITOR: &str = "editor-";
const SETTINGS: &str = "settings";
const TOAST: &str = "toast-";
const TRAY: &str = "kadr";
const HOTKEY_ERROR: &str = "Горячая клавиша недоступна. Перезапустите «Кадр».";

struct Runtime {
    settings: Mutex<Preferences>,
    file: PathBuf,
    hook: Option<Hotkey>,
    test: bool,
    startup_available: bool,
    recording: AtomicBool,
    grabbing: AtomicBool,
    frame: Mutex<Option<Arc<Frame>>>,
    toast: Mutex<Option<String>>,
    sequence: AtomicU32,
    snapshots: Mutex<HashMap<String, Vec<u8>>>,
    exports: Mutex<HashSet<String>>,
}

struct Frame {
    label: String,
    image: RgbaImage,
    mode: CaptureMode,
    bounds: RECT,
}

fn display_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn local_page(url: &tauri::Url, page: &str) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("tauri.localhost")
        && url.path().strip_prefix('/') == Some(page)
}

fn window_for<'a>(
    app: &'a AppHandle,
    label: &str,
    page: &'static str,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .title("Кадр")
        .visible(false)
        .use_https_scheme(true)
        .disable_drag_drop_handler()
        .initialization_script(include_str!("bridge.js"))
        .on_navigation(move |url| local_page(url, page))
        .on_new_window(|_, _| NewWindowResponse::Deny);
    if let Some(profile) = app
        .try_state::<Runtime>()
        .filter(|state| state.test)
        .and_then(|_| env::var_os("KADR_DESKTOP_TEST_PROFILE"))
    {
        return builder.data_directory(PathBuf::from(profile).join("webview"));
    }
    builder
}

fn check(window: &WebviewWindow, label: &str, page: &str) -> Result<(), String> {
    let actual = window.label();
    if !(if matches!(label, CAPTURE | EDITOR) {
        actual.starts_with(label)
    } else {
        actual == label
    }) || !local_page(&window.url().map_err(display_error)?, page)
    {
        return Err("Unrecognized Kadr window".into());
    }
    Ok(())
}

fn center_under_cursor(window: &WebviewWindow) -> tauri::Result<()> {
    let pointer = window.cursor_position()?;
    let Some(monitor) = window.monitor_from_point(pointer.x, pointer.y)? else {
        return window.center();
    };
    let area = monitor.work_area();
    if window
        .current_monitor()?
        .is_some_and(|current| current.position() != monitor.position())
    {
        window.set_position(area.position)?;
    }
    let size = window.outer_size()?;
    window.set_position(PhysicalPosition::new(
        area.position.x + (area.size.width.saturating_sub(size.width) / 2) as i32,
        area.position.y + (area.size.height.saturating_sub(size.height) / 2) as i32,
    ))
}

fn show_when_loaded(window: WebviewWindow, load: tauri::webview::PageLoadPayload<'_>) {
    if load.event() == PageLoadEvent::Finished {
        let _ = center_under_cursor(&window).or_else(|_| window.center());
        let _ = window.show();
    }
}

fn show_settings(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(SETTINGS) {
        window.unminimize()?;
        let _ = center_under_cursor(&window).or_else(|_| window.center());
        window.show()?;
        return window.set_focus();
    }
    window_for(app, SETTINGS, "settings.html")
        .title("Кадр — настройки")
        .inner_size(510.0, 395.0)
        .resizable(false)
        .maximizable(false)
        .on_page_load(show_when_loaded)
        .build()?;
    Ok(())
}

fn start_capture(app: &AppHandle, mode: CaptureMode) {
    let state = app.state::<Runtime>();
    if state.recording.load(Ordering::Acquire) || state.grabbing.swap(true, Ordering::AcqRel) {
        return;
    }
    if state.frame.lock().unwrap().is_some() {
        state.grabbing.store(false, Ordering::Release);
        return;
    }
    let toast = state.toast.lock().unwrap().take();
    if let Some(window) = toast.and_then(|label| app.get_webview_window(&label)) {
        let _ = window.hide();
        let _ = window.destroy();
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Runtime>();
        let label = format!(
            "{CAPTURE}{}",
            state.sequence.fetch_add(1, Ordering::Relaxed)
        );
        let result = (|| {
            let bounds = capture::bounds_under_cursor()?;
            let image = if state.test {
                let file =
                    env::var_os("KADR_DESKTOP_TEST_IMAGE").ok_or("Missing test screenshot")?;
                image::open(file).map_err(display_error)?.into_rgba8()
            } else {
                capture::screen(bounds)?
            };
            *state.frame.lock().unwrap() = Some(Arc::new(Frame {
                label: label.clone(),
                image,
                mode,
                bounds,
            }));
            let window = window_for(&app, &label, "capture.html")
                .title("Кадр — выделение области")
                .decorations(false)
                .resizable(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .shadow(false)
                .build()
                .map_err(display_error)?;
            if let Err(error) = fit_display(&window, bounds) {
                let _ = window.destroy();
                return Err(error.to_string());
            }
            Ok(())
        })();
        if let Err(error) = result {
            clear_frame(&state, &label);
            eprintln!("{error}");
            app.dialog()
                .message("Не удалось снять экран. Попробуйте ещё раз.")
                .title("Кадр")
                .show(|_| {});
        }
        state.grabbing.store(false, Ordering::Release);
    });
}

fn clear_frame(state: &Runtime, label: &str) {
    let mut frame = state.frame.lock().unwrap();
    if frame.as_ref().is_some_and(|frame| frame.label == label) {
        frame.take();
    }
}

fn show_capture_toast(app: &AppHandle, label: &str, bounds: RECT) -> tauri::Result<()> {
    window_for(app, label, "toast.html")
        .title("Кадр — снимок скопирован")
        .inner_size(320.0, 76.0)
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .shadow(false)
        .focused(false)
        .focusable(false)
        .on_page_load(move |window, load| {
            if load.event() != PageLoadEvent::Finished {
                return;
            }
            let state = window.state::<Runtime>();
            if state.toast.lock().unwrap().as_deref() != Some(window.label()) {
                let _ = window.destroy();
                return;
            }
            let shown = (|| {
                let center_x = bounds.left + (bounds.right - bounds.left) / 2;
                let center_y = bounds.top + (bounds.bottom - bounds.top) / 2;
                let monitor = window
                    .monitor_from_point(f64::from(center_x), f64::from(center_y))?
                    .ok_or(tauri::Error::WindowNotFound)?;
                let area = monitor.work_area();
                let scale = monitor.scale_factor();
                let margin = (16.0 * scale).round() as u32;
                let size = PhysicalSize::new(
                    (320.0 * scale).round() as u32,
                    (76.0 * scale).round() as u32,
                );
                window.set_position(PhysicalPosition::new(
                    area.position.x + area.size.width.saturating_sub(size.width + margin) as i32,
                    area.position.y + area.size.height.saturating_sub(size.height + margin) as i32,
                ))?;
                window.set_size(size)?;
                window.show()
            })();
            if let Err(error) = shown {
                eprintln!("{error}");
                let _ = window.destroy();
                return;
            }
            tauri::async_runtime::spawn_blocking(move || {
                thread::sleep(Duration::from_secs(3));
                let _ = window.destroy();
            });
        })
        .build()?;
    Ok(())
}

fn fit_display(window: &WebviewWindow, bounds: RECT) -> tauri::Result<()> {
    window.set_position(PhysicalPosition::new(bounds.left, bounds.top))?;
    window.set_size(PhysicalSize::new(
        (bounds.right - bounds.left) as u32,
        (bounds.bottom - bounds.top) as u32,
    ))
}

fn update_menu(app: &AppHandle) -> tauri::Result<()> {
    let tray = app.tray_by_id(TRAY).expect("Kadr tray not created");
    let state = app.state::<Runtime>();
    let available = state.hook.is_some() || state.test;
    let shortcuts = state.settings.lock().unwrap().shortcuts.clone();
    let label = |title: &str, shortcut: &Shortcut| {
        if available {
            format!("{title}    {}", shortcut.label)
        } else {
            title.into()
        }
    };
    tray.set_tooltip(Some(if available {
        "Кадр"
    } else {
        "Кадр · горячая клавиша недоступна"
    }))?;
    let quick = MenuItem::with_id(
        app,
        "quick",
        label("Снимок", &shortcuts.quick),
        true,
        None::<&str>,
    )?;
    let capture = MenuItem::with_id(
        app,
        CAPTURE,
        label("Снимок с редактором", &shortcuts.editor),
        true,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(app, SETTINGS, "Настройки", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Выйти", true, None::<&str>)?;
    tray.set_menu(Some(Menu::with_items(
        app,
        &[&quick, &capture, &settings, &separator, &quit],
    )?))
}

fn pause(state: &Runtime, active: bool) -> Result<(), String> {
    if state.recording.load(Ordering::Acquire) == active {
        return Ok(());
    }
    if let Some(hook) = &state.hook {
        hook.pause(active)?;
    } else if active && !state.test {
        return Err(HOTKEY_ERROR.into());
    }
    state.recording.store(active, Ordering::Release);
    Ok(())
}

#[tauri::command]
async fn capture_image(
    window: WebviewWindow,
    state: State<'_, Runtime>,
) -> Result<Response, String> {
    check(&window, CAPTURE, "capture.html")?;
    let frame = active_frame(&state, &window)?;
    Ok(Response::new(capture::png(&frame.image)?))
}

fn active_frame(state: &Runtime, window: &WebviewWindow) -> Result<Arc<Frame>, String> {
    state
        .frame
        .lock()
        .unwrap()
        .as_ref()
        .filter(|frame| frame.label == window.label())
        .cloned()
        .ok_or("Capture is no longer available".into())
}

#[tauri::command]
fn capture_ready(window: WebviewWindow) -> Result<(), String> {
    check(&window, CAPTURE, "capture.html")?;
    window
        .show()
        .and_then(|()| window.set_focus())
        .map_err(display_error)
}

#[tauri::command]
async fn capture_select(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    area: [f64; 4],
) -> Result<(), String> {
    check(&window, CAPTURE, "capture.html")?;
    let _guard = begin_export(&state, &window)?;
    let frame = active_frame(&state, &window)?;
    let image = capture::crop(&frame.image, area)?;
    let app = window.app_handle();
    if frame.mode == CaptureMode::Quick {
        copy_image(&state, &image).map_err(|error| {
            eprintln!("{error}");
            "clipboardUnavailable".to_owned()
        })?;
        let label = format!("{TOAST}{}", state.sequence.fetch_add(1, Ordering::Relaxed));
        *state.toast.lock().unwrap() = Some(label.clone());
        window.destroy().map_err(display_error)?;
        if let Err(error) = show_capture_toast(app, &label, frame.bounds) {
            eprintln!("{error}");
        }
        return Ok(());
    }
    let snapshot = capture::png(&image)?;
    let label = format!("{EDITOR}{}", state.sequence.fetch_add(1, Ordering::Relaxed));
    state
        .snapshots
        .lock()
        .unwrap()
        .insert(label.clone(), snapshot);
    let editor = window_for(app, &label, "editor.html")
        .title("Кадр — редактор скриншотов")
        .inner_size(1230.0, 825.0)
        .min_inner_size(690.0, 470.0)
        .on_page_load(show_when_loaded)
        .build();
    match editor {
        Ok(_) => window.destroy().map_err(display_error),
        Err(error) => {
            state.snapshots.lock().unwrap().remove(&label);
            Err(error.to_string())
        }
    }
}

#[tauri::command]
fn capture_cancel(window: WebviewWindow, state: State<'_, Runtime>) -> Result<(), String> {
    check(&window, CAPTURE, "capture.html")?;
    if state.exports.lock().unwrap().contains(window.label()) {
        return Ok(());
    }
    window.destroy().map_err(display_error)
}

#[tauri::command]
fn editor_snapshot(window: WebviewWindow, state: State<'_, Runtime>) -> Result<Response, String> {
    check(&window, EDITOR, "editor.html")?;
    state
        .snapshots
        .lock()
        .unwrap()
        .remove(window.label())
        .map(Response::new)
        .ok_or("Capture is no longer available".into())
}

fn png_payload<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    if let InvokeBody::Raw(bytes) = request.body() {
        Ok(bytes)
    } else {
        Err("Invalid PNG payload".into())
    }
}

struct Export<'a>(&'a Runtime, &'a str);

impl Drop for Export<'_> {
    fn drop(&mut self) {
        self.0.exports.lock().unwrap().remove(self.1);
    }
}

fn begin_export<'a>(state: &'a Runtime, window: &'a WebviewWindow) -> Result<Export<'a>, String> {
    if !state
        .exports
        .lock()
        .unwrap()
        .insert(window.label().to_string())
    {
        return Err("Export already in progress".into());
    }
    Ok(Export(state, window.label()))
}

#[tauri::command]
async fn editor_save(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    request: Request<'_>,
) -> Result<bool, String> {
    check(&window, EDITOR, "editor.html")?;
    let _guard = begin_export(&state, &window)?;
    let stamp = request
        .headers()
        .get("x-kadr-stamp")
        .and_then(|item| item.to_str().ok())
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || byte == b'-')
        })
        .ok_or("Invalid file name")?;
    let bytes = png_payload(&request)?;
    export::png(bytes)?;
    let app = window.app_handle();
    let path = if state.test
        && let Some(control) = env::var_os("KADR_DESKTOP_TEST_SAVE")
    {
        let value = fs::read_to_string(control).map_err(display_error)?;
        if value.is_empty() {
            return Ok(false);
        }
        PathBuf::from(value)
    } else {
        let mut dialog = app
            .dialog()
            .file()
            .add_filter("PNG", &["png"])
            .set_file_name(format!("Кадр-{stamp}.png"))
            .set_parent(&window);
        if let Ok(downloads) = app.path().download_dir() {
            dialog = dialog.set_directory(downloads);
        }
        let Some(file) = dialog.blocking_save_file() else {
            return Ok(false);
        };
        file.into_path().map_err(display_error)?
    };
    let path = if path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
    {
        path
    } else {
        let mut name = path.into_os_string();
        name.push(".png");
        PathBuf::from(name)
    };
    export::persist(&path, bytes).map_err(display_error)?;
    Ok(true)
}

#[tauri::command]
async fn editor_copy(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    request: Request<'_>,
) -> Result<bool, String> {
    check(&window, EDITOR, "editor.html")?;
    let _guard = begin_export(&state, &window)?;
    let bytes = png_payload(&request)?;
    let image = export::png(bytes)?;
    copy_image(&state, &image)?;
    Ok(true)
}

fn copy_image(state: &Runtime, image: &RgbaImage) -> Result<(), String> {
    if state.test
        && let Some(control) = env::var_os("KADR_DESKTOP_TEST_CLIPBOARD")
    {
        if fs::read(&control).map_err(display_error)? == b"fail" {
            return Err("Clipboard is busy".into());
        }
        return fs::write(control, capture::png(image)?).map_err(display_error);
    }
    export::copy(image)
}

#[tauri::command]
async fn editor_copy_text(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    text: String,
) -> Result<(), String> {
    check(&window, EDITOR, "editor.html")?;
    if text.encode_utf16().count() > 1_000_000 {
        return Err("Invalid OCR text".into());
    }
    if state.test
        && let Some(control) = env::var_os("KADR_DESKTOP_TEST_CLIPBOARD")
    {
        return fs::write(control, text).map_err(display_error);
    }
    export::copy_text(&text)
}

#[tauri::command]
async fn editor_settings(window: WebviewWindow) -> Result<(), String> {
    check(&window, EDITOR, "editor.html")?;
    show_settings(window.app_handle()).map_err(display_error)
}

#[tauri::command]
fn editor_close(window: WebviewWindow) -> Result<(), String> {
    check(&window, EDITOR, "editor.html")?;
    window.destroy().map_err(display_error)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    shortcuts: Shortcuts,
    defaults: Shortcuts,
    startup: bool,
    startup_available: bool,
    hotkey_error: &'static str,
}

#[tauri::command]
fn settings_current(window: WebviewWindow, state: State<'_, Runtime>) -> Result<Status, String> {
    check(&window, SETTINGS, "settings.html")?;
    Ok(Status {
        shortcuts: state.settings.lock().unwrap().shortcuts.clone(),
        defaults: Shortcuts::default(),
        startup: state.startup_available && preferences::startup_enabled(),
        startup_available: state.startup_available,
        hotkey_error: if state.hook.is_some() || state.test {
            ""
        } else {
            HOTKEY_ERROR
        },
    })
}

#[tauri::command]
fn settings_recording(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    active: bool,
) -> Result<bool, String> {
    check(&window, SETTINGS, "settings.html")?;
    if active && !state.test && !window.is_focused().map_err(display_error)? {
        return Ok(false);
    }
    pause(&state, active)?;
    Ok(true)
}

#[tauri::command]
fn settings_assign(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    mode: CaptureMode,
    shortcut: Shortcut,
) -> Result<&'static str, String> {
    check(&window, SETTINGS, "settings.html")?;
    let result = (|| {
        if shortcut.validate().is_err() {
            return Ok("reserved");
        }
        let mut settings = state.settings.lock().unwrap();
        let mut updated = settings.clone();
        match mode {
            CaptureMode::Quick => updated.shortcuts.quick = shortcut,
            CaptureMode::Editor => updated.shortcuts.editor = shortcut,
        }
        if updated.shortcuts.conflicts() {
            return Ok("conflict");
        }
        if let Some(hook) = &state.hook {
            hook.set(updated.shortcuts.clone())?;
        } else if !state.test {
            return Err(HOTKEY_ERROR.into());
        }
        if let Err(error) = updated.save(&state.file) {
            if let Some(hook) = &state.hook {
                let _ = hook.set(settings.shortcuts.clone());
            }
            return Err(error);
        }
        *settings = updated;
        drop(settings);
        update_menu(window.app_handle()).map_err(display_error)?;
        Ok("saved")
    })();
    pause(&state, false)?;
    result
}

#[tauri::command]
fn settings_startup(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    enabled: bool,
) -> Result<bool, String> {
    check(&window, SETTINGS, "settings.html")?;
    if !state.startup_available {
        return Err("Startup setting unavailable".into());
    }
    preferences::startup(enabled).map_err(display_error)?;
    if preferences::startup_enabled() != enabled {
        return Err("Windows did not apply startup preference".into());
    }
    Ok(enabled)
}

#[tauri::command]
fn settings_capture(
    window: WebviewWindow,
    state: State<'_, Runtime>,
    mode: CaptureMode,
) -> Result<(), String> {
    check(&window, SETTINGS, "settings.html")?;
    pause(&state, false)?;
    window.hide().map_err(display_error)?;
    start_capture(window.app_handle(), mode);
    Ok(())
}

fn hook_event(app: &AppHandle, event: Event) {
    if app.try_state::<Runtime>().is_none() {
        return;
    }
    match event {
        Event::Hit(mode) => start_capture(app, mode),
        Event::Record(mask) => {
            if app.state::<Runtime>().recording.load(Ordering::Acquire)
                && app
                    .get_webview_window(SETTINGS)
                    .is_some_and(|window| window.is_focused().unwrap_or(false))
            {
                let _ = app.emit_to(SETTINGS, "kadr-printscreen", mask);
            }
        }
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let profile = if cfg!(debug_assertions) {
        env::var_os("KADR_DESKTOP_TEST_PROFILE")
    } else {
        None
    };
    let test = profile.is_some();
    let file = profile
        .map(PathBuf::from)
        .unwrap_or(app.path().data_dir()?.join("Кадр"))
        .join("settings.json");
    let mut settings = Preferences::load(&file);
    let startup_available = !test && preferences::startup_available();
    if startup_available {
        if settings.startup_initialized {
            if let Err(error) = preferences::migrate_startup() {
                eprintln!("{error}");
            }
        } else {
            preferences::startup(true)?;
            settings.startup_initialized = true;
            settings.save(&file)?;
        }
    }
    let hook = if test {
        None
    } else {
        let app = app.handle().clone();
        match Hotkey::start(settings.shortcuts.clone(), move |event| {
            let callback = app.clone();
            let _ = app.run_on_main_thread(move || hook_event(&callback, event));
        }) {
            Ok(hook) => Some(hook),
            Err(error) => {
                eprintln!("{error}");
                None
            }
        }
    };
    app.manage(Runtime {
        settings: Mutex::new(settings),
        file,
        hook,
        test,
        startup_available,
        recording: AtomicBool::new(false),
        grabbing: AtomicBool::new(false),
        frame: Mutex::new(None),
        toast: Mutex::new(None),
        sequence: AtomicU32::new(0),
        snapshots: Mutex::new(HashMap::new()),
        exports: Mutex::new(HashSet::new()),
    });
    TrayIconBuilder::with_id(TRAY)
        .icon(
            app.default_window_icon()
                .ok_or("Missing tray icon")?
                .clone(),
        )
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quick" => start_capture(app, CaptureMode::Quick),
            CAPTURE => start_capture(app, CaptureMode::Editor),
            SETTINGS => {
                if let Err(error) = show_settings(app) {
                    eprintln!("{error}");
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                start_capture(tray.app_handle(), CaptureMode::Editor);
            }
        })
        .build(app)?;
    update_menu(app.handle())?;
    if test || env::args().any(|arg| arg == "--settings") {
        show_settings(app.handle())?;
    }
    Ok(())
}

fn main() {
    let builder = tauri::Builder::default();
    let builder = if cfg!(debug_assertions) && env::var_os("KADR_DESKTOP_TEST_PROFILE").is_some() {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Err(error) = show_settings(app) {
                eprintln!("{error}");
            }
        }))
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .setup(setup)
        .on_window_event(|window, event| {
            let app = window.app_handle();
            let state = app.state::<Runtime>();
            match event {
                WindowEvent::Focused(false) if window.label() == SETTINGS && !state.test => {
                    if let Err(error) = pause(&state, false) {
                        eprintln!("{error}");
                    }
                }
                WindowEvent::Destroyed if window.label().starts_with(CAPTURE) => {
                    clear_frame(&state, window.label());
                }
                WindowEvent::Destroyed if window.label().starts_with(TOAST) => {
                    let mut toast = state.toast.lock().unwrap();
                    if toast.as_deref() == Some(window.label()) {
                        toast.take();
                    }
                }
                WindowEvent::Destroyed => {
                    state.snapshots.lock().unwrap().remove(window.label());
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            capture_image,
            capture_ready,
            capture_select,
            capture_cancel,
            editor_snapshot,
            editor_save,
            editor_copy,
            editor_copy_text,
            editor_settings,
            editor_close,
            settings_current,
            settings_recording,
            settings_assign,
            settings_startup,
            settings_capture
        ])
        .build(tauri::generate_context!())
        .expect("Could not start Kadr")
        .run(|_, event| {
            if let RunEvent::ExitRequested {
                api, code: None, ..
            } = event
            {
                api.prevent_exit();
            }
        });
}
