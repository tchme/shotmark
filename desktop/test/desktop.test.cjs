const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { _electron: electron } = require('playwright')

test('native modifier and hit filter', () => {
  assert.match(execFileSync(path.resolve(__dirname, '../generated/Hotkey.exe'), ['--self-test'], {
    encoding: 'utf8', windowsHide: true
  }), /passed|ok/i)
})

test('desktop selection, OCR, settings, save and copy', { timeout: 100_000 }, async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'kadr-test-'))
  const fixture = path.join(temporary, 'fixture.png')
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '..')],
    env: {
      ...process.env, KADR_DESKTOP_TEST: '1', KADR_DESKTOP_TEST_PROFILE: temporary, KADR_DESKTOP_TEST_IMAGE: fixture
    }
  })
  app.process().stderr.on('data', data => process.stderr.write(data))
  const output = path.join(temporary, 'sample.png')
  async function actionThatCloses(page, action) {
    const closed = page.waitForEvent('close')
    try { await action() }
    catch (error) { if (!page.isClosed()) throw error }
    await closed
  }
  async function waitWindow(pageName) {
    const until = Date.now() + 12000
    do {
      const page = app.windows().find(candidate => candidate.url().endsWith('/' + pageName))
      if (page) return page
      await new Promise(resolve => setTimeout(resolve, 50))
    } while (Date.now() < until)
    throw new Error('Window did not open: ' + pageName)
  }
  async function grab(settings, small = false) {
    await settings.locator('#capture').click()
    const overlay = await waitWindow('capture.html')
    await overlay.waitForFunction(() => document.getElementById('image').naturalWidth > 0)
    const viewport = await overlay.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    await overlay.mouse.click(10, 10)
    assert.equal(overlay.isClosed(), false)
    if (small) {
      await actionThatCloses(overlay, () => overlay.keyboard.down('Escape'))
      return
    }
    await overlay.mouse.move(viewport.width * .03, viewport.height * .03)
    await overlay.mouse.down()
    await overlay.mouse.move(viewport.width * .8, viewport.height * .45, { steps: 4 })
    await actionThatCloses(overlay, () => overlay.mouse.up())
    const editor = await waitWindow('editor.html')
    await editor.locator('#surface').waitFor()
    return editor
  }
  async function reopenSettings() {
    await app.evaluate(({ app }) => app.emit('second-instance'))
    return waitWindow('settings.html')
  }
  try {
    let settings = await app.firstWindow()
    await settings.locator('#bind:not([disabled])').waitFor()
    assert.equal(await settings.locator('#bind').textContent(), 'Print Screen')
    await settings.locator('#bind').click()
    await settings.keyboard.press('Control+Shift+F8')
    await settings.waitForFunction(() => document.getElementById('bind').textContent === 'Ctrl+Shift+F8')
    await settings.locator('#reset').click()
    await settings.waitForFunction(() => document.getElementById('bind').textContent === 'Print Screen')
    const fixtureData = await app.evaluate(async ({ BrowserWindow, session }) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }))
      const fixture = new BrowserWindow({ width: 1200, height: 660, show: false, frame: false, webPreferences: { offscreen: true } })
      const html = '<meta charset="utf-8"><body style="padding:55px;font:700 56px Arial;background:white">' +
        'Заметки о путешествии<br>Next stop: Riverside Station'
      try {
        await fixture.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
        return (await fixture.capturePage()).toPNG().toString('base64')
      } finally { fixture.destroy() }
    })
    await writeFile(fixture, Buffer.from(fixtureData, 'base64'))
    settings = await reopenSettings()
    await grab(settings, true)
    settings = await reopenSettings()
    let editor = await grab(settings)
    editor.on('console', message => { if (message.type() === 'error') process.stderr.write(message.text() + '\n') })
    editor.on('pageerror', error => process.stderr.write(String(error) + '\n'))
    assert.equal(await editor.locator('#save-disk').isHidden(), true)
    await editor.locator('#recognize').click()
    await editor.waitForFunction(() => document.getElementById('recognized-text').value.includes('Riverside'), undefined, { timeout: 20_000 })
      .catch(async error => {
        const status = await editor.locator('#status').textContent()
        const ocr = await editor.locator('#recognized-text').inputValue()
        throw new Error(`OCR did not find the fixture text. Status: ${status}; result: ${ocr}`, { cause: error })
      })
    const text = await editor.locator('#recognized-text').inputValue()
    assert.match(text, /Заметки/i)
    const selection = await editor.locator('#ocr-layer').evaluate(layer => {
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
      let text
      while ((text = walker.nextNode())) {
        if (!text.data.trim()) continue
        const range = document.createRange()
        range.setStart(text, 0)
        range.setEnd(text, 1)
        getSelection().removeAllRanges()
        getSelection().addRange(range)
        return getSelection().toString()
      }
    })
    assert.equal(selection.length, 1)
    await app.evaluate(({ clipboard }) => {
      let copied = ''
      clipboard.writeText = async value => { copied = value }
      clipboard.readText = async () => copied.replaceAll('\n', '\r\n')
    })
    await editor.locator('#copy-text').click()
    await editor.waitForFunction(() => document.getElementById('status').textContent === 'Текст скопирован')
    assert.equal(editor.isClosed(), false)
    await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true }) })
    await editor.locator('#save-image').click()
    await editor.waitForFunction(() => document.getElementById('status').textContent === 'Сохранение отменено')
    assert.equal(editor.isClosed(), false)
    await app.evaluate(({ dialog }, output) => { dialog.showSaveDialog = async () => ({ filePath: output }) }, output)
    await actionThatCloses(editor, () => editor.locator('#save-image').click())
    assert.equal((await readFile(output)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')

    settings = await reopenSettings()
    editor = await grab(settings)
    await app.evaluate(({ clipboard }) => {
      assertClipboardMethod('write')
      assertClipboardMethod('read')
      clipboard.write = async () => {}
      clipboard.read = async () => []
      function assertClipboardMethod(name) {
        if (typeof clipboard[name] !== 'function') throw new Error(`Clipboard API missing: ${name}`)
      }
    })
    await editor.locator('#copy-image').click()
    await editor.waitForFunction(() => document.getElementById('status').hasAttribute('data-error'))
    assert.equal(editor.isClosed(), false)
    await app.evaluate(({ clipboard }) => {
      let copied
      clipboard.write = async items => { copied = items }
      clipboard.read = async () => copied
    })
    await actionThatCloses(editor, () => editor.locator('#copy-image').click())
  } finally {
    await app.close()
    await rm(temporary, { force: true, recursive: true })
  }
})
