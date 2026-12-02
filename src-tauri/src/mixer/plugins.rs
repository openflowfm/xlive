//! Third-party plug-ins in the console's insert slots: what's installed, and one running instance.

use super::InsertState;
use serde::Serialize;

/// A loaded plug-in, processing a stereo pair in place.
pub trait Plugin: Send {
    fn process(&mut self, l: &mut [f32], r: &mut [f32]);
    /// Clear tails and delay lines (after a seek).
    fn reset(&mut self);
    /// Its whole state, to keep with the mix.
    fn save_state(&mut self) -> Option<Vec<u8>>;
    fn load_state(&mut self, data: &[u8]) -> Result<(), String>;
    /// Put the plug-in's editor into `parent` (an NSView on macOS); returns the size it wants.
    #[allow(unused_variables)]
    fn attach_editor(&mut self, parent: *mut std::ffi::c_void) -> Result<(f64, f64), String> { Err("This plug-in has no editor.".into()) }
    fn detach_editor(&mut self) {}
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    /// "au" or "vst3".
    pub kind: String,
    /// What `InsertState.plugin` holds to load it again.
    pub id: String,
    pub name: String,
    pub vendor: String,
}

/// Every effect plug-in on this machine: Audio Units (macOS) and VST3s in the standard places.
pub fn scan() -> Vec<PluginInfo> {
    let mut all = vec![];
    #[cfg(target_os = "macos")]
    all.extend(super::au::scan());
    all.extend(super::vst3::scan());
    all.sort_by(|a, b| (a.vendor.to_lowercase(), a.name.to_lowercase()).cmp(&(b.vendor.to_lowercase(), b.name.to_lowercase())));
    all
}

/// Load the plug-in an insert names, at the session's rate, with its saved state.
pub fn create(st: &InsertState, sr: f64, max_block: usize) -> Result<Box<dyn Plugin>, String> {
    let mut p: Box<dyn Plugin> = match st.kind.as_str() {
        #[cfg(target_os = "macos")]
        "au" => Box::new(super::au::AuPlugin::new(&st.plugin, sr, max_block)?),
        "vst3" => Box::new(super::vst3::Vst3Plugin::new(&st.plugin, sr, max_block)?),
        k => return Err(format!("{k} plug-ins aren't supported here")),
    };
    if let Some(b) = st.state.as_deref().and_then(|s| b64::decode(s)) {
        if let Err(e) = p.load_state(&b) { eprintln!("xlive: couldn't restore {}: {e}", st.name); }
    }
    Ok(p)
}

/// Plain base64, enough for plug-in state blobs (no dependency for twenty lines).
pub mod b64 {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    pub fn encode(d: &[u8]) -> String {
        let mut s = String::with_capacity(d.len().div_ceil(3) * 4);
        for c in d.chunks(3) {
            let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
            for i in 0..4 { if i <= c.len() { s.push(A[(n >> (18 - 6 * i) & 63) as usize] as char); } else { s.push('='); } }
        }
        s
    }
    pub fn decode(s: &str) -> Option<Vec<u8>> {
        let mut out = Vec::with_capacity(s.len() / 4 * 3);
        let (mut acc, mut bits) = (0u32, 0);
        for ch in s.bytes() {
            if ch == b'=' || ch.is_ascii_whitespace() { continue; }
            let v = A.iter().position(|&a| a == ch)? as u32;
            acc = acc << 6 | v; bits += 6;
            if bits >= 8 { bits -= 8; out.push((acc >> bits & 0xff) as u8); }
        }
        Some(out)
    }
    #[test]
    fn round_trip() { for n in 0..20 { let d: Vec<u8> = (0..n).map(|i| (i * 37) as u8).collect(); assert_eq!(decode(&encode(&d)).unwrap(), d); } }
}
