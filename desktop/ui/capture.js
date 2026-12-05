const desktop = globalThis.kadrDesktop.capture
const selection = document.getElementById('selection')
const shade = document.getElementById('shade')
const image = document.getElementById('image')
const size = document.getElementById('size')
const instruction = document.getElementById('instruction')
const cancel = document.getElementById('cancel')
let from
let ready = false
let pending = false

function point(event) {
  const clamp = value => Math.max(0, Math.min(1, value))
  return { x: clamp(event.clientX / innerWidth), y: clamp(event.clientY / innerHeight) }
}

function bounds(event) {
  const to = point(event)
  return [Math.min(from.x, to.x), Math.min(from.y, to.y), Math.max(from.x, to.x), Math.max(from.y, to.y)]
}

function render([x, y, right, bottom]) {
  const width = right - x
  const height = bottom - y
  Object.assign(selection.style, {
    left: `${100 * x}%`, top: `${100 * y}%`, width: `${100 * width}%`, height: `${100 * height}%`
  })
  size.textContent = `${Math.round(width * image.naturalWidth)} × ${Math.round(height * image.naturalHeight)}`
  size.classList.toggle('inside', y * innerHeight < 38)
}

function reset() {
  from = undefined
  shade.hidden = instruction.hidden = false
  selection.hidden = true
}

document.body.addEventListener('pointerdown', event => {
  if (!ready || pending || event.button !== 0 || !event.isPrimary || cancel.contains(event.target)) return
  from = point(event)
  document.body.setPointerCapture(event.pointerId)
  render(bounds(event))
  shade.hidden = instruction.hidden = true
  selection.hidden = false
})
document.body.addEventListener('pointermove', event => { if (from && event.isPrimary) render(bounds(event)) })
document.body.addEventListener('pointercancel', reset)
document.body.addEventListener('pointerup', async event => {
  if (!from || !event.isPrimary) return
  const box = bounds(event)
  from = undefined
  if ((box[2] - box[0]) * image.naturalWidth < 2 || (box[3] - box[1]) * image.naturalHeight < 2) {
    reset()
    return
  }
  pending = true
  try {
    await desktop.select(box)
  } catch (error) {
    console.error(error)
    reset()
    instruction.textContent = error === 'clipboardUnavailable'
      ? 'Не удалось скопировать снимок. Попробуйте ещё раз.'
      : 'Не удалось обработать область. Попробуйте ещё раз.'
  } finally { pending = false }
})

cancel.addEventListener('click', () => { if (!pending) desktop.cancel() })
window.addEventListener('keydown', event => { if (!pending && event.key === 'Escape') desktop.cancel() })
desktop.image().then(async data => {
  image.src = data
  try { await image.decode() } finally { URL.revokeObjectURL(data) }
  ready = true
  desktop.ready()
}).catch(error => {
  console.error(error)
  instruction.textContent = 'Снимок недоступен. Нажмите Esc.'
  desktop.ready()
})
