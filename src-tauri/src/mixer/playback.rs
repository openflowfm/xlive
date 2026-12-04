//! The native console for one session: the mixer, the plug-ins in it, and the transport that
//! streams the session's files through it to the output device (or offline, to a file).

use super::dsp::MAX_BLOCK;
use super::output::{self, OutputChoice};
use super::plugins::{self, Plugin};
use super::{default_mix, Insert, Mixer, Proc, Snapshot};
use crate::engine::{read_block, Session};
use cpal::traits::{DeviceTrait, StreamTrait};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const CHUNK: usize = 4096;
const AHEAD: usize = 24; // chunks queued ahead of the device (~2 s at 48 kHz)

/// Frames from the source, one planar block per live channel.
struct Chunk { start: u64, frames: usize, data: Vec<f32> }

#[derive(Default)]
struct Shared { playing: AtomicBool, pos: AtomicU64, read_done: AtomicBool, ended: AtomicBool, stop: AtomicBool }

struct StreamBox(#[allow(dead_code)] cpal::Stream);
// The stream is only started and dropped from the main thread; cpal's CoreAudio stream is fine
// with being owned elsewhere.
unsafe impl Send for StreamBox {}

pub struct Engine {
    pub session: Session,
    pub mixer: Arc<Mutex<Mixer>>,
    plugins: HashMap<String, Arc<Mutex<Box<dyn Plugin>>>>,
    names: HashMap<String, String>,
    failed: HashMap<String, String>,
    snap: Snapshot,
    shared: Arc<Shared>,
    stream: Option<StreamBox>,
    /// Where it plays, and what's worth saying about it (a missing device, a pair it lacks).
    output: OutputChoice,
    note: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status { pub position: f64, pub playing: bool, pub ended: bool, pub strips: Vec<f32>, pub returns: Vec<f32>, pub groups: Vec<f32>, pub master: f32, pub output_note: Option<String>, #[serde(flatten)] pub extra: super::Extra }

fn decode(raw: &[u8], frames: usize, s: &Session, live: &[usize], out: &mut [f32]) {
    let ba = s.block_align as usize;
    let sw = (s.bits / 8) as usize;
    for (li, &c) in live.iter().enumerate() {
        let dst = &mut out[li * frames..(li + 1) * frames];
        let mut o = c * sw;
        for d in dst.iter_mut() {
            *d = match sw {
                4 => i32::from_le_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]) as f32 / 2147483648.0,
                3 => ((((raw[o] as u32) | (raw[o + 1] as u32) << 8 | (raw[o + 2] as u32) << 16) << 8) as i32 >> 8) as f32 / 8388608.0,
                _ => i16::from_le_bytes([raw[o], raw[o + 1]]) as f32 / 32768.0,
            };
            o += ba;
        }
    }
}

impl Engine {
    pub fn new(session: Session, live: Vec<usize>) -> Self {
        let mixer = Mixer::new(session.sample_rate as f64, session.channels as usize, live);
        Engine { session, mixer: Arc::new(Mutex::new(mixer)), plugins: HashMap::new(), names: HashMap::new(), failed: HashMap::new(), snap: Snapshot::default(), shared: Arc::new(Shared::default()), stream: None, output: OutputChoice::default(), note: None }
    }

    /// Set the whole mix. Plug-ins new to it are loaded here (this runs on the main thread, where
    /// plug-ins expect to be made); ones it no longer has are closed. Returns the inserts that
    /// couldn't load, with why.
    pub fn apply(&mut self, snap: Snapshot) -> HashMap<String, String> {
        let sr = self.session.sample_rate as f64;
        let have: std::collections::HashSet<String> = self.mixer.lock().unwrap().insert_ids().into_values().flatten().collect();
        let mut fresh = HashMap::new();
        let places = snap.strips.iter().enumerate().map(|(c, s)| (format!("s{c}"), &s.inserts)).chain(snap.returns.iter().enumerate().map(|(r, s)| (format!("r{r}"), &s.inserts))).chain(snap.groups.iter().enumerate().map(|(g, s)| (format!("g{g}"), &s.bus.inserts)));
        let mut wanted = std::collections::HashSet::new();
        for (place, inserts) in places {
            for st in inserts {
                wanted.insert(st.id.clone());
                if have.contains(&st.id) || fresh.contains_key(&st.id) || self.failed.contains_key(&st.id) { continue; }
                let ins = if st.kind == "builtin" {
                    Insert::builtin(st, sr, default_mix(&place)).ok_or_else(|| format!("unknown built-in {}", st.plugin))
                } else {
                    plugins::create(st, sr, MAX_BLOCK).map(|p| {
                        let p = Arc::new(Mutex::new(p));
                        self.plugins.insert(st.id.clone(), p.clone());
                        self.names.insert(st.id.clone(), if st.vendor.is_empty() { st.name.clone() } else { format!("{} · {}", st.name, st.vendor) });
                        Insert { id: st.id.clone(), bypass: st.bypass, proc: Proc::Plugin(p) }
                    })
                };
                match ins { Ok(i) => { fresh.insert(st.id.clone(), i); } Err(e) => { self.failed.insert(st.id.clone(), e); } }
            }
        }
        let dropped = self.mixer.lock().unwrap().apply(&snap, &mut fresh);
        for d in dropped { self.release(&d.id); }
        self.failed.retain(|id, _| wanted.contains(id));
        self.snap = snap;
        self.failed.clone()
    }

    fn release(&mut self, id: &str) {
        let p = self.plugins.remove(id);
        #[cfg(target_os = "macos")]
        super::editor::close(id, p.as_ref());
        self.names.remove(id);
        drop(p);
    }

    /// Every plug-in's state now, base64, by insert id: kept with the mix when it's saved.
    pub fn states(&self) -> HashMap<String, String> {
        self.plugins.iter().filter_map(|(id, p)| p.lock().ok()?.save_state().map(|s| (id.clone(), plugins::b64::encode(&s)))).collect()
    }

    pub fn open_editor(&self, id: &str) -> Result<(), String> {
        let p = self.plugins.get(id).ok_or("That slot has no plug-in editor.")?;
        #[cfg(target_os = "macos")]
        { super::editor::open(id, self.names.get(id).map(String::as_str).unwrap_or("Plug-in"), p) }
        #[cfg(not(target_os = "macos"))]
        { let _ = p; Err("Plug-in editors open on macOS for now.".into()) }
    }

    // ------------------------------------------------------------ transport

    pub fn position(&self) -> f64 { self.shared.pos.load(Ordering::Relaxed) as f64 / self.session.sample_rate as f64 }

    pub fn status(&self) -> Status {
        let nret = self.snap.returns.len();
        let (strips, returns, groups, master, extra) = { let m = self.mixer.lock().unwrap(); let (a, b, c, d) = m.meters.read(nret, self.snap.groups.len()); (a, b, c, d, m.meters.extra(self.snap.groups.len())) };
        let ended = self.shared.ended.swap(false, Ordering::Relaxed);
        if ended { self.shared.playing.store(false, Ordering::Relaxed); }
        Status { position: self.position(), playing: self.shared.playing.load(Ordering::Relaxed), ended, strips, returns, groups, master, output_note: self.note.clone(), extra }
    }

    /// Play through another device or pair from now on: straight away if it's playing.
    pub fn set_output(&mut self, choice: OutputChoice) -> Result<(), String> {
        if choice == self.output { return Ok(()); }
        self.output = choice;
        self.note = None;
        if self.stream.is_some() && self.shared.playing.load(Ordering::Relaxed) { return self.play(self.position()); }
        Ok(())
    }

    /// Play from `from` seconds, through the chosen output (the system default unless one is set).
    /// Core Audio switches the device to the session's rate as the stream opens.
    pub fn play(&mut self, from: f64) -> Result<(), String> {
        self.pause();
        let sr = self.session.sample_rate;
        let start = ((from.max(0.0) * sr as f64) as u64).min(self.session.frames.saturating_sub(1));
        let opened = output::open(&self.output, sr)?;
        self.note = opened.note.clone();
        let (device, config, channels, first) = (opened.device, opened.config, opened.channels, opened.first);

        let shared = Arc::new(Shared::default());
        shared.pos.store(start, Ordering::Relaxed);
        self.shared = shared.clone();
        { let mut m = self.mixer.lock().unwrap(); m.reset(); m.set_outputs(channels); }

        // The reader runs ahead of the device, filling a queue the audio callback drains.
        let (mut tx, mut rx) = rtrb::RingBuffer::<Chunk>::new(AHEAD);
        let (session, live) = (self.session.clone(), self.mixer.lock().unwrap().live.clone());
        let rs = shared.clone();
        std::thread::Builder::new().name("xlive-reader".into()).spawn(move || {
            let mut at = start;
            while at < session.frames && !rs.stop.load(Ordering::Relaxed) {
                if tx.is_full() { std::thread::sleep(std::time::Duration::from_millis(10)); continue; }
                let n = (CHUNK as u64).min(session.frames - at) as usize;
                let Ok(raw) = read_block(&session, at, n as u64) else { break };
                let mut data = vec![0.0; n * live.len()];
                decode(&raw, n, &session, &live, &mut data);
                if tx.push(Chunk { start: at, frames: n, data }).is_err() { break; }
                at += n as u64;
            }
            rs.read_done.store(at >= session.frames, Ordering::Relaxed); // the callback says when it's all played
        }).map_err(|e| e.to_string())?;

        let mixer = self.mixer.clone();
        let cs = shared.clone();
        let nlive = self.mixer.lock().unwrap().live.len();
        let mut cur: Option<(Chunk, usize)> = None;
        let (mut l, mut r) = (vec![0.0f32; MAX_BLOCK], vec![0.0f32; MAX_BLOCK]);
        let mut finished = false;
        let stream = device.build_output_stream(&config, move |out: &mut [f32], _| {
            let frames = out.len() / channels;
            let mut done = 0;
            while done < frames {
                if cur.as_ref().map(|(c, off)| *off >= c.frames).unwrap_or(true) {
                    cur = rx.pop().ok().map(|c| (c, 0));
                    if cur.is_none() {
                        // Ran dry: at the end, or the reader fell behind. Silence either way.
                        if cs.read_done.load(Ordering::Relaxed) && !finished { finished = true; cs.playing.store(false, Ordering::Relaxed); cs.ended.store(true, Ordering::Relaxed); cs.pos.store(0, Ordering::Relaxed); }
                        out[done * channels..].fill(0.0);
                        return;
                    }
                }
                let (c, off) = cur.as_mut().unwrap();
                let n = (frames - done).min(c.frames - *off).min(MAX_BLOCK);
                let mut ins: [&[f32]; 64] = [&[]; 64];
                for (li, slot) in ins.iter_mut().enumerate().take(nlive.min(64)) { *slot = &c.data[li * c.frames + *off..li * c.frames + *off + n]; }
                let o = &mut out[done * channels..(done + n) * channels];
                match mixer.lock() {
                    Ok(mut m) => { m.process(&ins[..nlive.min(64)], &mut l[..n], &mut r[..n]); output::write(o, channels, first, &l[..n], &r[..n], &m.outs); }
                    Err(_) => o.fill(0.0),
                }
                cs.pos.store(c.start + (*off + n) as u64, Ordering::Relaxed);
                *off += n;
                done += n;
            }
        }, |e| eprintln!("xlive audio: {e}"), None).map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        shared.playing.store(true, Ordering::Relaxed);
        self.stream = Some(StreamBox(stream));
        Ok(())
    }

    pub fn pause(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        self.shared.playing.store(false, Ordering::Relaxed);
        self.stream = None;
    }

    pub fn seek(&mut self, to: f64) -> Result<(), String> {
        if self.stream.is_some() && self.shared.playing.load(Ordering::Relaxed) { return self.play(to); }
        let f = ((to.max(0.0) * self.session.sample_rate as f64) as u64).min(self.session.frames.saturating_sub(1));
        self.shared.pos.store(f, Ordering::Relaxed);
        Ok(())
    }

    /// The mix, rendered offline (never to a device): `seconds` from `from`, as interleaved stereo.
    pub fn render(&mut self, from: f64, seconds: f64) -> Result<Vec<f32>, String> {
        self.pause();
        let s = &self.session;
        let start = ((from.max(0.0) * s.sample_rate as f64) as u64).min(s.frames);
        let total = ((seconds * s.sample_rate as f64) as u64).min(s.frames - start) as usize;
        let mut m = self.mixer.lock().unwrap();
        m.reset();
        m.set_outputs(0); // the mix only: direct outs are for a device
        let live = m.live.clone();
        let mut out = Vec::with_capacity(total * 2);
        let (mut l, mut r) = (vec![0.0f32; MAX_BLOCK], vec![0.0f32; MAX_BLOCK]);
        let mut at = 0usize;
        while at < total {
            let n = CHUNK.min(total - at);
            let raw = read_block(s, start + at as u64, n as u64)?;
            let mut data = vec![0.0; n * live.len()];
            decode(&raw, n, s, &live, &mut data);
            let mut off = 0;
            while off < n {
                let k = MAX_BLOCK.min(n - off);
                let ins: Vec<&[f32]> = (0..live.len()).map(|li| &data[li * n + off..li * n + off + k]).collect();
                m.process(&ins, &mut l[..k], &mut r[..k]);
                for i in 0..k { out.push(l[i]); out.push(r[i]); }
                off += k;
            }
            at += n;
        }
        m.reset();
        Ok(out)
    }

    pub fn close(&mut self) {
        self.pause();
        let ids: Vec<String> = self.plugins.keys().cloned().collect();
        // Out of the graph first, so no callback can be inside one while it closes.
        self.mixer.lock().unwrap().apply(&Snapshot::default(), &mut HashMap::new());
        for id in ids { self.release(&id); }
    }
}

impl Drop for Engine { fn drop(&mut self) { self.close(); } }

/// A 32-bit float stereo WAV of interleaved samples.
pub fn write_wav(path: &std::path::Path, sr: u32, data: &[f32]) -> Result<(), String> {
    let bytes = (data.len() * 4) as u32;
    let mut h = Vec::with_capacity(44 + bytes as usize);
    h.extend_from_slice(b"RIFF"); h.extend_from_slice(&(36 + bytes).to_le_bytes()); h.extend_from_slice(b"WAVEfmt ");
    h.extend_from_slice(&16u32.to_le_bytes()); h.extend_from_slice(&3u16.to_le_bytes()); h.extend_from_slice(&2u16.to_le_bytes());
    h.extend_from_slice(&sr.to_le_bytes()); h.extend_from_slice(&(sr * 8).to_le_bytes()); h.extend_from_slice(&8u16.to_le_bytes()); h.extend_from_slice(&32u16.to_le_bytes());
    h.extend_from_slice(b"data"); h.extend_from_slice(&bytes.to_le_bytes());
    for x in data { h.extend_from_slice(&x.to_le_bytes()); }
    std::fs::write(path, h).map_err(|e| e.to_string())
}

#[cfg(all(test, target_os = "macos"))] // it scans for an Audio Unit
mod tests {
    use super::*;
    use crate::mixer::{InsertState, ReturnState, StripState, MasterState};

    /// Renders a real session offline through the whole console, an Audio Unit included, and
    /// checks the result: run with XLIVE_SESSION=<session folder> XLIVE_OUT=<wav> (never plays).
    #[test]
    #[ignore]
    fn renders_a_real_session_offline() {
        let Ok(dir) = std::env::var("XLIVE_SESSION") else { return };
        let s = crate::engine::load_session(std::path::Path::new(&dir)).expect("session");
        let levels = crate::engine::preview_levels(&s, 24, 0.5).expect("levels");
        let live: Vec<usize> = levels.iter().enumerate().filter(|(_, v)| v.map(|d| d > -90.0).unwrap_or(false)).map(|(i, _)| i).collect();
        eprintln!("{} channels with signal: {live:?}", live.len());
        let mut e = Engine::new(s.clone(), live.clone());
        let b = |id: &str, p: &str| InsertState { id: id.into(), kind: "builtin".into(), plugin: p.into(), name: p.into(), ..Default::default() };
        let au = crate::mixer::au::scan().into_iter().find(|p| p.vendor == "Apple" && p.name.contains("AUDelay"));
        let mut strips: Vec<StripState> = (0..s.channels as usize).map(|_| StripState { fader: 80.0, sends: vec![20.0, 10.0], ..Default::default() }).collect();
        if let (Some(au), Some(&c)) = (&au, live.first()) {
            strips[c].inserts.push(InsertState { id: "au1".into(), kind: "au".into(), plugin: au.id.clone(), name: au.name.clone(), vendor: au.vendor.clone(), ..Default::default() });
        }
        let snap = Snapshot { strips, returns: vec![ReturnState { name: "Reverb".into(), inserts: vec![b("rv", "reverb")], ..Default::default() }, ReturnState { name: "Delay".into(), inserts: vec![b("dl", "delay")], ..Default::default() }], master: MasterState::default(), groups: vec![crate::mixer::GroupState { id: "g".into(), name: "Drums".into(), hue: 1, members: live.iter().take(6).copied().collect(), folded: false, bus: StripState { comp: 30.0, sends: vec![10.0, 0.0], ..Default::default() } }], links: vec![], off: vec![], tap: Default::default() };
        let failed = e.apply(snap);
        assert!(failed.is_empty(), "{failed:?}");
        let from = (s.duration / 2.0).max(0.0);
        let out = e.render(from, 10.0).expect("render");
        let peak = out.iter().fold(0f32, |m, x| m.max(x.abs()));
        let rms = (out.iter().map(|x| x * x).sum::<f32>() / out.len() as f32).sqrt();
        eprintln!("clipped samples: {}", out.iter().filter(|x| x.abs() >= 0.999).count());
        eprintln!("10 s from {from:.0} s: peak {:.2} dBFS, rms {:.1} dBFS, AU state {} bytes", 20.0 * peak.log10(), 20.0 * rms.log10(), e.states().get("au1").map(|s| s.len()).unwrap_or(0));
        assert!(out.iter().all(|x| x.is_finite()));
        assert!(peak > 0.001 && peak <= 1.05);
        if let Ok(p) = std::env::var("XLIVE_OUT") { write_wav(std::path::Path::new(&p), s.sample_rate, &out).unwrap(); }
    }
}
