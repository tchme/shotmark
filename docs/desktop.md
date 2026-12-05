# Windows desktop app

Kadr captures one region of the display under the pointer. Print Screen copies the selected region to the clipboard and shows a temporary Kadr card above the taskbar on the captured display. Alt+Print Screen opens the region in the editor. Set both shortcuts and the launch preference in **Настройки**. Kadr starts in the notification area and enables launch at sign-in on the first run of the installed app. A shortcut without modifiers replaces that key while Kadr is running. The Win32 hook leaves Win+Shift+S, Win+L, and Ctrl+Alt+Delete to Windows. Kadr operates on the interactive desktop.

The editor and settings open in the center of the display under the pointer. Hold Ctrl and scroll over the screenshot to zoom around the point under the pointer, within the scrollable image bounds.

## Run and build

Use Windows x64, the Rust MSVC toolchain, Microsoft C++ Build Tools with the Windows SDK, WebView2, and Node.js. From the repository root:

```powershell
cd desktop
npm ci
npm start
npm test
npm run build
```

Tauri builds a per-user NSIS installer under `target/release/bundle/nsis/` or the corresponding directory under `CARGO_TARGET_DIR`. The app uses the system WebView2 Runtime. The installer downloads its bootstrapper if necessary. This build has no Authenticode signature.

To replace the Electron 0.1.x installation, quit and uninstall the old app before installing the Rust build. Both use `%APPDATA%/Кадр/settings.json` for shortcuts. An existing custom shortcut remains assigned to the editor. A profile using the old Print Screen default gets the new defaults for both modes. The Electron uninstaller removes its launch-at-sign-in entry. Check the launch option in the Rust app after switching. Uninstalling the Rust build clears its own startup registration and leaves the settings file.

## Runtime and verification

`src/main.rs` owns the tray, windows, and role-checked IPC. The bridge in `src/bridge.js` uses binary messages for PNGs. The frontend build copies the shared editor, drawing tools, word layer, and packaged Tesseract assets into the app. OCR runs locally in WebView2.

`src/capture.rs` captures the selected display in physical pixels with Win32 GDI before showing the overlay. The overlay supplies normalized crop coordinates. `src/hotkey.rs` owns the thread that receives Win32 keyboard events and only reports matching shortcuts. The app does not write a keystroke history.

PNG saving uses the system file picker and atomically renames a temporary file in the destination directory. Clipboard export verifies the image read back from Windows and retries once on failure. The editor closes after either image export is confirmed.

Run `npm test` in `desktop/` for the Rust tests. For the WebView2 regression test, first run `npm ci` in the repository root to install Playwright. From `desktop/`, run `node assets.cjs`, `cargo build --locked`, and `node test/webview.cjs <absolute path to the debug executable>`. The test uses a synthetic capture, a temporary profile, and a simulated clipboard. Test the physical Print Screen and Alt+Print Screen shortcuts, Win+Shift+S, and capture at each display scale separately.
