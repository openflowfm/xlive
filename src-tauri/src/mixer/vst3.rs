//! VST3 hosting, through the vst3-host crate (in process: the console plays plug-ins in its own
//! audio callback).

use super::plugins::{Plugin, PluginInfo};
use std::path::{Path, PathBuf};
use vst3_host::{AudioBuffers, Vst3Host};

/// VST3 bundles in the standard folders, named from their moduleinfo.json when they ship one
/// (nothing is loaded to list them).
pub fn scan() -> Vec<PluginInfo> {
    let Ok(host) = Vst3Host::builder().scan_default_paths().with_process_isolation(false).build() else { return vec![] };
    host.scan_plugin_paths().into_iter().flat_map(|p| describe(&p)).collect()
}

fn describe(p: &Path) -> Vec<PluginInfo> {
    let base = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let info = std::fs::read_to_string(p.join("Contents/Resources/moduleinfo.json")).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let id = p.to_string_lossy().to_string();
    let mut out = vec![];
    if let Some(v) = info {
        let vendor = v["Factory Info"]["Vendor"].as_str().unwrap_or("").to_string();
        for c in v["Classes"].as_array().into_iter().flatten() {
            if c["Category"].as_str() != Some("Audio Module Class") { continue; }
            let sub = c["Sub Categories"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join("|")).unwrap_or_default();
            if sub.contains("Instrument") && !sub.contains("Fx") { continue; }
            let cid = c["CID"].as_str().unwrap_or("");
            out.push(PluginInfo { kind: "vst3".into(), id: format!("{id}#{cid}"), name: c["Name"].as_str().unwrap_or(&base).to_string(), vendor: c["Vendor"].as_str().filter(|s| !s.is_empty()).unwrap_or(&vendor).to_string() });
        }
    }
    if out.is_empty() { out.push(PluginInfo { kind: "vst3".into(), id, name: base, vendor: String::new() }); }
    out
}

pub struct Vst3Plugin { plugin: vst3_host::Plugin, buf: AudioBuffers, max: usize, editor: bool }

// The plug-in is made and edited on the main thread and processed on the audio thread, the
// threading VST3 specifies.
unsafe impl Send for Vst3Plugin {}

impl Vst3Plugin {
    /// `id` is the bundle path, optionally `#` and the class id.
    pub fn new(id: &str, sr: f64, max_block: usize) -> Result<Self, String> {
        let (path, cid) = match id.rsplit_once('#') { Some((p, c)) if c.len() == 32 => (p, Some(c)), _ => (id, None) };
        let mut host = Vst3Host::builder().sample_rate(sr).block_size(max_block).input_channels(2).output_channels(2).with_process_isolation(false).build().map_err(|e| e.to_string())?;
        let path = PathBuf::from(path);
        let mut plugin = match cid { Some(c) => host.load_plugin_class(&path, c), None => host.load_plugin(&path) }.map_err(|e| e.to_string())?;
        plugin.start_processing().map_err(|e| e.to_string())?;
        Ok(Vst3Plugin { plugin, buf: AudioBuffers::new(2, 2, max_block, sr), max: max_block, editor: false })
    }
}

impl Drop for Vst3Plugin {
    fn drop(&mut self) { self.detach_editor(); let _ = self.plugin.stop_processing(); }
}

impl Plugin for Vst3Plugin {
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len().min(self.max);
        // The crate reads the frame count off the buffers' length; capacity is already there.
        for (i, src) in [&*l, &*r].into_iter().enumerate() {
            self.buf.inputs[i].resize(n, 0.0);
            self.buf.inputs[i].copy_from_slice(&src[..n]);
            self.buf.outputs[i].resize(n, 0.0);
        }
        self.buf.block_size = n;
        if self.plugin.process_audio(&mut self.buf).is_ok() {
            l[..n].copy_from_slice(&self.buf.outputs[0][..n]);
            r[..n].copy_from_slice(&self.buf.outputs[1.min(self.buf.outputs.len() - 1)][..n]);
        }
    }

    fn reset(&mut self) {
        // VST3 clears its tails on a stop/start of processing.
        let _ = self.plugin.stop_processing();
        let _ = self.plugin.start_processing();
    }

    fn save_state(&mut self) -> Option<Vec<u8>> { self.plugin.save_state().ok() }
    fn load_state(&mut self, data: &[u8]) -> Result<(), String> { self.plugin.load_state(data).map_err(|e| e.to_string()) }

    #[cfg(target_os = "macos")]
    fn attach_editor(&mut self, parent: *mut std::ffi::c_void) -> Result<(f64, f64), String> {
        if !self.plugin.has_editor() { return Err("This plug-in has no editor.".into()); }
        if self.editor { self.detach_editor(); }
        let (w, h) = self.plugin.get_editor_size().unwrap_or((640, 400));
        // SAFETY: `parent` is the editor window's live container view, kept until detach.
        let handle = unsafe { vst3_host::WindowHandle::from_nsview(parent) };
        self.plugin.open_editor(handle).map_err(|e| e.to_string())?;
        self.editor = true;
        let (w, h) = self.plugin.get_editor_size().unwrap_or((w, h));
        Ok((w as f64, h as f64))
    }

    fn detach_editor(&mut self) {
        if self.editor { let _ = self.plugin.close_editor(); self.editor = false; }
    }
}
