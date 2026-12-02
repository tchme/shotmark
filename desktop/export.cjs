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

async function copyImage(clipboard, image, { delay } = {}) {
  const expected = image.toBitmap()
  const size = image.getSize()
  for (let attempt = 0; attempt < 2; attempt++) {
    clipboard.writeImage(image)
    const written = clipboard.readImage()
    const copy = written.getSize()
    if (copy.width === size.width && copy.height === size.height && written.toBitmap().equals(expected)) return true
    if (!attempt) await new Promise(resolve => setTimeout(resolve, delay ?? 120))
  }
  throw new Error('Clipboard did not receive the PNG')
}

module.exports = { saveImage, copyImage }
