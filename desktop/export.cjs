const { randomUUID } = require('node:crypto')
const { writeFile, rename, rm } = require('node:fs/promises')
const path = require('node:path')

async function saveImage(dialog, downloads, win, bytes, filename) {
  const result = await dialog.showSaveDialog(win, {
    defaultPath: path.join(downloads, path.basename(filename)),
    filters: [{ name: 'PNG', extensions: ['png'] }]
  })
  if (result.canceled || !result.filePath) return false
  const destination = /\.png$/i.test(result.filePath) ? result.filePath : result.filePath + '.png'
  const pending = path.join(path.dirname(destination), `.kadr-${randomUUID()}.tmp`)
  try {
    await writeFile(pending, bytes, { flag: 'wx' })
    await rename(pending, destination)
    return true
  } finally {
    await rm(pending, { force: true }).catch(console.error)
  }
}

async function copyImage({ clipboard, ClipboardItem, nativeImage }, { bytes, image }, { delay = 120 } = {}) {
  const type = 'image/png'
  const item = new ClipboardItem({ [type]: new Blob([new Uint8Array(bytes)], { type }) })
  const size = image.getSize()
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await clipboard.write([item])
      const written = (await clipboard.read()).find(entry => entry.types.includes(type))
      if (!written) throw new Error('Clipboard did not receive the PNG')
      const copied = Buffer.from(await (await written.getType(type)).arrayBuffer())
      if (copied.equals(bytes)) return true
      // Windows can return the same image with different PNG encoding.
      const pixels = nativeImage.createFromBuffer(copied)
      const copy = pixels.getSize()
      if (copy.width === size.width && copy.height === size.height && pixels.toBitmap().equals(image.toBitmap())) return true
      throw new Error('Clipboard did not receive the PNG')
    } catch (error) {
      if (attempt) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

module.exports = { saveImage, copyImage }
