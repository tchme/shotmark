const { spawnSync } = require('node:child_process')
const { mkdirSync } = require('node:fs')
const path = require('node:path')

const generated = path.join(__dirname, 'generated')
mkdirSync(generated, { recursive: true })
const compiler = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
const { status, error } = spawnSync(compiler, [
  '/nologo', '/target:exe', '/platform:x64', '/optimize+', '/warnaserror+',
  '/r:System.Windows.Forms.dll', `/out:${path.join(generated, 'Hotkey.exe')}`,
  path.join(__dirname, 'native', 'Hotkey.cs')
], { stdio: 'inherit' })
if (error) throw error
if (status !== 0) process.exit(status ?? 1)

const icon = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Drawing
  $source = [Drawing.Image]::FromFile((Resolve-Path -LiteralPath '../icon.png').Path)
  $image = New-Object Drawing.Bitmap($source, 256, 256)
  try { $image.Save((Join-Path $PWD 'generated/icon.png'), [Drawing.Imaging.ImageFormat]::Png) }
  finally { $image.Dispose(); $source.Dispose() }
`], { cwd: __dirname, stdio: 'inherit', windowsHide: true })
if (icon.error) throw icon.error
process.exitCode = icon.status ?? 1
