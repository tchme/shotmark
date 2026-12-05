const desktop = globalThis.kadrDesktop.settings
const controls = ['quick', 'editor'].map(mode => ({
  mode,
  bind: document.getElementById(`bind-${mode}`),
  reset: document.getElementById(`reset-${mode}`)
}))
const startup = document.getElementById('startup')
const status = document.getElementById('status')
const simpleKeys = {
  Backspace: 8, Tab: 9, Enter: 13, Pause: 19, CapsLock: 20, Space: 32, PageUp: 33, PageDown: 34,
  End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, PrintScreen: 44,
  Insert: 45, Delete: 46, ContextMenu: 93, NumLock: 144, ScrollLock: 145,
  NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
  Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192,
  BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222, IntlBackslash: 226,
  BrowserBack: 166, BrowserForward: 167, BrowserRefresh: 168, BrowserStop: 169,
  BrowserSearch: 170, BrowserFavorites: 171, BrowserHome: 172, AudioVolumeMute: 173, AudioVolumeDown: 174,
  AudioVolumeUp: 175, MediaTrackNext: 176, MediaTrackPrevious: 177, MediaStop: 178, MediaPlayPause: 179
}
const caps = { Space: 'Пробел', PrintScreen: 'Print Screen', ArrowLeft: '←', ArrowUp: '↑', ArrowRight: '→', ArrowDown: '↓' }
let defaults
let shortcuts
let available = false
let recording = null
let pending = false

function show(message, error = false) {
  status.textContent = message
  status.toggleAttribute('data-error', error)
}

function render() {
  for (const { mode, bind, reset } of controls) {
    const active = recording === mode
    const selected = shortcuts[mode]
    bind.textContent = active ? 'Ожидаем клавишу…' : selected.label
    bind.setAttribute('aria-pressed', active)
    bind.disabled = pending || !available
    reset.disabled = pending || !available ||
      (!active && selected.vk === defaults[mode].vk && selected.mask === defaults[mode].mask)
  }
}

function readKey(event) {
  let { code } = event
  if (code === 'NumpadEnter') code = 'Enter'
  if (/^Numpad[0-9]$/.test(code) && /^\d$/.test(event.key))
    return { vk: 96 + Number(event.key), name: `Num ${event.key}` }
  if (code.startsWith('Numpad') && Object.hasOwn(simpleKeys, event.key)) code = event.key
  if (/^Key[A-Z]$/.test(code)) return { vk: code.charCodeAt(3), name: code.slice(3) }
  if (/^Digit[0-9]$/.test(code)) return { vk: code.charCodeAt(5), name: code.slice(5) }
  if (/^F(?:[1-9]|1\d|2[0-4])$/.test(code)) return { vk: 111 + Number(code.slice(1)), name: code }
  if (!simpleKeys[code]) return null
  return { vk: simpleKeys[code], name: caps[code] ?? (event.key === 'Unidentified' ? code : event.key) }
}

async function setRecording(mode) {
  recording = mode
  render()
  try {
    if (!await desktop.recording(Boolean(mode))) throw new Error('Hotkey recording could not start')
    if (mode && recording === mode) show('Нажмите клавишу или сочетание. Esc отменяет назначение.')
  } catch {
    recording = null
    render()
    show('Не удалось изменить горячую клавишу. Перезапустите «Кадр».', true)
  }
}

async function assign(mode, shortcut) {
  if (pending) return
  pending = true
  recording = null
  render()
  try {
    const result = await desktop.assign(mode, shortcut)
    if (result === 'conflict') {
      show('Это сочетание уже назначено другому режиму снимка.', true)
      return
    }
    if (result !== 'saved') {
      show('Это сочетание зарезервировано. Текущая клавиша сохранена.', true)
      return
    }
    shortcuts[mode] = shortcut
    show(`${mode === 'quick' ? 'Снимок' : 'Снимок с редактором'} — ${shortcut.label}.`)
  } catch {
    show('Не удалось сохранить горячую клавишу. Попробуйте ещё раз.', true)
  } finally {
    pending = false
    render()
  }
}

function printScreen(mask) {
  if (!recording) return
  const modifiers = ['Ctrl', 'Alt', 'Shift', 'Win'].filter((_label, index) => mask & (1 << index))
  void assign(recording, { vk: 44, mask, label: [...modifiers, 'Print Screen'].join('+') })
}

desktop.onPrintScreen(printScreen)
for (const { mode, bind, reset } of controls) {
  bind.addEventListener('click', () => void setRecording(recording === mode ? null : mode))
  reset.addEventListener('click', () => void assign(mode, defaults[mode]))
}
document.getElementById('capture').addEventListener('click', () => desktop.capture('editor'))
window.addEventListener('blur', () => {
  if (!recording) return
  recording = null
  render()
  show('Назначение отменено.')
})
window.addEventListener('keydown', event => {
  if (!recording || event.repeat) return
  event.preventDefault()
  if (event.key === 'Escape') {
    void setRecording(null)
    show('Назначение отменено.')
    return
  }
  const key = readKey(event)
  if (!key) return
  const labels = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Win']
  const mask = labels.reduce((value, label, index) => label ? value | (1 << index) : value, 0)
  if (key.vk === 44) printScreen(mask)
  else void assign(recording, { vk: key.vk, mask, label: [...labels.filter(Boolean), key.name].join('+') })
})

startup.addEventListener('change', async () => {
  startup.disabled = true
  const requested = startup.checked
  try {
    startup.checked = await desktop.startup(requested)
    show(requested ? 'Запуск при входе включён.' : 'Запуск при входе выключен.')
  } catch {
    startup.checked = !requested
    show('Windows не применила настройку автозапуска.', true)
  } finally { startup.disabled = false }
})

desktop.current().then(settings => {
  shortcuts = settings.shortcuts
  defaults = settings.defaults
  startup.checked = settings.startup
  startup.disabled = !settings.startupAvailable
  available = !settings.hotkeyError
  if (settings.hotkeyError) show(settings.hotkeyError, true)
  render()
}).catch(() => show('Не удалось загрузить настройки.', true))
