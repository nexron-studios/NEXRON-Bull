mod agent_host;
mod claude_program;
mod connections;
mod dictation;
mod dictation_screen;
mod dictation_session;
mod dropped_files;
mod installed_app;
mod local_agentd;
mod local_path;
mod local_restart;
mod machine_install;
mod machine_os;
mod machine_setup;
mod machines;
mod notification_quiet;
mod notification_setting;
mod remote_call;
mod ssh_config;
mod terminal;
mod window_icon;

use tauri::{Emitter, Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // First, so a second launch hands over before it sets anything up. Windows starts one from the
    // pinned taskbar button or the Start menu while Bull runs: the window's own AppUserModelID
    // (window_icon.rs) keeps the taskbar from matching it to the shortcut. The plugin keys on the
    // identifier, which a build from `target/` shares; it skips the guard to keep running beside
    // the installed app.
    #[cfg(desktop)]
    let builder = if installed_app::runs_from_build_dir() {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app)
        }))
    };
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            app.manage(connections::Connections::new(app.handle().clone()));
            app.manage(window_icon::BigWindowIcon::default());
            app.manage(machines::MachineStore::default());
            let handle = app.handle().clone();
            app.manage(terminal::TerminalHost::new(move |event| {
                // A closed window has nobody left to show the output to.
                let _ = handle.emit(terminal::TERMINAL_EVENT, event);
            }));
            let handle = app.handle().clone();
            app.manage(dictation::DictationHost::new(move |event| {
                // As above: a closed window has nobody left to tell.
                let _ = handle.emit(dictation::DICTATION_EVENT, event);
            }));
            Ok(())
        })
        // Shells and the dictation's Claude end with the window; none keeps running unseen.
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                window.state::<terminal::TerminalHost>().kill_all();
                window.state::<dictation::DictationHost>().shut_down();
            }
        })
        .invoke_handler(tauri::generate_handler![
            agent_host::agentd_request,
            machines::list_machines,
            machines::machine_suggestions,
            machines::ssh_public_key,
            machines::add_machine,
            machines::remove_machine,
            machine_setup::test_machine,
            ssh_config::machine_host_name,
            machine_install::install_agentd,
            installed_app::is_installed_app_running,
            local_agentd::bundled_agentd_build,
            local_path::show_local_path,
            local_restart::restart_local_agentd,
            notification_quiet::notification_quiet,
            notification_setting::notification_setting,
            terminal::terminal_shells,
            terminal::terminal_spawn,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_kill,
            terminal::terminal_kill_all,
            dictation::dictation_warm,
            dictation::dictation_start,
            dictation::dictation_stop,
            dictation::dictation_cancel,
            window_icon::set_window_icon,
            dropped_files::read_dropped_file,
            dropped_files::copy_to_machine
        ])
        .run(tauri::generate_context!())
        .expect("Bull failed to start");
}

#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // A window that will not come forward still runs; the second launch has nothing to add.
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}
