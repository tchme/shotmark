# Windows desktop app

Kadr captures one region of the display under the pointer. It starts in the notification area, uses Print Screen by default, and enables launch at sign-in on the first run of the installed app. Set a different shortcut or turn off launch at sign-in from **Настройки**. A shortcut without modifiers replaces that key while Kadr is running. The Win32 helper leaves Win+Shift+S, Win+L, and Ctrl+Alt+Delete to Windows. Operating-system input on a locked or secure desktop is outside the app's capture session.

## Run and build

Use Windows x64, Node.js 22.12 or later, the in-box .NET Framework 4.x x64 C# compiler, and Windows PowerShell. From the repository root:

```powershell
cd desktop
npm ci
npm start
npm test
npm run build
```

The first launch or build can download Electron and packaging tools. The installer lands in `desktop/dist/Kadr-Setup-<version>-x64.exe`. The app uses a per-user NSIS installer. Normal uninstallation removes its login entry. Updates retain the login entry and settings. This build has no Authenticode signature.

## Runtime and verification

`main.cjs` owns the tray, settings and capture windows, local URL handler, and clipboard/file operations. The isolated preload exposes separate IPC methods for capture, editor, and settings. The editor uses the existing drawing tools, word layer, and packaged Tesseract assets. The Windows app takes its initial crop in the capture overlay and keeps the editor's OCR over the current image.

`native/Hotkey.cs` is a child process with a Win32 low-level keyboard hook and a Windows message loop. It sends a notification for the configured shortcut. During assignment, it sends the modifier mask for Print Screen while leaving ordinary keys available to the settings window. It exits when Electron closes the input stream. No keystroke history is written.

PNG saving uses the system file picker and writes to a temporary file in the destination directory before renaming it into place. Clipboard export uses the asynchronous Electron ClipboardItem API, verifies the image read back from the platform, and retries once after a failed write or a mismatch. The editor closes after either image export is confirmed.

The desktop test uses a synthetic capture fixture, an isolated profile, a blocked HTTP network, and simulated clipboard results. It checks cancel, selection, the offline Russian and English OCR layer, character selection, shortcut settings, and success/failure of image export. For a live check, run the installed app, press Print Screen over a desktop app, verify Win+Shift+S separately, try an alternate shortcut, and confirm the restored behavior after quitting from the tray. Also check a physical capture under each display scale in use.
