const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { chromium } = require('playwright')

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(check, label, timeout = 12000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const result = await check()
    if (result) return result
    await delay(80)
  }
  throw new Error(label)
}

async function makeFixture(output) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 660 } })
    await page.setContent('<meta charset="utf-8"><body style="padding:55px;font:700 56px Arial;background:white">' +
      '<div style="position:fixed;left:8px;top:8px;width:100px;height:40px;background:#2760d4"></div>' +
      'Заметки о путешествии<br>Next stop: Riverside Station')
    await page.screenshot({ path: output })
  } finally { await browser.close() }
}

async function run(executable) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'kadr-webview-'))
  const fixture = path.join(folder, 'fixture.png')
  const save = path.join(folder, 'save.txt')
  const clipboard = path.join(folder, 'clipboard.txt')
  const png = path.join(folder, 'saved.png')
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  const endpoint = `http://127.0.0.1:${port}`
  let app, browser
  try {
    await makeFixture(fixture)
    await Promise.all([writeFile(save, ''), writeFile(clipboard, '')])
    app = spawn(executable, ['--settings'], {
      windowsHide: true,
      env: {
        ...process.env,
        KADR_DESKTOP_TEST_IMAGE: fixture,
        KADR_DESKTOP_TEST_PROFILE: folder,
        KADR_DESKTOP_TEST_SAVE: save,
        KADR_DESKTOP_TEST_CLIPBOARD: clipboard,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`
      },
      stdio: ['ignore', 'ignore', 'inherit']
    })
    app.on('error', error => console.error(error))
    await until(() => fetch(endpoint + '/json/version').then(r => r.ok, () => false), 'WebView2 CDP unavailable', 20000)
    browser = await chromium.connectOverCDP(endpoint)
    const pages = () => browser.contexts().flatMap(context => context.pages())
    const window = name => until(
      () => pages().find(page => !page.isClosed() && page.url().endsWith('/' + name)),
      'Window did not open: ' + name
    )
    async function closes(page, action) {
      const closed = page.waitForEvent('close', { timeout: 10000 })
      try { await action() }
      catch (error) { if (!page.isClosed()) throw error }
      await closed
    }
    async function beginSelection(overlay) {
      await overlay.waitForFunction(() => document.getElementById('image').naturalWidth > 0)
      const viewport = await overlay.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      await overlay.mouse.move(viewport.width * .03, viewport.height * .03)
      await overlay.mouse.down()
      await overlay.mouse.move(viewport.width * .8, viewport.height * .45, { steps: 4 })
    }
    async function selectRegion(settings) {
      await settings.locator('#capture').evaluate(button => button.click())
      const overlay = await window('capture.html')
      await beginSelection(overlay)
      await closes(overlay, () => overlay.mouse.up())
      const editor = await window('editor.html')
      await editor.locator('#surface').waitFor()
      return editor
    }

    const settings = await window('settings.html')
    const quickBinding = settings.locator('#bind-quick')
    const editorBinding = settings.locator('#bind-editor')
    const labelIs = (id, label) => settings.waitForFunction(
      ([id, label]) => document.getElementById(id).textContent === label, [id, label]
    )
    async function bind(mode, key) {
      await settings.locator('#bind-' + mode).evaluate(button => button.click())
      await settings.waitForFunction(() => document.getElementById('status').textContent.includes('Нажмите клавишу'))
      await settings.evaluate(key => window.dispatchEvent(new KeyboardEvent('keydown', {
        code: key, key, ctrlKey: true, shiftKey: true, cancelable: true
      })), key)
    }
    await settings.locator('#bind-quick:not([disabled])').waitFor()
    assert.equal(await quickBinding.textContent(), 'Print Screen')
    assert.equal(await editorBinding.textContent(), 'Alt+Print Screen')
    await bind('editor', 'F8')
    await labelIs('bind-editor', 'Ctrl+Shift+F8')
    await bind('quick', 'F8')
    await settings.waitForFunction(() => document.getElementById('status').textContent.includes('другому режиму'))
    assert.equal(await quickBinding.textContent(), 'Print Screen')
    await bind('quick', 'F9')
    await labelIs('bind-quick', 'Ctrl+Shift+F9')
    const savedBindings = JSON.parse(await readFile(path.join(folder, 'settings.json'), 'utf8'))
    assert.equal(savedBindings.quick.vk, 120)
    assert.equal(savedBindings.editor.vk, 119)
    await settings.locator('#reset-quick').click()
    await labelIs('bind-quick', 'Print Screen')
    await settings.locator('#reset-editor').click()
    await labelIs('bind-editor', 'Alt+Print Screen')

    await settings.evaluate(() => window.kadrDesktop.settings.capture('quick'))
    const cancelled = await window('capture.html')
    await beginSelection(cancelled)
    await closes(cancelled, () => cancelled.keyboard.down('Escape'))
    assert.equal(await readFile(clipboard, 'utf8'), '')
    assert.equal(pages().some(page => page.url().endsWith('/toast.html')), false)

    await writeFile(clipboard, 'fail')
    await settings.evaluate(() => window.kadrDesktop.settings.capture('quick'))
    const quick = await window('capture.html')
    await beginSelection(quick)
    await quick.mouse.up()
    await quick.waitForFunction(() => document.getElementById('instruction').textContent.includes('Не удалось скопировать'))
    assert.equal(pages().some(page => page.url().endsWith('/toast.html')), false)
    assert.equal(await readFile(clipboard, 'utf8'), 'fail')
    await writeFile(clipboard, '')
    await beginSelection(quick)
    await closes(quick, () => quick.mouse.up())
    const toast = await window('toast.html')
    assert.equal(await toast.getByRole('status').textContent(), 'Скриншот сделан и сохранён в буфер')
    assert.equal(pages().some(page => page.url().endsWith('/editor.html')), false)
    const quickCrop = await settings.evaluate(async encoded => {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      context.drawImage(bitmap, 0, 0)
      return { width: bitmap.width, height: bitmap.height, pixel: [...context.getImageData(0, 0, 1, 1).data] }
    }, (await readFile(clipboard)).toString('base64'))
    assert(Math.abs(quickCrop.width - 924) <= 3 && Math.abs(quickCrop.height - 277) <= 3, 'Unexpected quick crop size')
    assert.deepEqual(quickCrop.pixel, [39, 96, 212, 255])
    await toast.waitForEvent('close', { timeout: 5000 })

    await settings.locator('#capture').evaluate(button => button.click())
    const firstCapture = await window('capture.html')
    await firstCapture.waitForFunction(() => document.getElementById('image').naturalWidth > 0)
    await firstCapture.mouse.click(10, 10)
    assert.equal(firstCapture.isClosed(), false)
    await closes(firstCapture, () => firstCapture.keyboard.down('Escape'))

    let editor = await selectRegion(settings)
    editor.on('console', message => { if (message.type() === 'error') console.error(message.text()) })
    await editor.context().route(/^https?:\/\/(?!tauri\.localhost|ipc\.localhost)/, route => route.abort())
    assert.equal(await editor.locator('#save-disk').isHidden(), true)
    const zoomLabel = editor.locator('#zoom-fit')
    const initialZoom = await zoomLabel.textContent()
    await editor.locator('#viewport').hover()
    await editor.mouse.wheel(0, -120)
    assert.equal(await zoomLabel.textContent(), initialZoom)
    await editor.keyboard.down('Control')
    try {
      await editor.mouse.wheel(0, -120)
      await editor.waitForFunction(initial => parseFloat(document.getElementById('zoom-fit').textContent) > parseFloat(initial), initialZoom)
      await editor.mouse.wheel(0, 120)
      await editor.waitForFunction(initial => document.getElementById('zoom-fit').textContent === initial, initialZoom)
    } finally { await editor.keyboard.up('Control') }
    const viewport = editor.locator('#viewport')
    await viewport.evaluate(node => { node.style.maxHeight = '240px' })
    for (let i = 0; i < 3; i++) await editor.locator('#zoom-in').click()
    await viewport.evaluate(node => node.scrollTo(200, 100))
    const bounds = await viewport.boundingBox()
    const pointer = { x: bounds.x + bounds.width * .7, y: bounds.y + bounds.height * .6 }
    const surface = editor.locator('#surface')
    const before = await surface.boundingBox()
    const anchor = { x: (pointer.x - before.x) / before.width, y: (pointer.y - before.y) / before.height }
    assert(anchor.x > 0 && anchor.x < 1 && anchor.y > 0 && anchor.y < 1)
    await editor.mouse.move(pointer.x, pointer.y)
    await editor.keyboard.down('Control')
    try {
      for (const delta of [-120, 120]) {
        const label = await zoomLabel.textContent()
        await editor.mouse.wheel(0, delta)
        await editor.waitForFunction(old => document.getElementById('zoom-fit').textContent !== old, label)
        const after = await surface.boundingBox()
        assert(Math.abs(after.x + anchor.x * after.width - pointer.x) < 2, 'horizontal cursor anchor moved')
        assert(Math.abs(after.y + anchor.y * after.height - pointer.y) < 2, 'vertical cursor anchor moved')
      }
    } finally { await editor.keyboard.up('Control') }
    await viewport.evaluate(node => { node.style.maxHeight = '' })
    await zoomLabel.click()
    await editor.locator('#recognize').click()
    await editor.waitForFunction(() => document.getElementById('recognized-text').value.includes('Riverside'), undefined, { timeout: 30000 })
    assert.match(await editor.locator('#recognized-text').inputValue(), /Заметки/i)
    const selected = await editor.locator('#ocr-layer').evaluate(layer => {
      const word = [...layer.querySelectorAll('.ocr-word')].find(node => node.textContent.trim())
      if (!word) return ''
      const node = document.createTreeWalker(word, NodeFilter.SHOW_TEXT).nextNode()
      const range = document.createRange()
      range.setStart(node, 0)
      range.setEnd(node, 1)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      return getSelection().toString()
    })
    assert.equal(selected.length, 1)
    await editor.locator('#copy-text').click()
    await editor.waitForFunction(() => document.getElementById('status').textContent === 'Текст скопирован')
    assert.match(await readFile(clipboard, 'utf8'), /Riverside/)
    assert.equal(editor.isClosed(), false)

    await editor.locator('#save-image').click()
    await editor.waitForFunction(() => document.getElementById('status').textContent === 'Сохранение отменено')
    assert.equal(editor.isClosed(), false)
    await editor.locator('[data-tool="pen"]').click()
    await editor.locator('[data-drawing="underline"]').click()
    const preview = await editor.locator('#preview').boundingBox()
    await editor.mouse.move(preview.x + preview.width * .4, preview.y + preview.height * .6)
    await editor.mouse.down()
    await editor.mouse.move(preview.x + preview.width * .8, preview.y + preview.height * .8, { steps: 4 })
    await editor.mouse.up()
    await writeFile(save, png)
    await closes(editor, () => editor.locator('#save-image').click())
    const savedPixel = await settings.evaluate(async encoded => {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      context.drawImage(bitmap, 0, 0)
      return [...context.getImageData(Math.round(bitmap.width * .6), Math.round(bitmap.height * .6), 1, 1).data]
    }, (await readFile(png)).toString('base64'))
    assert.deepEqual(savedPixel, [32, 169, 119, 255])

    editor = await selectRegion(settings)
    await writeFile(clipboard, 'fail')
    await editor.locator('#copy-image').click()
    await editor.waitForFunction(() => document.getElementById('status').hasAttribute('data-error'))
    assert.equal(editor.isClosed(), false)
    await writeFile(clipboard, '')
    await closes(editor, () => editor.locator('#copy-image').click())
    assert.equal((await readFile(clipboard)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    console.log('WebView2 quick capture, toast, editor, hotkey settings, offline Russian/English OCR and export passed.')
  } finally {
    if (app && app.exitCode === null && app.pid) {
      const closed = once(app, 'exit')
      app.kill()
      await Promise.race([closed, delay(6000)])
    }
    if (browser?.isConnected()) await browser.close().catch(() => {})
    await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
}

if (process.argv.length !== 3) throw new Error('Provide the path to the debug Kadr executable')
run(path.resolve(process.argv[2])).catch(error => {
  console.error(error)
  process.exitCode = 1
})
