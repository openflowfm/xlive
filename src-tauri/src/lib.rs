mod engine;

use engine::{Session, OUT_FOLDER};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};

#[derive(Default)]
struct AppState {
    sessions: Mutex<HashMap<String, Session>>,
    levels: Mutex<HashMap<String, Vec<Option<f64>>>>,
    cancel: Mutex<Option<Arc<AtomicBool>>>,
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![scan, levels, read_block, export, cancel_export])
        .run(tauri::generate_context!())
        .expect("error while running xlive[flow]");
}
