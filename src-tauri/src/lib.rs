mod ai;
mod location;
mod vault;
mod voice;

/// Macs only underline spelling and grammar mistakes in an app's text once these
/// settings are on, and they start off. Turn them on the first time; if they
/// were already set (e.g. switched off from the right-click menu), leave them.
#[cfg(target_os = "macos")]
fn enable_spell_check() {
    use objc2_foundation::{NSString, NSUserDefaults};
    #[allow(unused_unsafe)]
    unsafe {
        let defaults = NSUserDefaults::standardUserDefaults();
        for name in ["WebContinuousSpellCheckingEnabled", "WebGrammarCheckingEnabled"] {
            let key = NSString::from_str(name);
            if defaults.objectForKey(&key).is_none() {
                defaults.setBool_forKey(true, &key);
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before the window exists: the web view reads these once.
    #[cfg(target_os = "macos")]
    enable_spell_check();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init());

    // Self-update is desktop only (the iPhone app updates through the App Store / TestFlight).
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .manage(vault::VaultState::default())
        .register_asynchronous_uri_scheme_protocol("flowvault", vault::protocol_handler)
        .invoke_handler(tauri::generate_handler![
            vault::vault_inspect,
            vault::vault_open,
            vault::vault_read_text,
            vault::vault_write_text,
            vault::vault_write_bytes,
            vault::vault_remove,
            vault::vault_list_note_files,
            vault::vault_prune_empty_dirs,
            vault::vault_list_dir,
            location::vault_default_location,
            location::vault_icloud_download,
            ai::ai_key_status,
            ai::ai_key_set,
            ai::ai_key_remove,
            ai::anthropic_fetch,
            voice::start_dictation,
            #[cfg(desktop)]
            voice::voice_model_status,
            #[cfg(desktop)]
            voice::voice_model_download,
            #[cfg(desktop)]
            voice::voice_transcribe,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Flow Notes");
}
