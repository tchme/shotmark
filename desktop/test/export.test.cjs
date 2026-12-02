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
  const original = { bytes: Buffer.from([1]), image: image(1) }
  const type = 'image/png'
  const ClipboardItem = class {
    constructor(items) { this.items = items; this.types = Object.keys(items) }
    async getType(mime) { return this.items[mime] }
  }
  let written = []
  let count = 0
  const clipboard = {
    write: async () => {
      if (++count === 1) throw new Error('Busy')
      if (count === 2) written = [new ClipboardItem({ [type]: new Blob([new Uint8Array([3])]) })]
    },
    read: async () => written
  }
  const nativeImage = { createFromBuffer: bytes => image(bytes[0] === 3 ? 1 : bytes[0]) }
  const api = { clipboard, ClipboardItem, nativeImage }
  assert.equal(await copyImage(api, original, { delay: 0 }), true)
  assert.equal(count, 2)
  written = [new ClipboardItem({ [type]: new Blob([new Uint8Array([2])]) })]
  await assert.rejects(copyImage(api, original, { delay: 0 }), /did not receive/)
})
