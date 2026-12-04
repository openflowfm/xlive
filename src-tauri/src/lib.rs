mod engine;
mod mixer;

use engine::{Session, OUT_FOLDER};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};

#[derive(Default)]
struct AppState {
    sessions: Mutex<HashMap<String, Session>>,
    levels: Mutex<HashMap<String, Vec<Option<f64>>>>,
    cancel: Mutex<Option<Arc<AtomicBool>>>,
    console: Mutex<Option<(String, mixer::playback::Engine)>>,
    plugins: Mutex<Option<Vec<mixer::plugins::PluginInfo>>>,
    /// Where the console plays (Settings → Audio), for every console opened from now on.
    output: Mutex<mixer::output::OutputChoice>,
}

// ---------------------------------------------------------------- the native console
// Commands without `async` run on the main thread, which is where plug-ins expect to be made,
// edited and closed. Only their audio runs elsewhere.

type Failed = HashMap<String, String>;

/// Run `f` on the main thread: there already (a plain command), or handed over and waited for.
fn on_main<T: Send + 'static>(app: &tauri::AppHandle, f: impl FnOnce(&tauri::AppHandle) -> T + Send + 'static) -> Result<T, String> {
    #[cfg(target_os = "macos")]
    if objc2::MainThreadMarker::new().is_some() { return Ok(f(app)); }
    let (tx, rx) = std::sync::mpsc::channel();
    let a = app.clone();
    app.run_on_main_thread(move || { let _ = tx.send(f(&a)); }).map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())
}

#[tauri::command]
fn mixer_open(app: tauri::AppHandle, token: String, path: String, live: Vec<usize>, mix: mixer::Snapshot) -> Result<Failed, String> {
    on_main(&app, move |app| {
    let state = app.state::<AppState>();
    let s = state.sessions.lock().unwrap().get(&path).cloned().ok_or("unknown session; rescan")?;
    let mut slot = state.console.lock().unwrap();
    if let Some((_, mut old)) = slot.take() { old.close(); }
    let mut e = mixer::playback::Engine::new(s, live);
    let _ = e.set_output(state.output.lock().unwrap().clone());
    let failed = e.apply(mix);
    *slot = Some((token, e));
    Ok(failed)
    })?
}

/// Run `f` on the open console, if it's the one `token` opened (a late call from a console the
/// UI already replaced is ignored).
fn with_console<T>(token: &str, state: &State<'_, AppState>, f: impl FnOnce(&mut mixer::playback::Engine) -> Result<T, String>) -> Result<T, String> {
    let mut slot = state.console.lock().unwrap();
    match slot.as_mut() { Some((t, e)) if t == token => f(e), _ => Err("stale console".into()) }
}

#[tauri::command]
fn mixer_apply(app: tauri::AppHandle, token: String, mix: mixer::Snapshot) -> Result<Failed, String> {
    on_main(&app, move |app| with_console(&token, &app.state::<AppState>(), |e| Ok(e.apply(mix))))?
}
#[tauri::command]
fn mixer_close(app: tauri::AppHandle, token: String) -> Result<(), String> {
    on_main(&app, move |app| {
        let state = app.state::<AppState>();
        let mut slot = state.console.lock().unwrap();
        if slot.as_ref().map(|(t, _)| *t == token).unwrap_or(false) { if let Some((_, mut e)) = slot.take() { e.close(); } }
    })
}
/// The output devices on this machine, for Settings → Audio.
#[tauri::command]
async fn audio_outputs() -> Result<Vec<mixer::output::OutputDevice>, String> {
    tauri::async_runtime::spawn_blocking(mixer::output::list).await.map_err(|e| e.to_string())
}
/// Play through `choice` from now on; an open console switches straight away, even mid-song.
#[tauri::command]
fn audio_set_output(choice: mixer::output::OutputChoice, state: State<'_, AppState>) -> Result<(), String> {
    *state.output.lock().unwrap() = choice.clone();
    match state.console.lock().unwrap().as_mut() { Some((_, e)) => e.set_output(choice), None => Ok(()) }
}
#[tauri::command]
fn mixer_play(token: String, from: f64, state: State<'_, AppState>) -> Result<(), String> { with_console(&token, &state, |e| e.play(from)) }
#[tauri::command]
fn mixer_pause(token: String, state: State<'_, AppState>) -> Result<(), String> { with_console(&token, &state, |e| { e.pause(); Ok(()) }) }
#[tauri::command]
fn mixer_seek(token: String, to: f64, state: State<'_, AppState>) -> Result<(), String> { with_console(&token, &state, |e| e.seek(to)) }
#[tauri::command]
fn mixer_status(token: String, state: State<'_, AppState>) -> Result<mixer::playback::Status, String> { with_console(&token, &state, |e| Ok(e.status())) }
#[tauri::command]
fn mixer_states(token: String, state: State<'_, AppState>) -> Result<HashMap<String, String>, String> { with_console(&token, &state, |e| Ok(e.states())) }
#[tauri::command]
fn plugin_editor(app: tauri::AppHandle, token: String, id: String) -> Result<(), String> {
    on_main(&app, move |app| with_console(&token, &app.state::<AppState>(), |e| e.open_editor(&id)))?
}

/// The mix as it stands, rendered offline to a 32-bit float WAV (never to a device).
#[tauri::command]
fn mixer_render(token: String, from: f64, seconds: f64, out: String, state: State<'_, AppState>) -> Result<String, String> {
    with_console(&token, &state, |e| {
        let data = e.render(from, seconds)?;
        mixer::playback::write_wav(std::path::Path::new(&out), e.session.sample_rate, &data)?;
        Ok(out.clone())
    })
}

#[tauri::command]
async fn plugin_list(refresh: bool, state: State<'_, AppState>) -> Result<Vec<mixer::plugins::PluginInfo>, String> {
    if !refresh { if let Some(l) = state.plugins.lock().unwrap().clone() { return Ok(l); } }
    let l = tauri::async_runtime::spawn_blocking(mixer::plugins::scan).await.map_err(|e| e.to_string())?;
    *state.plugins.lock().unwrap() = Some(l.clone());
    Ok(l)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanResult {
    sessions: Vec<Session>,
    errors: Vec<(String, String)>,
    desktop: Option<String>,
    desktop_free: Option<u64>,
}

#[tauri::command]
async fn scan(extra: Vec<String>, state: State<'_, AppState>) -> Result<ScanResult, String> {
    let mut roots = engine::default_roots();
    roots.extend(extra.into_iter().map(PathBuf::from));
    let found = tauri::async_runtime::spawn_blocking(move || engine::find_sessions(&roots)).await.map_err(|e| e.to_string())?;
    let (mut sessions, mut errors) = (vec![], vec![]);
    for r in found { match r { Ok(s) => sessions.push(s), Err(e) => errors.push(e) } }
    let mut map = state.sessions.lock().unwrap();
    map.clear();
    for s in &sessions { map.insert(s.path.clone(), s.clone()); }
    let desktop = dirs::desktop_dir();
    Ok(ScanResult {
        desktop_free: desktop.as_deref().and_then(engine::free_space),
        desktop: desktop.map(|d| d.to_string_lossy().to_string()),
        sessions, errors,
    })
}

#[tauri::command]
async fn levels(path: String, state: State<'_, AppState>) -> Result<Vec<Option<f64>>, String> {
    if let Some(l) = state.levels.lock().unwrap().get(&path) { return Ok(l.clone()); }
    let s = state.sessions.lock().unwrap().get(&path).cloned().ok_or("unknown session")?;
    let l = tauri::async_runtime::spawn_blocking(move || engine::preview_levels(&s, 24, 0.5)).await.map_err(|e| e.to_string())??;
    state.levels.lock().unwrap().insert(path, l.clone());
    Ok(l)
}

/// Raw interleaved frames for the preview player, as binary (no JSON on the way).
#[tauri::command]
async fn read_block(path: String, start: u64, frames: u64, state: State<'_, AppState>) -> Result<tauri::ipc::Response, String> {
    let s = state.sessions.lock().unwrap().get(&path).cloned().ok_or("unknown session")?;
    let b = tauri::async_runtime::spawn_blocking(move || engine::read_block(&s, start, frames)).await.map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(b))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Done { out_dir: String, elapsed: f64 }

#[tauri::command]
fn export(window: tauri::Window, path: String, channels: Vec<(usize, String)>, bits: u32, dest: String, custom: Option<String>, state: State<'_, AppState>) -> Result<String, String> {
    let s = state.sessions.lock().unwrap().get(&path).cloned().ok_or("unknown session; rescan")?;
    if channels.is_empty() { return Err("Select at least one channel.".into()); }
    let base: PathBuf = match dest.as_str() {
        "desktop" => dirs::desktop_dir().ok_or("no Desktop folder")?.join(OUT_FOLDER),
        "card" => PathBuf::from(s.volume_root.clone().ok_or("no card folder")?).join(OUT_FOLDER),
        _ => {
            let c = PathBuf::from(custom.ok_or("choose a folder")?);
            if c.file_name().map(|n| n == OUT_FOLDER).unwrap_or(false) { c } else { c.join(OUT_FOLDER) }
        }
    };
    let out = base.join(engine::session_label(&s));
    let mut guard = state.cancel.lock().unwrap();
    if guard.as_ref().map(|c| !c.load(Ordering::Relaxed)).unwrap_or(false) { return Err("An export is already running.".into()); }
    let cancel = Arc::new(AtomicBool::new(false));
    *guard = Some(cancel.clone());
    drop(guard);
    let label = out.to_string_lossy().to_string();
    std::thread::spawn(move || {
        let w = window.clone();
        let r = engine::export(&s, &channels, bits, &out, &cancel, |p| { let _ = w.emit("export-progress", p.clone()); });
        match r {
            Ok((dir, el)) => { let _ = window.emit("export-done", Done { out_dir: dir.to_string_lossy().to_string(), elapsed: el }); }
            Err(e) if e == "cancelled" => { let _ = window.emit("export-cancelled", ()); }
            Err(e) => { let _ = window.emit("export-error", e); }
        }
        cancel.store(true, Ordering::Relaxed); // marks the job finished
    });
    Ok(label)
}

#[tauri::command]
fn cancel_export(state: State<'_, AppState>) {
    if let Some(c) = state.cancel.lock().unwrap().as_ref() { c.store(true, Ordering::Relaxed); }
}

// ---------------------------------------------------------------- updates
// Two release tracks. Stable reads latest.json on GitHub's latest release (tauri.conf.json,
// plugins.updater): tagged vX.Y.Z releases only. Latest reads the rolling `latest-build`
// prerelease, rebuilt from every merge to main (.github/workflows/latest.yml) with a version like
// 0.1.3-latest.42, one patch ahead of the last stable so it always sorts above it.
// A newer signed bundle is installed in place on request, then the app restarts.

const LATEST_TRACK: &str = "https://github.com/openflowfm/xlive/releases/download/latest-build/latest.json";

#[derive(Serialize)]
struct UpdateInfo { version: String, notes: Option<String> }

fn updater_for(app: &tauri::AppHandle, track: &str) -> Result<tauri_plugin_updater::Updater, String> {
    use tauri_plugin_updater::UpdaterExt;
    let mut builder = app.updater_builder();
    if track == "latest" {
        let url = tauri::Url::parse(LATEST_TRACK).map_err(|e| e.to_string())?;
        builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
    } else {
        // Back on Stable from a Latest build (0.1.3-latest.42), the newest stable release (0.1.2)
        // sorts below it, so it is offered anyway: leaving the Latest track takes you to Stable.
        builder = builder.version_comparator(|current, release| {
            release.version > current
                || (!current.pre.is_empty() && release.version.pre.is_empty() && release.version != current)
        });
    }
    builder.build().map_err(|e| e.to_string())
}

#[tauri::command]
async fn update_check(app: tauri::AppHandle, track: Option<String>) -> Result<Option<UpdateInfo>, String> {
    let updater = updater_for(&app, track.as_deref().unwrap_or("stable"))?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    Ok(update.map(|u| UpdateInfo { version: u.version, notes: u.body }))
}

#[tauri::command]
async fn update_install(app: tauri::AppHandle, track: Option<String>) -> Result<(), String> {
    let updater = updater_for(&app, track.as_deref().unwrap_or("stable"))?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    let Some(update) = update else { return Err("already up to date".into()) };
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    app.restart();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![scan, levels, read_block, export, cancel_export, mixer_open, mixer_apply, mixer_close, mixer_play, mixer_pause, mixer_seek, mixer_status, mixer_states, mixer_render, audio_outputs, audio_set_output, plugin_editor, plugin_list, update_check, update_install])
        .run(tauri::generate_context!())
        .expect("error while running xlive[flow]");
}
