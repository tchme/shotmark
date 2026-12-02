const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const { mkdtemp, mkdir, readFile, readdir, rm } = require('node:fs/promises')
const { test } = require('node:test')
const { copyImage, saveImage } = require('../export.cjs')

test('save reports completion, cancellation and write failure separately', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'kadr-export-'))
  const file = path.join(folder, 'file')
  const bytes = Buffer.from('image bytes')
  try {
    assert.equal(await saveImage({ showSaveDialog: async () => ({ canceled: true }) }, folder, {}, bytes, 'file.png'), false)
    assert.deepEqual(await readdir(folder), [])
    const dialog = { showSaveDialog: async () => ({ filePath: file }) }
    assert.equal(await saveImage(dialog, folder, {}, bytes, 'file.png'), true)
    assert.deepEqual(await readFile(file + '.png'), bytes)
    await mkdir(path.join(folder, 'directory.png'))
    await assert.rejects(saveImage({
      showSaveDialog: async () => ({ filePath: path.join(folder, 'directory.png') })
    }, folder, {}, bytes, 'file.png'))
    assert.deepEqual((await readdir(folder)).sort(), ['directory.png', 'file.png'])
  } finally { await rm(folder, { force: true, recursive: true }) }
})

test('copy retries once and requires readable matching image data', async () => {
  const image = value => ({ getSize: () => ({ width: 1, height: 1 }), toBitmap: () => Buffer.from([value]) })
  const original = image(1)
  let written = image(2)
  let count = 0
  const clipboard = {
    writeImage: value => { if (++count === 2) written = value },
    readImage: () => written
  }
  assert.equal(await copyImage(clipboard, original, { delay: 0 }), true)
  assert.equal(count, 2)
  written = image(2)
  await assert.rejects(copyImage(clipboard, original, { delay: 0 }))
})
