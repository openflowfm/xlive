//! X-Live format engine: the Rust twin of ui/core.js.
//! Reads Behringer WING / X32 X-Live sessions (read-only) and writes mono WAV stems.

use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

pub const SE_LOG: &str = "SE_LOG.BIN";
pub const OUT_FOLDER: &str = "X-Live Stems";
pub const HEADER_BYTES: u64 = 80;

type Res<T> = Result<T, String>;
fn err<E: std::fmt::Display>(e: E) -> String { e.to_string() }

fn u32le(b: &[u8], o: usize) -> u32 { u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]) }
fn u16le(b: &[u8], o: usize) -> u16 { u16::from_le_bytes([b[o], b[o + 1]]) }

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Part { pub name: String, #[serde(skip)] pub path: PathBuf, pub data_offset: u64, pub data_size: u64, pub frames: u64 }

#[derive(Serialize, Clone, Debug)]
pub struct Marker { pub frame: u64, pub seconds: f64 }

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub path: String,
    pub folder_name: String,
    pub name: String,
    pub started: Option<String>,
    pub channels: u32,
    pub sample_rate: u32,
    pub bits: u32,
    pub block_align: u32,
    pub frames: u64,
    pub duration: f64,
    pub files: Vec<Part>,
    pub file_count: usize,
    pub input_bytes: u64,
    pub markers: Vec<Marker>,
    pub warnings: Vec<String>,
    pub volume: String,
    pub volume_root: Option<String>,
    pub volume_free: Option<u64>,
}

pub fn fat_datetime(v: u32) -> Option<String> {
    let (d, t) = (v >> 16, v & 0xffff);
    let (y, mo, da) = (1980 + (d >> 9), (d >> 5) & 15, d & 31);
    let (h, mi, s) = (t >> 11, (t >> 5) & 63, (t & 31) * 2);
    if !(1..=12).contains(&mo) || da == 0 || h > 23 || mi > 59 { return None; }
    Some(format!("{y}-{mo:02}-{da:02} {h:02}:{mi:02}:{s:02}"))
}

struct SeLog { id: u32, takes: u32, total_frames: u32, take_words: Vec<u32>, markers: Vec<u32>, name: String }

fn parse_se_log(p: &Path) -> Res<SeLog> {
    let mut b = Vec::new();
    File::open(p).map_err(err)?.take(2048).read_to_end(&mut b).map_err(err)?;
    if b.len() < 0x1c { return Err("SE_LOG.BIN is too short".into()); }
    let takes = u32le(&b, 0x10);
    let total_frames = u32le(&b, 0x18);
    let n = takes.min(256) as usize;
    let take_words = (0..n).filter(|i| 0x1c + 4 * i + 4 <= b.len()).map(|i| u32le(&b, 0x1c + 4 * i)).collect();
    let m = u32le(&b, 0x14).min(125) as usize;
    let mut markers = vec![];
    if m > 0 && b.len() >= 0x41c + 4 * m {
        markers = (0..m).map(|i| u32le(&b, 0x41c + 4 * i)).collect::<Vec<_>>();
        if markers.iter().any(|&x| x > total_frames.max(1)) { markers.clear(); }
    }
    let mut name = String::new();
    if b.len() >= 0x800 {
        let raw: Vec<u8> = b[0x7ec..0x800].iter().take_while(|&&c| c != 0).cloned().collect();
        if !raw.is_empty() && raw.iter().all(|c| (0x20..0x7f).contains(c)) { name = String::from_utf8_lossy(&raw).trim().to_string(); }
    }
    Ok(SeLog { id: u32le(&b, 0), takes, total_frames, take_words, markers, name })
}

struct WavHdr { format: u16, channels: u16, sample_rate: u32, block_align: u16, bits: u16, data_offset: u64, data_size: u64 }

fn parse_wav(p: &Path) -> Res<WavHdr> {
    let mut f = File::open(p).map_err(err)?;
    let size = f.metadata().map_err(err)?.len();
    let mut head = [0u8; 12];
    f.read_exact(&mut head).map_err(|_| "not a WAV file".to_string())?;
    if !(&head[0..4] == b"RIFF" || &head[0..4] == b"RF64") || &head[8..12] != b"WAVE" { return Err("not a WAV file".into()); }
    let mut pos = 12u64;
    let mut fmt: Option<(u16, u16, u32, u16, u16)> = None;
    while pos + 8 <= size {
        f.seek(SeekFrom::Start(pos)).map_err(err)?;
        let mut ck = [0u8; 8];
        f.read_exact(&mut ck).map_err(err)?;
        let len = u32le(&ck, 4) as u64;
        match &ck[0..4] {
            b"fmt " => {
                let mut fb = vec![0u8; len.min(40) as usize];
                f.read_exact(&mut fb).map_err(err)?;
                let mut tag = u16le(&fb, 0);
                if tag == 0xfffe && fb.len() >= 26 { tag = u16le(&fb, 24); }
                fmt = Some((tag, u16le(&fb, 2), u32le(&fb, 4), u16le(&fb, 12), u16le(&fb, 14)));
            }
            b"data" => {
                let (format, channels, sample_rate, block_align, bits) = fmt.ok_or("data chunk before fmt chunk")?;
                let off = pos + 8;
                let avail = size.saturating_sub(off);
                let ds = if len == 0 || len == 0xffff_ffff { avail } else { len.min(avail) };
                return Ok(WavHdr { format, channels, sample_rate, block_align, bits, data_offset: off, data_size: ds });
            }
            _ => {}
        }
        pos += 8 + len + (len & 1);
    }
    Err("no data chunk".into())
}

fn wav_names(dir: &Path) -> Res<Vec<String>> {
    let mut v: Vec<String> = fs::read_dir(dir).map_err(err)?
        .filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.to_lowercase().ends_with(".wav") && !n.starts_with("._")).collect();
    let key = |n: &String| u64::from_str_radix(n.trim_end_matches(|c| c != '.').trim_end_matches('.'), 16).unwrap_or(u64::MAX);
    v.sort_by(|a, b| key(a).cmp(&key(b)).then(a.cmp(b)));
    Ok(v)
}

pub fn volume_root(p: &Path) -> Option<PathBuf> {
    let comps: Vec<_> = p.components().collect();
    #[cfg(target_os = "macos")]
    if comps.len() >= 3 && comps[1].as_os_str() == "Volumes" { return Some(comps[..3].iter().collect()); }
    #[cfg(windows)]
    if comps.len() >= 2 { return Some(comps[..2].iter().collect()); }
    // Otherwise: the folder holding X_LIVE, or the session's parent.
    let parent = p.parent()?;
    if parent.file_name().map(|n| n.eq_ignore_ascii_case("X_LIVE")).unwrap_or(false) { return parent.parent().map(|x| x.to_path_buf()); }
    let _ = comps;
    Some(parent.to_path_buf())
}

pub fn free_space(p: &Path) -> Option<u64> { fs2::available_space(p).ok() }

pub fn load_session(dir: &Path) -> Res<Session> {
    let dir = dir.to_path_buf();
    let log = parse_se_log(&dir.join(SE_LOG))?;
    let mut warnings = vec![];
    let wavs = wav_names(&dir)?;
    let n_takes = if log.takes > 0 { log.takes as usize } else { wavs.len() };
    if wavs.len() < n_takes {
        warnings.push(format!("SE_LOG lists {n_takes} files but only {} WAVs are present; export stops at the last one found.", wavs.len()));
    }
    for e in wavs.iter().skip(n_takes) {
        if fs::metadata(dir.join(e)).map(|m| m.len()).unwrap_or(0) > 0 { warnings.push(format!("{e} is not part of the session log and is ignored.")); }
    }
    let mut parts = vec![];
    let mut fmt0: Option<WavHdr> = None;
    for (i, name) in wavs.iter().take(n_takes).enumerate() {
        let p = dir.join(name);
        let h = match parse_wav(&p) { Ok(h) => h, Err(e) => { warnings.push(format!("{name}: unreadable ({e}); export stops before it.")); break; } };
        if let Some(f0) = &fmt0 {
            if (h.channels, h.sample_rate, h.bits) != (f0.channels, f0.sample_rate, f0.bits) {
                warnings.push(format!("{name} has a different format; export stops before it.")); break;
            }
        }
        let mut size = h.data_size;
        let logged = log.take_words.get(i).copied().unwrap_or(0) as u64 * 4;
        if logged != 0 && logged != size {
            if logged < size { size = logged; }
            warnings.push(format!("{name}: size differs from SE_LOG (file {} B, log {logged} B).", h.data_size));
        }
        let ba = h.block_align as u64;
        if ba == 0 { return Err(format!("{name}: bad block align")); }
        if size % ba != 0 { warnings.push(format!("{name} ends on a partial frame; it is dropped.")); size -= size % ba; }
        parts.push(Part { name: name.clone(), path: p, data_offset: h.data_offset, data_size: size, frames: size / ba });
        if fmt0.is_none() { fmt0 = Some(h); }
    }
    let f0 = fmt0.ok_or("no readable WAV files")?;
    if f0.format != 1 { return Err(format!("unsupported sample format {}", f0.format)); }
    if ![16, 24, 32].contains(&f0.bits) { return Err(format!("unsupported bit depth {}", f0.bits)); }
    let frames: u64 = parts.iter().map(|p| p.frames).sum();
    if log.total_frames != 0 && log.total_frames as u64 != frames {
        warnings.push(format!("SE_LOG says {} frames, files contain {frames}.", log.total_frames));
    }
    let sr = f0.sample_rate;
    let root = volume_root(&dir);
    let volume = root.as_ref().and_then(|r| r.file_name().map(|n| n.to_string_lossy().to_string()))
        .or_else(|| root.as_ref().map(|r| r.to_string_lossy().to_string())).unwrap_or_default();
    Ok(Session {
        id: format!("{:08X}", log.id),
        path: dir.to_string_lossy().to_string(),
        folder_name: dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        name: log.name,
        started: fat_datetime(log.id),
        channels: f0.channels as u32, sample_rate: sr, bits: f0.bits as u32, block_align: f0.block_align as u32,
        frames, duration: if sr > 0 { frames as f64 / sr as f64 } else { 0.0 },
        file_count: parts.len(),
        input_bytes: parts.iter().map(|p| p.data_size).sum(),
        files: parts,
        markers: log.markers.iter().map(|&f| Marker { frame: f as u64, seconds: f as f64 / sr as f64 }).collect(),
        warnings,
        volume,
        volume_free: root.as_deref().and_then(free_space),
        volume_root: root.map(|r| r.to_string_lossy().to_string()),
    })
}

/// Default places to look: every mounted volume with an X_LIVE folder.
pub fn default_roots() -> Vec<PathBuf> {
    let mut v = vec![];
    let mut cands: Vec<PathBuf> = vec![];
    #[cfg(target_os = "macos")]
    if let Ok(rd) = fs::read_dir("/Volumes") { cands.extend(rd.filter_map(|e| e.ok()).map(|e| e.path())); }
    #[cfg(windows)]
    for c in b'A'..=b'Z' { cands.push(PathBuf::from(format!("{}:\\", c as char))); }
    #[cfg(target_os = "linux")]
    for base in ["/media", "/run/media", "/mnt"] {
        if let Ok(rd) = fs::read_dir(base) {
            for e in rd.filter_map(|e| e.ok()) {
                cands.push(e.path());
                if let Ok(rd2) = fs::read_dir(e.path()) { cands.extend(rd2.filter_map(|e| e.ok()).map(|e| e.path())); }
            }
        }
    }
    for c in cands { let x = c.join("X_LIVE"); if x.is_dir() { v.push(x); } }
    v
}

pub fn find_sessions(roots: &[PathBuf]) -> Vec<Result<Session, (String, String)>> {
    fn walk(d: &Path, depth: u32, out: &mut Vec<PathBuf>) {
        if d.join(SE_LOG).is_file() { out.push(d.to_path_buf()); return; }
        if depth >= 3 { return; }
        if let Ok(rd) = fs::read_dir(d) {
            let mut subs: Vec<PathBuf> = rd.filter_map(|e| e.ok()).filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .filter(|e| { let n = e.file_name().to_string_lossy().to_string(); !n.starts_with('.') && !n.starts_with('$') && n != "System Volume Information" })
                .map(|e| e.path()).collect();
            subs.sort();
            for s in subs { walk(&s, depth + 1, out); }
        }
    }
    let mut dirs = vec![];
    for r in roots { walk(r, 0, &mut dirs); }
    let mut seen = std::collections::HashSet::new();
    let mut out = vec![];
    for d in dirs {
        let key = fs::canonicalize(&d).unwrap_or(d.clone());
        if !seen.insert(key) { continue; }
        out.push(load_session(&d).map_err(|e| (d.to_string_lossy().to_string(), e)));
    }
    out.sort_by(|a, b| {
        let k = |x: &Result<Session, (String, String)>| x.as_ref().ok().and_then(|s| s.started.clone()).unwrap_or_default();
        k(b).cmp(&k(a))
    });
    out
}

fn read_sample(b: &[u8], o: usize, sw: usize) -> i64 {
    match sw {
        2 => i16::from_le_bytes([b[o], b[o + 1]]) as i64,
        3 => (((b[o] as i32) | ((b[o + 1] as i32) << 8) | ((b[o + 2] as i32) << 16)) << 8 >> 8) as i64,
        _ => i32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]) as i64,
    }
}

pub fn preview_levels(s: &Session, points: u64, seconds: f64) -> Res<Vec<Option<f64>>> {
    let ch = s.channels as usize;
    let ba = s.block_align as u64;
    let sw = (s.bits / 8) as usize;
    let want = ((s.sample_rate as f64 * seconds) as u64).max(1);
    let mut peaks = vec![0i64; ch];
    for k in 0..points {
        let mut t = s.frames * (2 * k + 1) / (2 * points);
        for p in &s.files {
            if t < p.frames {
                let n = want.min(p.frames - t);
                let mut f = File::open(&p.path).map_err(err)?;
                f.seek(SeekFrom::Start(p.data_offset + t * ba)).map_err(err)?;
                let mut b = vec![0u8; (n * ba) as usize];
                f.read_exact(&mut b).map_err(err)?;
                for fr in 0..n as usize {
                    let base = fr * ba as usize;
                    for c in 0..ch { let v = read_sample(&b, base + c * sw, sw).abs(); if v > peaks[c] { peaks[c] = v; } }
                }
                break;
            }
            t -= p.frames;
        }
    }
    let full = (1i64 << (s.bits - 1)) as f64;
    Ok(peaks.into_iter().map(|p| if p == 0 { None } else { Some((200.0 * (p as f64 / full).log10()).round() / 10.0) }).collect())
}

/// `frames` interleaved frames from absolute frame `start`, across file splits (for the preview player).
pub fn read_block(s: &Session, start: u64, frames: u64) -> Res<Vec<u8>> {
    let ba = s.block_align as u64;
    let mut out = Vec::with_capacity((frames * ba) as usize);
    let (mut at, mut left, mut base) = (start, frames, 0u64);
    for p in &s.files {
        if left == 0 { break; }
        if at < base + p.frames {
            let local = at - base;
            let k = left.min(p.frames - local);
            let mut f = File::open(&p.path).map_err(err)?;
            f.seek(SeekFrom::Start(p.data_offset + local * ba)).map_err(err)?;
            let old = out.len();
            out.resize(old + (k * ba) as usize, 0);
            f.read_exact(&mut out[old..]).map_err(err)?;
            at += k; left -= k;
        }
        base += p.frames;
    }
    Ok(out)
}

pub fn wav_header(data: u64, sr: u32, bits: u32) -> Vec<u8> {
    let ba = (bits / 8) as u64;
    let riff = data + HEADER_BYTES - 8;
    let rf64 = riff > 0xffff_ffff;
    let mut h = Vec::with_capacity(80);
    h.extend_from_slice(if rf64 { b"RF64" } else { b"RIFF" });
    h.extend_from_slice(&(if rf64 { 0xffff_ffffu32 } else { riff as u32 }).to_le_bytes());
    h.extend_from_slice(b"WAVE");
    if rf64 {
        h.extend_from_slice(b"ds64"); h.extend_from_slice(&28u32.to_le_bytes());
        h.extend_from_slice(&riff.to_le_bytes()); h.extend_from_slice(&data.to_le_bytes());
        h.extend_from_slice(&(data / ba).to_le_bytes()); h.extend_from_slice(&0u32.to_le_bytes());
    } else {
        h.extend_from_slice(b"JUNK"); h.extend_from_slice(&28u32.to_le_bytes()); h.extend_from_slice(&[0u8; 28]);
    }
    h.extend_from_slice(b"fmt "); h.extend_from_slice(&16u32.to_le_bytes());
    h.extend_from_slice(&1u16.to_le_bytes()); h.extend_from_slice(&1u16.to_le_bytes());
    h.extend_from_slice(&sr.to_le_bytes()); h.extend_from_slice(&(sr * ba as u32).to_le_bytes());
    h.extend_from_slice(&(ba as u16).to_le_bytes()); h.extend_from_slice(&(bits as u16).to_le_bytes());
    h.extend_from_slice(b"data"); h.extend_from_slice(&(if rf64 { 0xffff_ffffu32 } else { data as u32 }).to_le_bytes());
    debug_assert_eq!(h.len() as u64, HEADER_BYTES);
    h
}

pub fn safe_name(s: &str) -> String {
    let t: String = s.chars().map(|c| if "/\\:*?\"<>|".contains(c) || (c as u32) < 32 { '_' } else { c }).collect();
    let t = t.trim().trim_matches('.').chars().take(80).collect::<String>();
    if t.is_empty() { "stem".into() } else { t }
}
pub fn stem_file_name(idx: usize, name: &str) -> String {
    if name.is_empty() { format!("{:02}.wav", idx + 1) } else { format!("{:02} {}.wav", idx + 1, safe_name(name)) }
}
pub fn session_label(s: &Session) -> String {
    let when = s.started.as_ref().map(|t| t[..16].replacen(':', "", 1)).unwrap_or_default();
    safe_name(&[when, s.name.clone(), s.id.clone()].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" "))
}
pub fn hms(sec: f64) -> String { let s = sec.round() as u64; format!("{}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60) }

pub fn unique_dir(p: &Path) -> PathBuf {
    if !p.exists() { return p.to_path_buf(); }
    for i in 2.. { let c = PathBuf::from(format!("{} ({i})", p.to_string_lossy())); if !c.exists() { return c; } }
    unreachable!()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Progress { pub done: u64, pub total: u64, pub file: String, pub file_index: usize, pub file_count: usize, pub rate: f64, pub elapsed: f64 }

/// Export `channels` (index, name) of `s` into a new folder `out_dir` (made unique).
/// Removes everything it created if cancelled or failed.
pub fn export(s: &Session, channels: &[(usize, String)], bits: u32, out_dir: &Path, cancel: &AtomicBool, mut progress: impl FnMut(&Progress)) -> Res<(PathBuf, f64)> {
    let dw = (bits / 8) as usize;
    if ![2, 3, 4].contains(&dw) { return Err("bit depth must be 16, 24 or 32".into()); }
    let sw = (s.bits / 8) as usize;
    let ba = s.block_align as usize;
    let session_dir = fs::canonicalize(&s.path).map_err(err)?;
    let parent = out_dir.parent().ok_or("bad output folder")?;
    fs::create_dir_all(parent).map_err(err)?;
    let real_parent = fs::canonicalize(parent).map_err(err)?;
    if real_parent.starts_with(&session_dir) { return Err("Refusing to write inside the session folder.".into()); }
    if real_parent.components().any(|c| c.as_os_str().eq_ignore_ascii_case("X_LIVE")) { return Err("Refusing to write inside the card's X_LIVE folder.".into()); }
    let need = channels.len() as u64 * (s.frames * dw as u64 + HEADER_BYTES);
    if let Some(free) = free_space(&real_parent) {
        if need + (256 << 20) > free { return Err(format!("Not enough space: need {:.1} GB, {:.1} GB free.", need as f64 / 1e9, free as f64 / 1e9)); }
    }
    let out_dir = unique_dir(out_dir);
    fs::create_dir(&out_dir).map_err(err)?;
    let t0 = Instant::now();
    let result = (|| -> Res<()> {
        let mut writers = vec![];
        for (idx, name) in channels {
            let f = OpenOptions::new().write(true).create_new(true).open(out_dir.join(stem_file_name(*idx, name))).map_err(err)?;
            let mut w = BufWriter::with_capacity(1 << 20, f);
            w.write_all(&wav_header(0, s.sample_rate, bits)).map_err(err)?;
            writers.push(w);
        }
        let shift = sw as isize - dw as isize;
        let chunk = (16usize << 20) / ba * ba;
        let mut buf = vec![0u8; chunk];
        let mut out = vec![0u8; chunk / ba * dw];
        let mut done = 0u64;
        let mut last = Instant::now();
        for (fi, p) in s.files.iter().enumerate() {
            let mut f = File::open(&p.path).map_err(err)?;
            f.seek(SeekFrom::Start(p.data_offset)).map_err(err)?;
            let mut left = p.data_size;
            while left > 0 {
                if cancel.load(Ordering::Relaxed) { return Err("cancelled".into()); }
                let len = (chunk as u64).min(left) as usize;
                f.read_exact(&mut buf[..len]).map_err(|e| format!("{}: {e}", p.name))?;
                let n = len / ba;
                for (j, (idx, _)) in channels.iter().enumerate() {
                    let base = idx * sw;
                    let o = &mut out[..n * dw];
                    if sw == 4 && dw == 3 {
                        for i in 0..n { let s0 = i * ba + base + 1; o[i * 3..i * 3 + 3].copy_from_slice(&buf[s0..s0 + 3]); }
                    } else {
                        for i in 0..n {
                            for k in 0..dw {
                                let sk = shift + k as isize;
                                o[i * dw + k] = if sk >= 0 && (sk as usize) < sw { buf[i * ba + base + sk as usize] } else { 0 };
                            }
                        }
                    }
                    writers[j].write_all(o).map_err(err)?;
                }
                left -= len as u64;
                done += len as u64;
                if last.elapsed().as_millis() > 250 || done == s.input_bytes {
                    last = Instant::now();
                    let el = t0.elapsed().as_secs_f64();
                    progress(&Progress { done, total: s.input_bytes, file: p.name.clone(), file_index: fi + 1, file_count: s.files.len(), rate: if el > 0.0 { done as f64 / el } else { 0.0 }, elapsed: el });
                }
            }
        }
        let data = s.frames * dw as u64;
        for w in writers {
            let mut f = w.into_inner().map_err(err)?;
            if data & 1 == 1 { f.write_all(&[0]).map_err(err)?; }
            f.seek(SeekFrom::Start(0)).map_err(err)?;
            f.write_all(&wav_header(data, s.sample_rate, bits)).map_err(err)?;
            f.sync_all().ok();
        }
        // session info + markers
        let mut info = format!("X-Live session {}\nSource: {}\nRecorded: {}\nLength: {} ({} frames @ {} Hz)\nStems: {} mono WAV, {}-bit\nSource files: {}\n\n",
            s.id, s.path, s.started.clone().unwrap_or("unknown".into()), hms(s.duration), s.frames, s.sample_rate, channels.len(), bits,
            s.files.iter().map(|f| f.name.clone()).collect::<Vec<_>>().join(", "));
        if !s.markers.is_empty() {
            info += "Markers:\n";
            let mut csv = String::from("marker,seconds,frame\n");
            for (i, m) in s.markers.iter().enumerate() {
                info += &format!("  {}  {}  (frame {})\n", i + 1, hms(m.seconds), m.frame);
                csv += &format!("{},{:.6},{}\n", i + 1, m.seconds, m.frame);
            }
            fs::write(out_dir.join("markers.csv"), csv).map_err(err)?;
        }
        fs::write(out_dir.join("session info.txt"), info).map_err(err)?;
        Ok(())
    })();
    match result {
        Ok(()) => Ok((out_dir, t0.elapsed().as_secs_f64())),
        Err(e) => { let _ = fs::remove_dir_all(&out_dir); Err(e) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// XLIVE_TEST_SESSION=/Volumes/XLIVE/X_LIVE/xxxx XLIVE_TEST_OUT=/tmp/out cargo test --release -- --ignored --nocapture
    #[test]
    #[ignore]
    fn export_real_session() {
        let dir = std::env::var("XLIVE_TEST_SESSION").expect("set XLIVE_TEST_SESSION");
        let out = PathBuf::from(std::env::var("XLIVE_TEST_OUT").expect("set XLIVE_TEST_OUT"));
        let s = load_session(Path::new(&dir)).unwrap();
        println!("{} {} {}ch {} files {:?}", s.id, hms(s.duration), s.channels, s.file_count, s.warnings);
        println!("levels {:?}", preview_levels(&s, 24, 0.5).unwrap());
        let chans: Vec<(usize, String)> = std::env::var("XLIVE_TEST_CHANNELS").unwrap_or("0,26".into())
            .split(',').map(|c| (c.parse().unwrap(), String::new())).collect();
        let cancel = AtomicBool::new(false);
        let (dir_out, el) = export(&s, &chans, 24, &out.join(session_label(&s)), &cancel, |p| {
            eprint!("\r{:5.1}% {} {:.0} MB/s   ", 100.0 * p.done as f64 / p.total as f64, p.file, p.rate / 1e6);
        }).unwrap();
        println!("\nexported in {el:.1}s to {}", dir_out.display());
        // verify frames either side of every split, plus a spread of samples
        for (c, _) in &chans {
            let mut stem = File::open(dir_out.join(stem_file_name(*c, ""))).unwrap();
            let mut start = 0u64;
            for p in &s.files {
                let mut src = File::open(&p.path).unwrap();
                let probes: Vec<u64> = (0..50).map(|i| p.frames * i / 50).chain([0, p.frames - 1]).collect();
                for fr in probes {
                    let mut a = [0u8; 128];
                    src.seek(SeekFrom::Start(p.data_offset + fr * s.block_align as u64)).unwrap();
                    src.read_exact(&mut a[..s.block_align as usize]).unwrap();
                    let mut b = [0u8; 3];
                    stem.seek(SeekFrom::Start(HEADER_BYTES + (start + fr) * 3)).unwrap();
                    stem.read_exact(&mut b).unwrap();
                    assert_eq!(&a[c * 4 + 1..c * 4 + 4], &b, "ch {c} file {} frame {fr}", p.name);
                }
                start += p.frames;
            }
            assert_eq!(stem.metadata().unwrap().len(), HEADER_BYTES + s.frames * 3);
        }
        println!("verified {} stems across {} splits", chans.len(), s.files.len() - 1);
        // The player's block reads cross the splits the same way.
        let f0 = s.files[0].frames;
        let b = read_block(&s, f0 - 2, 4).unwrap();
        let mut want = vec![0u8; 4 * s.block_align as usize];
        let ba = s.block_align as u64;
        let mut a = File::open(&s.files[0].path).unwrap();
        a.seek(SeekFrom::Start(s.files[0].data_offset + (f0 - 2) * ba)).unwrap();
        a.read_exact(&mut want[..2 * ba as usize]).unwrap();
        let mut c = File::open(&s.files[1].path).unwrap();
        c.seek(SeekFrom::Start(s.files[1].data_offset)).unwrap();
        c.read_exact(&mut want[2 * ba as usize..]).unwrap();
        assert_eq!(b, want, "read_block across the first split");
        println!("read_block crosses splits exactly");
    }

    #[test]
    fn header_switches_to_rf64() {
        assert_eq!(&wav_header(1000, 48000, 24)[0..4], b"RIFF");
        assert_eq!(&wav_header(5_000_000_000, 48000, 24)[0..4], b"RF64");
        assert_eq!(wav_header(5_000_000_000, 48000, 24).len(), 80);
    }
}
