const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const output = path.join(__dirname, 'web-dist')
fs.mkdirSync(output, { recursive: true })

for (const name of ['editor.html', 'editor.css', 'editor.js', 'drawing.js', 'ocr.js', 'ocr', 'word-layer.js',
  'disk.js', 'snapshots.js', 'icon.png', 'LICENSE']) {
  fs.cpSync(path.join(root, name), path.join(output, name), { recursive: true })
}
for (const name of ['capture.html', 'capture.js', 'settings.html', 'settings.js', 'toast.html', 'windows.css']) {
  fs.copyFileSync(path.join(__dirname, 'ui', name), path.join(output, name))
}

const png = fs.readFileSync(path.join(output, 'icon.png'))
const icon = Buffer.from([0, 0, 1, 0, 1, 0, png.readUInt32BE(16) % 256, png.readUInt32BE(20) % 256, 0, 0,
  1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0])
icon.writeUInt32LE(png.length, 14)
fs.writeFileSync(path.join(output, 'icon.ico'), Buffer.concat([icon, png]))
