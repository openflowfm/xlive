//! Plug-in editor windows (macOS): one floating window per open insert, made and closed on the
//! main thread, with the plug-in's own view inside.

use super::plugins::Plugin;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{msg_send, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSBackingStoreType, NSView, NSWindow, NSWindowStyleMask};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{Arc, Mutex};

struct Win { window: Retained<NSWindow>, _container: Retained<NSView> }

thread_local! {
    // Main thread only: AppKit objects never leave it.
    static OPEN: RefCell<HashMap<String, Win>> = RefCell::new(HashMap::new());
}

/// Show the editor for insert `id`, bringing its window forward if it's already made.
pub fn open(id: &str, title: &str, plugin: &Arc<Mutex<Box<dyn Plugin>>>) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("editor windows open on the main thread")?;
    if let Some(done) = OPEN.with(|o| o.borrow().get(id).map(|w| { w.window.makeKeyAndOrderFront(None); })) { return Ok(done); }
    let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(480.0, 320.0));
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(NSWindow::alloc(mtm), frame,
            NSWindowStyleMask::Titled | NSWindowStyleMask::Closable | NSWindowStyleMask::Miniaturizable, NSBackingStoreType::Buffered, false)
    };
    // Closing hides it; we own its lifetime (a programmatic window would otherwise free itself).
    unsafe { window.setReleasedWhenClosed(false) };
    window.setTitle(&NSString::from_str(title));
    // Like a DAW's plug-in windows: above the console, gone while the app is in the background.
    window.setLevel(3);
    window.setHidesOnDeactivate(true);
    let container = NSView::initWithFrame(NSView::alloc(mtm), frame);
    window.setContentView(Some(&container));
    let size = {
        let mut p = plugin.lock().map_err(|_| "plug-in is busy")?;
        p.attach_editor(Retained::as_ptr(&container) as *mut c_void)?
    };
    let size = NSSize::new(size.0.max(120.0), size.1.max(60.0));
    container.setFrameSize(size);
    window.setContentSize(size);
    window.center();
    window.makeKeyAndOrderFront(None);
    OPEN.with(|o| o.borrow_mut().insert(id.to_string(), Win { window, _container: container }));
    Ok(())
}

/// Take insert `id`'s editor down (it's being removed, or the console is closing).
pub fn close(id: &str, plugin: Option<&Arc<Mutex<Box<dyn Plugin>>>>) {
    let Some(w) = OPEN.with(|o| o.borrow_mut().remove(id)) else { return };
    if let Some(p) = plugin { if let Ok(mut p) = p.lock() { p.detach_editor(); } }
    w.window.orderOut(None);
    w.window.close();
}

/// Put a plug-in's own NSView into an editor container; returns the view's size.
///
/// # Safety
/// `parent` and `view` are live NSViews, on the main thread.
pub unsafe fn embed(parent: *mut c_void, view: *mut c_void) -> (f64, f64) {
    let parent = parent as *mut AnyObject;
    let view = view as *mut AnyObject;
    let frame: NSRect = msg_send![view, frame];
    let _: () = msg_send![view, setFrameOrigin: NSPoint::new(0.0, 0.0)];
    let _: () = msg_send![parent, addSubview: view];
    (frame.size.width, frame.size.height)
}

/// Undo `embed`, releasing the reference the embedder held.
///
/// # Safety
/// `view` is the live NSView `embed` was given, on the main thread.
pub unsafe fn unembed(view: *mut c_void) {
    let view = view as *mut AnyObject;
    let _: () = msg_send![view, removeFromSuperview];
    let _: () = msg_send![view, release];
}
