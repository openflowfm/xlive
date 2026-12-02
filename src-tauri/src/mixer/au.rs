//! Audio Unit hosting through AudioToolbox's C API: find effect components, run one on a stereo
//! pair, keep its state, and show its Cocoa view (or Apple's generic one) in an editor window.
#![allow(non_upper_case_globals, non_snake_case)]

use super::plugins::{PluginInfo, Plugin};
use std::ffi::c_void;
use std::ptr::{null, null_mut};

type OSStatus = i32;
type AudioComponent = *mut c_void;
type AudioUnit = *mut c_void;
type CFTypeRef = *const c_void;

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
struct Desc { ty: u32, sub: u32, manu: u32, flags: u32, mask: u32 }

#[repr(C)]
struct Asbd { sample_rate: f64, format_id: u32, format_flags: u32, bytes_per_packet: u32, frames_per_packet: u32, bytes_per_frame: u32, channels_per_frame: u32, bits_per_channel: u32, reserved: u32 }

#[repr(C)]
#[derive(Clone, Copy)]
struct Buffer { channels: u32, bytes: u32, data: *mut c_void }

#[repr(C)]
struct BufferList { count: u32, buffers: [Buffer; 2] }

#[repr(C)]
#[derive(Default)]
struct Smpte { subframes: i16, divisor: i16, counter: u32, ty: u32, flags: u32, h: i16, m: i16, s: i16, f: i16 }

#[repr(C)]
#[derive(Default)]
struct TimeStamp { sample_time: f64, host_time: u64, rate_scalar: f64, word_clock: u64, smpte: Smpte, flags: u32, reserved: u32 }

type RenderCallback = extern "C" fn(*mut c_void, *mut u32, *const TimeStamp, u32, u32, *mut BufferList) -> OSStatus;
#[repr(C)]
struct CallbackStruct { proc_: RenderCallback, refcon: *mut c_void }

#[link(name = "AudioToolbox", kind = "framework")]
extern "C" {
    fn AudioComponentFindNext(c: AudioComponent, d: *const Desc) -> AudioComponent;
    fn AudioComponentCopyName(c: AudioComponent, name: *mut CFTypeRef) -> OSStatus;
    fn AudioComponentGetDescription(c: AudioComponent, d: *mut Desc) -> OSStatus;
    fn AudioComponentInstanceNew(c: AudioComponent, u: *mut AudioUnit) -> OSStatus;
    fn AudioComponentInstanceDispose(u: AudioUnit) -> OSStatus;
    fn AudioUnitInitialize(u: AudioUnit) -> OSStatus;
    fn AudioUnitUninitialize(u: AudioUnit) -> OSStatus;
    fn AudioUnitSetProperty(u: AudioUnit, id: u32, scope: u32, el: u32, data: *const c_void, size: u32) -> OSStatus;
    fn AudioUnitGetProperty(u: AudioUnit, id: u32, scope: u32, el: u32, data: *mut c_void, size: *mut u32) -> OSStatus;
    fn AudioUnitGetPropertyInfo(u: AudioUnit, id: u32, scope: u32, el: u32, size: *mut u32, writable: *mut u8) -> OSStatus;
    fn AudioUnitRender(u: AudioUnit, flags: *mut u32, ts: *const TimeStamp, bus: u32, frames: u32, data: *mut BufferList) -> OSStatus;
    fn AudioUnitReset(u: AudioUnit, scope: u32, el: u32) -> OSStatus;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(o: CFTypeRef);
    fn CFStringGetLength(s: CFTypeRef) -> isize;
    fn CFStringGetCString(s: CFTypeRef, buf: *mut u8, size: isize, enc: u32) -> u8;
    fn CFDataCreate(alloc: CFTypeRef, bytes: *const u8, len: isize) -> CFTypeRef;
    fn CFDataGetLength(d: CFTypeRef) -> isize;
    fn CFDataGetBytePtr(d: CFTypeRef) -> *const u8;
    fn CFPropertyListCreateData(alloc: CFTypeRef, plist: CFTypeRef, format: isize, opts: usize, err: *mut CFTypeRef) -> CFTypeRef;
    fn CFPropertyListCreateWithData(alloc: CFTypeRef, data: CFTypeRef, opts: usize, format: *mut isize, err: *mut CFTypeRef) -> CFTypeRef;
}

const fn fourcc(s: &[u8; 4]) -> u32 { (s[0] as u32) << 24 | (s[1] as u32) << 16 | (s[2] as u32) << 8 | s[3] as u32 }
fn fourcc_str(v: u32) -> String { v.to_be_bytes().iter().map(|&b| if b.is_ascii_graphic() || b == b' ' { b as char } else { '?' }).collect() }
fn parse_fourcc(s: &str) -> Option<u32> { let b = s.as_bytes(); if b.len() == 4 { Some(fourcc(&[b[0], b[1], b[2], b[3]])) } else { None } }

const kEffect: u32 = fourcc(b"aufx");
const kMusicEffect: u32 = fourcc(b"aumf");
const kLinearPCM: u32 = fourcc(b"lpcm");
const kFloatNonInterleaved: u32 = 1 | 8 | 1 << 5;
const kScopeGlobal: u32 = 0;
const kScopeInput: u32 = 1;
const kScopeOutput: u32 = 2;
const kPropClassInfo: u32 = 0;
const kPropStreamFormat: u32 = 8;
const kPropMaxFrames: u32 = 14;
const kPropRenderCallback: u32 = 23;
const kPropCocoaUI: u32 = 31;
const kPropLatency: u32 = 12;

fn cf_string(s: CFTypeRef) -> String {
    if s.is_null() { return String::new(); }
    unsafe {
        let len = CFStringGetLength(s) * 4 + 1;
        let mut buf = vec![0u8; len as usize];
        if CFStringGetCString(s, buf.as_mut_ptr(), len, 0x0800_0100) == 0 { return String::new(); }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).to_string()
    }
}

fn components(ty: u32) -> Vec<(AudioComponent, Desc)> {
    let want = Desc { ty, ..Default::default() };
    let mut out = vec![];
    let mut c = null_mut();
    loop {
        c = unsafe { AudioComponentFindNext(c, &want) };
        if c.is_null() { break; }
        let mut d = Desc::default();
        if unsafe { AudioComponentGetDescription(c, &mut d) } == 0 { out.push((c, d)); }
    }
    out
}

/// Effect Audio Units: "aufx" and "aumf", Apple's own included.
pub fn scan() -> Vec<PluginInfo> {
    let mut out = vec![];
    for ty in [kEffect, kMusicEffect] {
        for (c, d) in components(ty) {
            let mut name: CFTypeRef = null();
            unsafe { AudioComponentCopyName(c, &mut name) };
            let full = cf_string(name);
            if !name.is_null() { unsafe { CFRelease(name) } }
            // AudioComponent names are "Manufacturer: Plug-in".
            let (vendor, name) = match full.split_once(": ") { Some((v, n)) => (v.trim().to_string(), n.trim().to_string()), None => (String::new(), full.clone()) };
            out.push(PluginInfo { kind: "au".into(), id: format!("{}:{}:{}", fourcc_str(d.ty), fourcc_str(d.sub), fourcc_str(d.manu)), name, vendor });
        }
    }
    out
}

fn find(id: &str) -> Option<AudioComponent> {
    let mut p = id.splitn(3, ':');
    let (ty, sub, manu) = (parse_fourcc(p.next()?)?, parse_fourcc(p.next()?)?, parse_fourcc(p.next()?)?);
    let want = Desc { ty, sub, manu, ..Default::default() };
    let c = unsafe { AudioComponentFindNext(null_mut(), &want) };
    if c.is_null() { None } else { Some(c) }
}

/// Where the render callback finds the input for the current `AudioUnitRender`.
struct Input { l: Vec<f32>, r: Vec<f32>, n: usize }

extern "C" fn render_input(refcon: *mut c_void, _flags: *mut u32, _ts: *const TimeStamp, _bus: u32, frames: u32, data: *mut BufferList) -> OSStatus {
    unsafe {
        let inp = &*(refcon as *const Input);
        let list = &mut *data;
        let n = (frames as usize).min(inp.n);
        for (i, src) in [&inp.l, &inp.r].into_iter().enumerate().take(list.count as usize) {
            let b = &mut list.buffers[i];
            if b.data.is_null() { b.data = src.as_ptr() as *mut c_void; b.bytes = (n * 4) as u32; continue; }
            std::ptr::copy_nonoverlapping(src.as_ptr(), b.data as *mut f32, n);
        }
    }
    0
}

pub struct AuPlugin {
    unit: AudioUnit,
    input: Box<Input>,
    sample_time: f64,
    view: *mut c_void,
}

// An AudioUnit may be rendered on one thread while its view lives on the main thread; that's how
// every host runs them.
unsafe impl Send for AuPlugin {}

impl AuPlugin {
    pub fn new(id: &str, sr: f64, max_block: usize) -> Result<Self, String> {
        let comp = find(id).ok_or_else(|| format!("Audio Unit {id} isn't installed"))?;
        let mut unit: AudioUnit = null_mut();
        let st = unsafe { AudioComponentInstanceNew(comp, &mut unit) };
        if st != 0 || unit.is_null() { return Err(format!("couldn't open the Audio Unit ({st})")); }
        let me = AuPlugin { unit, input: Box::new(Input { l: vec![0.0; max_block], r: vec![0.0; max_block], n: 0 }), sample_time: 0.0, view: null_mut() };
        let fmt = Asbd { sample_rate: sr, format_id: kLinearPCM, format_flags: kFloatNonInterleaved, bytes_per_packet: 4, frames_per_packet: 1, bytes_per_frame: 4, channels_per_frame: 2, bits_per_channel: 32, reserved: 0 };
        unsafe {
            for scope in [kScopeInput, kScopeOutput] {
                let s = AudioUnitSetProperty(unit, kPropStreamFormat, scope, 0, &fmt as *const _ as *const c_void, std::mem::size_of::<Asbd>() as u32);
                if s != 0 { return Err(format!("this Audio Unit doesn't take stereo at {} Hz ({s})", sr as u32)); }
            }
            let mf = max_block as u32;
            AudioUnitSetProperty(unit, kPropMaxFrames, kScopeGlobal, 0, &mf as *const _ as *const c_void, 4);
            let cb = CallbackStruct { proc_: render_input, refcon: &*me.input as *const Input as *mut c_void };
            let s = AudioUnitSetProperty(unit, kPropRenderCallback, kScopeInput, 0, &cb as *const _ as *const c_void, std::mem::size_of::<CallbackStruct>() as u32);
            if s != 0 { return Err(format!("couldn't feed the Audio Unit ({s})")); }
            let s = AudioUnitInitialize(unit);
            if s != 0 { return Err(format!("the Audio Unit wouldn't start ({s})")); }
        }
        Ok(me)
    }

    #[allow(dead_code)]
    pub fn latency(&self) -> f64 {
        let mut v = 0f64; let mut size = 8u32;
        unsafe { AudioUnitGetProperty(self.unit, kPropLatency, kScopeGlobal, 0, &mut v as *mut f64 as *mut c_void, &mut size) };
        v
    }
}

impl Drop for AuPlugin {
    fn drop(&mut self) {
        self.detach_editor();
        unsafe { AudioUnitUninitialize(self.unit); AudioComponentInstanceDispose(self.unit); }
    }
}

impl Plugin for AuPlugin {
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len().min(self.input.l.len());
        self.input.l[..n].copy_from_slice(&l[..n]);
        self.input.r[..n].copy_from_slice(&r[..n]);
        self.input.n = n;
        let mut list = BufferList { count: 2, buffers: [
            Buffer { channels: 1, bytes: (n * 4) as u32, data: l.as_mut_ptr() as *mut c_void },
            Buffer { channels: 1, bytes: (n * 4) as u32, data: r.as_mut_ptr() as *mut c_void },
        ] };
        let ts = TimeStamp { sample_time: self.sample_time, flags: 1, ..Default::default() };
        let mut flags = 0u32;
        let st = unsafe { AudioUnitRender(self.unit, &mut flags, &ts, 0, n as u32, &mut list) };
        self.sample_time += n as f64;
        if st != 0 { l[..n].copy_from_slice(&self.input.l[..n]); r[..n].copy_from_slice(&self.input.r[..n]); return; }
        // A unit may hand back its own buffers instead of filling ours.
        for (i, out) in [l, r].into_iter().enumerate() {
            let p = list.buffers[i].data as *const f32;
            if !p.is_null() && p != out.as_ptr() { unsafe { std::ptr::copy_nonoverlapping(p, out.as_mut_ptr(), n) } }
        }
    }

    fn reset(&mut self) { unsafe { AudioUnitReset(self.unit, kScopeGlobal, 0); } }

    fn save_state(&mut self) -> Option<Vec<u8>> {
        unsafe {
            let mut plist: CFTypeRef = null();
            let mut size = std::mem::size_of::<CFTypeRef>() as u32;
            if AudioUnitGetProperty(self.unit, kPropClassInfo, kScopeGlobal, 0, &mut plist as *mut CFTypeRef as *mut c_void, &mut size) != 0 || plist.is_null() { return None; }
            let data = CFPropertyListCreateData(null(), plist, 200 /* binary */, 0, null_mut());
            CFRelease(plist);
            if data.is_null() { return None; }
            let v = std::slice::from_raw_parts(CFDataGetBytePtr(data), CFDataGetLength(data) as usize).to_vec();
            CFRelease(data);
            Some(v)
        }
    }

    fn load_state(&mut self, bytes: &[u8]) -> Result<(), String> {
        unsafe {
            let data = CFDataCreate(null(), bytes.as_ptr(), bytes.len() as isize);
            let plist = CFPropertyListCreateWithData(null(), data, 0, null_mut(), null_mut());
            CFRelease(data);
            if plist.is_null() { return Err("unreadable state".into()); }
            let s = AudioUnitSetProperty(self.unit, kPropClassInfo, kScopeGlobal, 0, &plist as *const CFTypeRef as *const c_void, std::mem::size_of::<CFTypeRef>() as u32);
            CFRelease(plist);
            if s != 0 { return Err(format!("state refused ({s})")); }
        }
        Ok(())
    }

    fn attach_editor(&mut self, parent: *mut c_void) -> Result<(f64, f64), String> {
        if !self.view.is_null() { self.detach_editor(); }
        let view = unsafe { cocoa_view(self.unit) }.or_else(|| unsafe { generic_view(self.unit) }).ok_or("this Audio Unit has no view")?;
        self.view = view;
        Ok(unsafe { super::editor::embed(parent, view) })
    }

    fn detach_editor(&mut self) {
        if self.view.is_null() { return; }
        unsafe { super::editor::unembed(self.view) };
        self.view = null_mut();
    }
}

use objc2::runtime::{AnyClass, AnyObject};
use objc2::msg_send;
use objc2_foundation::{NSSize, NSString};

#[repr(C)]
struct CocoaViewInfo { bundle: CFTypeRef, class: [CFTypeRef; 1] }

/// The unit's own Cocoa view, from the view bundle it names (AUv2 and bridged v3 units).
unsafe fn cocoa_view(unit: AudioUnit) -> Option<*mut c_void> {
    let (mut size, mut w) = (0u32, 0u8);
    if AudioUnitGetPropertyInfo(unit, kPropCocoaUI, kScopeGlobal, 0, &mut size, &mut w) != 0 || size == 0 { return None; }
    let mut buf = vec![0u8; size as usize];
    if AudioUnitGetProperty(unit, kPropCocoaUI, kScopeGlobal, 0, buf.as_mut_ptr() as *mut c_void, &mut size) != 0 { return None; }
    let info = &*(buf.as_ptr() as *const CocoaViewInfo);
    let class_name = cf_string(info.class[0]);
    let url = info.bundle as *mut AnyObject; // CFURL is toll-free bridged with NSURL
    let mut view: *mut c_void = null_mut();
    let bundle: *mut AnyObject = msg_send![AnyClass::get(c"NSBundle")?, bundleWithURL: url];
    if !bundle.is_null() {
        let name = NSString::from_str(&class_name);
        let cls: *const AnyClass = msg_send![bundle, classNamed: &*name];
        if !cls.is_null() {
            let factory: *mut AnyObject = msg_send![&*cls, alloc];
            let factory: *mut AnyObject = msg_send![factory, init];
            if !factory.is_null() {
                let v: *mut AnyObject = msg_send![factory, uiViewForAudioUnit: unit, withSize: NSSize::new(0.0, 0.0)];
                if !v.is_null() { let _: *mut AnyObject = msg_send![v, retain]; view = v as *mut c_void; }
                let _: () = msg_send![factory, release];
            }
        }
    }
    CFRelease(info.bundle);
    CFRelease(info.class[0]);
    if view.is_null() { None } else { Some(view) }
}

/// Apple's generic parameter view (CoreAudioKit), for units without a view of their own.
unsafe fn generic_view(unit: AudioUnit) -> Option<*mut c_void> {
    #[link(name = "CoreAudioKit", kind = "framework")]
    extern "C" {}
    let cls = AnyClass::get(c"AUGenericView")?;
    let v: *mut AnyObject = msg_send![cls, alloc];
    let v: *mut AnyObject = msg_send![v, initWithAudioUnit: unit];
    if v.is_null() { return None; }
    let _: () = msg_send![v, setShowsExpertParameters: true];
    Some(v as *mut c_void)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apples_delay_runs_silently_offline() {
        let all = scan();
        let Some(d) = all.iter().find(|p| p.vendor == "Apple" && p.name.contains("AUDelay")) else { eprintln!("no AUDelay here"); return };
        let mut p = AuPlugin::new(&d.id, 48000.0, 512).expect("AUDelay loads");
        let mut l = vec![0.0f32; 512]; l[0] = 1.0;
        let mut r = l.clone();
        let mut heard = 0usize;
        for blk in 0..150 { // AUDelay's default time is a second
            p.process(&mut l, &mut r);
            if l.iter().any(|x| x.abs() > 0.01) && blk > 0 { heard += 1; }
            l.fill(0.0); r.fill(0.0);
        }
        assert!(heard > 0, "AUDelay never repeated the click");
        let st = p.save_state().expect("state");
        p.load_state(&st).expect("state back");
    }
}
