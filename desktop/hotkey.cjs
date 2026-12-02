const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { EventEmitter } = require('node:events')

function openHotkey(executable, { vk, mask }) {
  const child = spawn(executable, [String(vk), String(mask)], { windowsHide: true })
  const lines = createInterface({ input: child.stdout })
  const events = new EventEmitter()
  let pending
  let stopped = false
  let failed

  function fail(error) {
    if (failed || stopped) return
    failed = error
    pending?.reject(error)
    child.kill()
    events.emit('failure', error)
  }

  function expect(command, accepted) {
    if (failed) return Promise.reject(failed)
    if (stopped || pending) return Promise.reject(new Error('Hotkey helper is unavailable or busy'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('Hotkey helper did not respond')), 3500)
      pending = {
        accepted,
        resolve: value => { clearTimeout(timer); pending = undefined; resolve(value) },
        reject: error => { clearTimeout(timer); pending = undefined; reject(error) }
      }
      if (command) child.stdin.write(command + '\n')
    })
  }

  lines.on('line', line => {
    if (line === 'HIT') events.emit('hit')
    else if (/^RECORD (?:[0-9]|1[0-5])$/.test(line)) events.emit('record', Number(line.slice(7)))
    else if (pending?.accepted.includes(line)) pending.resolve(line)
  })
  child.stderr.on('data', data => console.error(String(data).trim()))
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.on('exit', () => fail(new Error('Hotkey helper stopped')))

  return {
    events,
    ready: expect(null, ['READY']),
    async set(selected) {
      return await expect(`set ${selected.vk} ${selected.mask}`, ['SET OK', 'SET ERROR']) === 'SET OK'
    },
    pause: () => expect('pause', ['PAUSED']),
    resume: () => expect('resume', ['RESUMED']),
    stop() {
      if (stopped) return
      stopped = true
      pending?.reject(new Error('Hotkey helper stopped'))
      child.stdin.end()
      lines.close()
      const kill = setTimeout(() => {
        if (child.exitCode === null) child.kill()
      }, 500)
      kill.unref()
    }
  }
}

module.exports = { openHotkey }
