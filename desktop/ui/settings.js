const desktop = globalThis.kadrDesktop.settings
const bind = document.getElementById('bind')
const reset = document.getElementById('reset')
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
const initial = { vk: 44, mask: 0, label: 'Print Screen' }
let selected = initial
let recording = false
let pending = false

function show(message, error = false) {
  status.textContent = message
  status.toggleAttribute('data-error', error)
}

function render() {
  bind.textContent = recording ? 'Ожидаем клавишу…' : selected.label
  bind.setAttribute('aria-pressed', recording)
  reset.disabled = !recording && selected.vk === 44 && selected.mask === 0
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

async function setRecording(active) {
  recording = active
  render()
  try {
    if (!await desktop.recording(active)) throw new Error('Hotkey recording could not start')
    if (active && recording) show('Нажмите клавишу или сочетание. Esc отменяет назначение.')
  } catch {
    recording = false
    render()
    show('Не удалось изменить горячую клавишу. Перезапустите «Кадр».', true)
  }
}

async function assign(shortcut) {
  if (pending) return
  pending = true
  recording = false
  render()
  try {
    if (!await desktop.assign(shortcut)) {
      show('Это сочетание зарезервировано. Текущая клавиша сохранена.', true)
      return
    }
    selected = shortcut
    show(`Снимок области: ${selected.label}.`)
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
  void assign({ vk: 44, mask, label: [...modifiers, 'Print Screen'].join('+') })
}

desktop.onPrintScreen(printScreen)
bind.addEventListener('click', () => { if (!pending) void setRecording(!recording) })
reset.addEventListener('click', () => void assign(initial))
document.getElementById('capture').addEventListener('click', desktop.capture)
window.addEventListener('blur', () => {
  if (!recording) return
  recording = false
  render()
  show('Назначение отменено.')
})
window.addEventListener('keydown', event => {
  if (!recording || event.repeat) return
  event.preventDefault()
  if (event.key === 'Escape') {
    void setRecording(false)
    show('Назначение отменено.')
    return
  }
  const key = readKey(event)
  if (!key) return
  const labels = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Win']
  const mask = labels.reduce((value, label, index) => label ? value | (1 << index) : value, 0)
  if (key.vk === 44) printScreen(mask)
  else void assign({ vk: key.vk, mask, label: [...labels.filter(Boolean), key.name].join('+') })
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
  selected = settings.shortcut
  startup.checked = settings.startup
  startup.disabled = !settings.startupAvailable
  bind.disabled = Boolean(settings.hotkeyError)
  if (settings.hotkeyError) show(settings.hotkeyError, true)
  render()
}).catch(() => show('Не удалось загрузить настройки.', true))
