const {
  app, BrowserWindow, Menu, Tray, screen, desktopCapturer, clipboard, ClipboardItem, dialog, ipcMain,
  nativeImage, protocol, session
} = require('electron')
const { readFile, mkdir, writeFile, rename, rm } = require('node:fs/promises')
const { existsSync } = require('node:fs')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
const { openHotkey } = require('./hotkey.cjs')
const { copyImage, saveImage } = require('./export.cjs')

const startURL = 'kadr://app'
const shared = app.isPackaged ? path.join(process.resourcesPath, 'shared') : path.resolve(__dirname, '..')
const icon = path.join(shared, 'icon.png')
const testMode = !app.isPackaged && process.env.KADR_DESKTOP_TEST === '1'
const defaultShortcut = { vk: 44, mask: 0, label: 'Print Screen' }
const sharedFiles = new Set([
  'editor.html', 'editor.css', 'editor.js', 'drawing.js', 'ocr.js', 'word-layer.js',
  'disk.js', 'snapshots.js', 'icon.png'
])
const uiFiles = new Set(['capture.html', 'capture.js', 'settings.html', 'settings.js', 'windows.css'])
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.gz': 'application/gzip'
}
const appId = 'io.github.tchme.shotmark'
const pages = { editor: 'editor.html', capture: 'capture.html', settings: 'settings.html' }
let tray
let preferences
let recording = false
let tasks = Promise.resolve()
let hotkey
let hotkeyError = ''
let settings
let capture
let grabbing = false
let starting = true
let quitting = false
const roles = new Map()

protocol.registerSchemesAsPrivileged([{
  scheme: 'kadr',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
}])
app.setName('Кадр')
app.setAppUserModelId(appId)
if (testMode && process.env.KADR_DESKTOP_TEST_PROFILE) app.setPath('userData', process.env.KADR_DESKTOP_TEST_PROFILE)

function serveFiles() {
  protocol.handle('kadr', async request => {
    const url = new URL(request.url)
    if (url.hostname !== 'app' || request.method !== 'GET') return new Response(null, { status: 404 })
    const asset = url.pathname.slice(1)
    let file
    if (uiFiles.has(asset)) file = path.join(__dirname, 'ui', asset)
    else if (sharedFiles.has(asset) || /^ocr\/[\w.-]+$/.test(asset)) file = path.join(shared, asset)
    if (!file) return new Response(null, { status: 404 })
    try {
      return new Response(await readFile(file), { headers: {
        'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
        'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'"
      } })
    } catch (error) {
      if (error.code === 'ENOENT') return new Response(null, { status: 404 })
      throw error
    }
  })
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
}

function windowFor(role, options, data = {}) {
  const win = new BrowserWindow({
    icon, show: false, autoHideMenuBar: true, backgroundColor: '#171f27',
    ...options,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false
    }
  })
  win.removeMenu()
  const { webContents } = win
  const id = webContents.id
  roles.set(id, { role, win, ...data })
  win.once('closed', () => roles.delete(id))
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  webContents.on('will-navigate', event => event.preventDefault())
  webContents.on('will-attach-webview', event => event.preventDefault())
  webContents.on('render-process-gone', () => win.close())
  return win
}

function receiver(event, label) {
  const state = roles.get(event.sender.id)
  if (state?.role !== label || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== `${startURL}/${pages[label]}`) throw new Error('Unrecognized Kadr window')
  return state
}

function handle(channel, operation) {
  const label = channel.split(':')[0]
  ipcMain.handle(channel, (event, ...args) => operation(receiver(event, label), ...args))
}

function listen(channel, operation) {
  const label = channel.split(':')[0]
  ipcMain.on(channel, event => {
    try { operation(receiver(event, label)) } catch (error) { console.error(error) }
  })
}

function serial(task) {
  const result = tasks.then(task)
  tasks = result.catch(() => {})
  return result
}

function validShortcut(value) {
  return value && Number.isInteger(value.vk) && value.vk >= 8 && value.vk <= 254 &&
    Number.isInteger(value.mask) && value.mask >= 0 && value.mask <= 15 &&
    typeof value.label === 'string' && value.label.length > 0 && value.label.length <= 64 &&
    !/[\u0000-\u001f]/.test(value.label)
}

function configLocation() {
  return path.join(app.getPath('userData'), 'settings.json')
}

async function loadPreferences() {
  try {
    const value = JSON.parse(await readFile(configLocation(), 'utf8'))
    return {
      shortcut: validShortcut(value.shortcut) ? value.shortcut : defaultShortcut,
      startupInitialized: value.startupInitialized === true
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(error)
    return { shortcut: defaultShortcut, startupInitialized: false }
  }
}

async function writePreferences(value) {
  const file = configLocation()
  const temp = file + '.' + randomUUID()
  await mkdir(path.dirname(file), { recursive: true })
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx' })
    await rename(temp, file)
    preferences = value
  } finally {
    await rm(temp, { force: true }).catch(console.error)
  }
}

const login = () => ({ name: appId, path: process.execPath, args: ['--background'] })
const startupAvailable = () => app.isPackaged
function loginEnabled() {
  return startupAvailable() && app.getLoginItemSettings(login()).openAtLogin
}

function status() {
  return { shortcut: preferences.shortcut, startup: loginEnabled(), startupAvailable: startupAvailable(), hotkeyError }
}

function updateMenu() {
  if (!tray || tray.isDestroyed()) return
  const captureLabel = hotkeyError ? 'Снять область' : `Снять область    ${preferences.shortcut.label}`
  tray.setToolTip(hotkeyError ? 'Кадр · горячая клавиша недоступна' : 'Кадр')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: captureLabel, click: () => void startCapture() },
    { label: 'Настройки', click: () => void showSettings() },
    { type: 'separator' },
    { label: 'Выйти', click: () => app.quit() }
  ]))
}

function notifyCapture(error) {
  console.error(error)
  if (tray && !tray.isDestroyed()) tray.displayBalloon({ title: 'Кадр', content: 'Не удалось снять экран. Попробуйте ещё раз.' })
}

async function screenshotFor(display) {
  if (testMode && process.env.KADR_DESKTOP_TEST_IMAGE)
    return nativeImage.createFromPath(process.env.KADR_DESKTOP_TEST_IMAGE)
  const { bounds, scaleFactor } = display
  const thumbnailSize = {
    width: Math.round(bounds.width * scaleFactor), height: Math.round(bounds.height * scaleFactor)
  }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
  const source = sources.find(item => item.display_id === String(display.id)) ??
    (screen.getAllDisplays().length === 1 && sources.length === 1 ? sources[0] : undefined)
  return source?.thumbnail
}

async function startCapture() {
  if (starting || recording || grabbing || capture || quitting) return
  grabbing = true
  try {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const image = await screenshotFor(display)
    if (quitting) return
    if (!image || image.isEmpty()) throw new Error('No matching display image')
    const win = windowFor('capture', {
      ...display.bounds, frame: false, resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, roundedCorners: false, thickFrame: false
    }, { image })
    capture = win
    win.once('closed', () => { if (capture === win) capture = undefined })
    win.once('ready-to-show', () => { win.show(); win.focus() })
    try {
      await win.loadURL(`${startURL}/capture.html`)
    } catch (error) {
      if (!win.isDestroyed()) win.close()
      throw error
    }
  } catch (error) {
    notifyCapture(error)
  } finally {
    grabbing = false
  }
}

async function showSettings() {
  if (settings && !settings.isDestroyed()) {
    if (settings.isMinimized()) settings.restore()
    settings.show()
    settings.focus()
    return
  }
  const win = windowFor('settings', { width: 510, height: 365, resizable: false, maximizable: false })
  settings = win
  win.once('closed', () => {
    if (settings === win) settings = undefined
    void serial(() => setRecording(false)).catch(console.error)
  })
  win.on('blur', () => void serial(() => setRecording(false)).catch(console.error))
  win.once('ready-to-show', () => win.show())
  try {
    await win.loadURL(`${startURL}/settings.html`)
  } catch (error) {
    if (!win.isDestroyed()) win.close()
    throw error
  }
}

async function openEditor(image) {
  const win = windowFor('editor', { width: 1230, height: 825, minWidth: 690, minHeight: 470 }, {
    snapshot: image.toPNG()
  })
  win.once('ready-to-show', () => win.show())
  try {
    await win.loadURL(`${startURL}/editor.html`)
  } catch (error) {
    if (!win.isDestroyed()) win.close()
    throw error
  }
}

async function setRecording(active) {
  if (typeof active !== 'boolean') throw new Error('Invalid recording state')
  if (active && !settings?.isFocused()) return false
  if (active === recording) return true
  if (active && !hotkey && !testMode) throw new Error('No hotkey helper')
  recording = active
  try {
    if (hotkey) await (active ? hotkey.pause() : hotkey.resume())
    return true
  } catch (error) {
    recording = false
    throw error
  }
}

async function assignShortcut(selected) {
  if (!validShortcut(selected)) return false
  const previous = preferences.shortcut
  if (hotkey ? !await hotkey.set(selected) : !testMode) return false
  try {
    await writePreferences({ ...preferences, shortcut: selected })
  } catch (error) {
    if (hotkey && !await hotkey.set(previous)) console.error('Could not restore the previous shortcut')
    throw error
  }
  updateMenu()
  return true
}

function pixelsFor(box, image) {
  if (!Array.isArray(box) || box.length !== 4 || box.some(n => !Number.isFinite(n) || n < 0 || n > 1) ||
      box[2] <= box[0] || box[3] <= box[1]) throw new Error('Invalid capture bounds')
  const { width, height } = image.getSize()
  const left = Math.floor(box[0] * width)
  const top = Math.floor(box[1] * height)
  return { x: left, y: top, width: Math.ceil(box[2] * width) - left, height: Math.ceil(box[3] * height) - top }
}

function validPng(data) {
  if (!(data instanceof Uint8Array) || data.byteLength < 24 || data.byteLength > 128 * 1024 * 1024)
    throw new Error('Invalid PNG payload')
  const bytes = Buffer.from(data)
  if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 80_000_000) throw new Error('Invalid PNG')
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) throw new Error('Invalid PNG')
  return { bytes, image }
}

function exporting(state, operation) {
  if (state.exporting) throw new Error('Export already in progress')
  state.exporting = true
  return Promise.resolve().then(operation).finally(() => { state.exporting = false })
}

function setupIPC() {
  handle('capture:image', ({ image }) => image.toDataURL())
  handle('capture:select', async (state, box) => {
    if (state.done || !state.image) throw new Error('Capture is no longer available')
    const rect = pixelsFor(box, state.image)
    if (rect.width < 2 || rect.height < 2) throw new Error('Capture is too small')
    const image = state.image.crop(rect)
    if (image.isEmpty()) throw new Error('Capture is empty')
    state.done = true
    state.image = undefined
    state.win.close()
    try { await openEditor(image) } catch (error) { notifyCapture(error) }
  })
  listen('capture:cancel', ({ win }) => win.close())
  handle('editor:snapshot', state => {
    if (!state.snapshot) throw new Error('Capture no longer available')
    const { snapshot } = state
    state.snapshot = undefined
    return new Uint8Array(snapshot)
  })
  handle('editor:save', (state, data, filename) => exporting(state, () => {
    if (typeof filename !== 'string' || filename.length > 100 ||
        !/^Кадр-[0-9-]+\.png$/.test(filename)) throw new Error('Invalid file name')
    return saveImage(dialog, app.getPath('downloads'), state.win, validPng(data).bytes, filename)
  }))
  handle('editor:copy', (state, data) => exporting(state, () => copyImage({ clipboard, ClipboardItem, nativeImage }, validPng(data))))
  handle('editor:copy-text', async (_state, text) => {
    if (typeof text !== 'string' || text.length > 1_000_000) throw new Error('Invalid OCR text')
    await clipboard.writeText(text)
    if ((await clipboard.readText()).replaceAll('\r\n', '\n') !== text.replaceAll('\r\n', '\n'))
      throw new Error('Clipboard did not receive OCR text')
  })
  handle('editor:settings', () => showSettings())
  listen('editor:close', ({ win }) => win.close())
  handle('settings:current', () => status())
  handle('settings:recording', (_state, active) => serial(() => setRecording(active)))
  handle('settings:assign', (_state, selected) => serial(async () => {
    try { return await assignShortcut(selected) }
    finally { await setRecording(false) }
  }))
  handle('settings:startup', (_state, active) => serial(() => {
    if (typeof active !== 'boolean' || !startupAvailable()) throw new Error('Startup setting unavailable')
    app.setLoginItemSettings({ ...login(), openAtLogin: active })
    if (loginEnabled() !== active) throw new Error('Windows did not apply startup preference')
    return active
  }))
  listen('settings:capture', ({ win }) => {
    win.hide()
    void startCapture()
  })
}

async function run() {
  serveFiles()
  setupIPC()
  preferences = await loadPreferences()
  if (startupAvailable() && !preferences.startupInitialized) {
    app.setLoginItemSettings({ ...login(), openAtLogin: true })
    await writePreferences({ ...preferences, startupInitialized: true })
  }
  if (!testMode) {
    const executable = app.isPackaged ? path.join(process.resourcesPath, 'Hotkey.exe')
      : path.join(__dirname, 'generated', 'Hotkey.exe')
    try {
      if (!existsSync(executable)) throw new Error('Hotkey.exe is missing')
      hotkey = openHotkey(executable, preferences.shortcut)
      hotkey.events.on('hit', () => void startCapture())
      hotkey.events.on('record', mask => {
        if (recording && settings?.isFocused()) settings.webContents.send('settings:printscreen', mask)
      })
      hotkey.events.on('failure', error => {
        console.error(error)
        hotkey = undefined
        recording = false
        hotkeyError = 'Горячая клавиша недоступна. Перезапустите «Кадр».'
        updateMenu()
      })
      await hotkey.ready
    } catch (error) {
      console.error(error)
      hotkeyError = 'Горячая клавиша недоступна. Перезапустите «Кадр».'
    }
  }
  tray = new Tray(icon)
  tray.on('click', () => void startCapture())
  updateMenu()
  starting = false
  if (process.argv.includes('--settings') || testMode) await showSettings()
}

if (testMode || app.requestSingleInstanceLock()) {
  app.on('second-instance', () => { if (!starting) void showSettings().catch(console.error) })
  app.on('window-all-closed', () => {})
  app.on('before-quit', () => {
    quitting = true
    hotkey?.stop()
    tray?.destroy()
  })
  app.whenReady().then(run).catch(error => {
    console.error(error)
    dialog.showErrorBox('Кадр', 'Не удалось запустить «Кадр».')
    app.quit()
  })
} else app.quit()
