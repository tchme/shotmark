# Shotmark

Shotmark (Кадр) is a build-free Chromium Manifest V3 extension and a Rust/Tauri app for Windows screenshots, annotation, and local OCR. Load the extension from `chrome://extensions` in Developer mode. Check modified JavaScript with `node --check <file>`, run the browser suite with `npm test`, and run the Rust tests with `npm --prefix desktop test`.

Commit finished changes after the tests pass. Push only when explicitly requested.

- [README.md](README.md) — installation and user workflow.
- [docs/development.md](docs/development.md) — entry points, runtime assets and verification.
- [docs/bugs.md](docs/bugs.md) — verified Chromium and OCR pitfalls.
- [docs/desktop.md](docs/desktop.md) — Windows capture, hotkeys, installation, and packaging.
