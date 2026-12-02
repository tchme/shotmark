const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('kadrDesktop', {
  editor: {
    takeSnapshot: () => ipcRenderer.invoke('editor:snapshot'),
    savePng: (bytes, filename) => ipcRenderer.invoke('editor:save', bytes, filename),
    copyPng: bytes => ipcRenderer.invoke('editor:copy', bytes),
    copyText: text => ipcRenderer.invoke('editor:copy-text', text),
    openSettings: () => ipcRenderer.invoke('editor:settings'),
    close: () => ipcRenderer.send('editor:close')
  },
  capture: {
    image: () => ipcRenderer.invoke('capture:image'),
    select: box => ipcRenderer.invoke('capture:select', box),
    cancel: () => ipcRenderer.send('capture:cancel')
  },
  settings: {
    current: () => ipcRenderer.invoke('settings:current'),
    assign: selected => ipcRenderer.invoke('settings:assign', selected),
    recording: active => ipcRenderer.invoke('settings:recording', active),
    onPrintScreen: callback => { ipcRenderer.on('settings:printscreen', (_event, mask) => callback(mask)) },
    startup: enabled => ipcRenderer.invoke('settings:startup', enabled),
    capture: () => ipcRenderer.send('settings:capture')
  }
})
