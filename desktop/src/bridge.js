if (location.origin === 'https://tauri.localhost') {
  const invoke = (...args) => window.__TAURI__.core.invoke(...args)
  const dispatch = (name, args) => { invoke(name, args).catch(console.error) }
  window.kadrDesktop = {
    editor: {
      takeSnapshot: () => invoke('editor_snapshot'),
      savePng: (bytes, filename) => invoke('editor_save', bytes, {
        headers: { 'x-kadr-stamp': filename.match(/^Кадр-([0-9-]+)\.png$/)?.[1] ?? '' }
      }),
      copyPng: bytes => invoke('editor_copy', bytes),
      copyText: text => invoke('editor_copy_text', { text }),
      openSettings: () => invoke('editor_settings'),
      close: () => dispatch('editor_close')
    },
    capture: {
      image: async () => URL.createObjectURL(new Blob([await invoke('capture_image')], { type: 'image/png' })),
      ready: () => dispatch('capture_ready'),
      select: area => invoke('capture_select', { area }),
      cancel: () => dispatch('capture_cancel')
    },
    settings: {
      current: () => invoke('settings_current'),
      assign: (mode, shortcut) => invoke('settings_assign', { mode, shortcut }),
      recording: active => invoke('settings_recording', { active }),
      onPrintScreen: callback => {
        window.__TAURI__.event.listen('kadr-printscreen', event => callback(event.payload)).catch(console.error)
      },
      startup: enabled => invoke('settings_startup', { enabled }),
      capture: mode => dispatch('settings_capture', { mode })
    }
  }
}
