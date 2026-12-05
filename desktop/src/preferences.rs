use crate::{export, hotkey::Shortcuts};
use serde::{Deserialize, Serialize};
use std::{env, fs, io, path::Path};
use winreg::{
    RegKey,
    enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE},
};

pub const APP_ID: &str = "io.github.tchme.shotmark";
const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    #[serde(flatten)]
    pub shortcuts: Shortcuts,
    pub startup_initialized: bool,
}

impl Preferences {
    pub fn load(file: &Path) -> Self {
        let mut settings: Self = fs::read(file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let defaults = Shortcuts::default();
        if settings.shortcuts.quick.validate().is_err() {
            settings.shortcuts.quick = defaults.quick.clone();
        }
        // The old default belongs to the quick mode on upgrade.
        if settings.shortcuts.editor.validate().is_err() || settings.shortcuts.conflicts() {
            settings.shortcuts.editor = defaults.editor;
        }
        if settings.shortcuts.conflicts() {
            settings.shortcuts.quick = defaults.quick;
        }
        settings
    }

    pub fn save(&self, file: &Path) -> Result<(), String> {
        fs::create_dir_all(file.parent().ok_or("Missing preferences directory")?)
            .map_err(|error| error.to_string())?;
        let bytes = serde_json::to_vec(self).map_err(|error| error.to_string())?;
        export::persist(file, &bytes).map_err(|error| error.to_string())
    }
}

pub fn startup_available() -> bool {
    cfg!(not(debug_assertions))
        && env::current_exe()
            .ok()
            .is_some_and(|path| path.with_file_name("uninstall.exe").is_file())
}

fn run_entry() -> Option<String> {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(RUN, KEY_QUERY_VALUE)
        .ok()?
        .get_value(APP_ID)
        .ok()
}

fn allowed_by_windows() -> bool {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(APPROVED, KEY_QUERY_VALUE)
        .ok()
        .and_then(|key| key.get_raw_value(APP_ID).ok())
        .and_then(|value| value.bytes.first().copied())
        .is_none_or(|status| status & 1 == 0)
}

pub fn startup_enabled() -> bool {
    run_entry().is_some() && allowed_by_windows()
}

fn delete_if_present(key: &RegKey, name: &str) -> io::Result<()> {
    match key.delete_value(name) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn launch_command() -> io::Result<String> {
    Ok(format!(
        "\"{}\" --background",
        env::current_exe()?.display()
    ))
}

pub fn startup(enabled: bool) -> io::Result<()> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let (run, _) = user.create_subkey(RUN)?;
    if enabled {
        run.set_value(APP_ID, &launch_command()?)?;
        if !allowed_by_windows() {
            let approved = user.open_subkey_with_flags(APPROVED, KEY_SET_VALUE)?;
            delete_if_present(&approved, APP_ID)?;
        }
    } else {
        delete_if_present(&run, APP_ID)?;
    }
    Ok(())
}

pub fn migrate_startup() -> io::Result<()> {
    if let Some(previous) = run_entry() {
        let current = launch_command()?;
        if !previous.eq_ignore_ascii_case(&current) {
            let run =
                RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(RUN, KEY_SET_VALUE)?;
            run.set_value(APP_ID, &current)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_can_upgrade_electron_file() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("settings.json");
        fs::write(&file, br#"{"shortcut":{"vk":119,"mask":5,"label":"Ctrl+Shift+F8"},"startupInitialized":true}"#).unwrap();
        let preferences = Preferences::load(&file);
        assert_eq!(preferences.shortcuts.quick, Shortcuts::default().quick);
        assert_eq!(preferences.shortcuts.editor.vk, 119);
        assert_eq!(preferences.shortcuts.editor.mask, 5);
        assert!(preferences.startup_initialized);
        preferences.save(&file).unwrap();
        let saved = Preferences::load(&file);
        assert!(saved.startup_initialized);
        assert_eq!(saved.shortcuts.editor, preferences.shortcuts.editor);
    }

    #[test]
    fn old_default_binding_becomes_quick_capture() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("settings.json");
        fs::write(
            &file,
            br#"{"shortcut":{"vk":44,"mask":0,"label":"Print Screen"}}"#,
        )
        .unwrap();
        let preferences = Preferences::load(&file);
        assert_eq!(preferences.shortcuts.quick, Shortcuts::default().quick);
        assert_eq!(preferences.shortcuts.editor, Shortcuts::default().editor);
    }
}
