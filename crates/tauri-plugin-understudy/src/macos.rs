//! macOS: a webview that keeps working behind other windows, a window shown
//! without activating the app, and captures of the webview itself.

use std::ffi::c_void;
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

use block::ConcreteBlock;
use cocoa::base::{id, nil, NO, YES};
use objc::{class, msg_send, sel, sel_impl, Message};
use tauri::{Runtime, WebviewWindow};
use tokio::sync::oneshot;

use crate::processes::Role;
use crate::server::ImageFormat;

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);
const PROCESSES_TIMEOUT: Duration = Duration::from_secs(10);
/// `WKInactiveSchedulingPolicyNone` (macOS 14+).
const INACTIVE_SCHEDULING_NONE: isize = 2;
/// `NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical`:
/// work the user waits for, which does not keep the Mac itself awake.
const ACTIVITY_OPTIONS: u64 = 0x00EF_FFFF | 0xFF_0000_0000;
/// `NSBitmapImageFileTypePNG` and `NSBitmapImageFileTypeJPEG`.
const FILE_TYPE_PNG: usize = 4;
const FILE_TYPE_JPEG: usize = 3;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRetain(object: *const c_void) -> *const c_void;
    fn CFRelease(object: *const c_void);
}

/// A retained CGImage handed from the main thread to the encoder.
struct CgImage(*const c_void);

// SAFETY: CGImage is immutable and documented as thread-safe; the wrapper owns
// one retain and releases it exactly once.
unsafe impl Send for CgImage {}

impl Drop for CgImage {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}

/// WebKit throttles a webview whose window is hidden or covered: timers slow
/// down, animation frames and transitions stop, so waits stall. A driven app
/// needs the page to behave as if it were in front.
pub fn keep_rendering_in_background<R: Runtime>(window: &WebviewWindow<R>) {
    let result = window.with_webview(|webview| unsafe {
        let webview = webview.inner() as id;
        let configuration: id = msg_send![webview, configuration];
        let preferences: id = msg_send![configuration, preferences];
        let responds: bool =
            msg_send![preferences, respondsToSelector: sel!(setInactiveSchedulingPolicy:)];
        if responds {
            let _: () =
                msg_send![preferences, setInactiveSchedulingPolicy: INACTIVE_SCHEDULING_NONE];
        }
        // WebKit SPI, the switch Safari's own automation uses: without it a
        // fully covered window counts as hidden whatever the policy above says.
        let responds: bool =
            msg_send![webview, respondsToSelector: sel!(_setWindowOcclusionDetectionEnabled:)];
        if responds {
            let _: () = msg_send![webview, _setWindowOcclusionDetectionEnabled: NO];
        } else {
            log::warn!(
                "understudy: WebKit offers no occlusion switch; covered windows may throttle"
            );
        }
    });
    if let Err(error) = result {
        log::warn!("understudy: could not configure the webview: {error}");
    }
}

/// macOS naps an app that has been behind others for half a minute: its process
/// drops to the lowest priority, and as the page's requests and layer commits
/// go through it, the page stands still for hundreds of milliseconds at a time.
/// A driven app is at work for whoever drives it, and says so until it exits.
pub fn stay_awake() {
    static BEGUN: Once = Once::new();
    BEGUN.call_once(|| unsafe {
        let pool: id = msg_send![class!(NSAutoreleasePool), new];
        let process: id = msg_send![class!(NSProcessInfo), processInfo];
        let reason: id =
            msg_send![class!(NSString), stringWithUTF8String: c"driven by Understudy".as_ptr()];
        let activity: id =
            msg_send![process, beginActivityWithOptions: ACTIVITY_OPTIONS reason: reason];
        // The activity ends when its token is released: held until exit.
        let _: id = msg_send![activity, retain];
        let _: () = msg_send![pool, drain];
    });
}

/// Orders the window in at the back of the screen list. It neither becomes key
/// nor activates the app, so the user's foreground app keeps its focus.
///
/// The user's pointer passes through it: resting over a part of the window that
/// shows, it would light up what lies under it, and a click there would give the
/// window the focus, both in the middle of a test. Input from a test is made in
/// the page and does not come this way.
pub fn show_behind_other_windows<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    let ns_window = window.ns_window()? as usize;
    window.run_on_main_thread(move || unsafe {
        let ns_window = ns_window as id;
        let _: () = msg_send![ns_window, setIgnoresMouseEvents: YES];
        let _: () = msg_send![ns_window, orderBack: nil];
    })
}

/// Captures the webview's visible viewport at device resolution.
pub async fn snapshot<R: Runtime>(
    window: &WebviewWindow<R>,
    format: ImageFormat,
) -> Result<Vec<u8>, String> {
    let (sender, receiver) = oneshot::channel::<Result<CgImage, String>>();
    let sender = Arc::new(Mutex::new(Some(sender)));
    window
        .with_webview(move |webview| unsafe {
            let webview = webview.inner() as id;
            let configuration: id = msg_send![class!(WKSnapshotConfiguration), new];
            // The frame that is on screen now; waiting for the next update
            // would stall on a window WebKit is not drawing.
            let _: () = msg_send![configuration, setAfterScreenUpdates: NO];
            let handler = ConcreteBlock::new(move |image: id, error: id| {
                let result = if image != nil {
                    let cg_image: *const c_void = msg_send![image, CGImageForProposedRect: std::ptr::null_mut::<c_void>() context: nil hints: nil];
                    if cg_image.is_null() {
                        Err("the snapshot has no bitmap".to_owned())
                    } else {
                        Ok(CgImage(CFRetain(cg_image)))
                    }
                } else {
                    Err(describe(error))
                };
                let sender = sender.lock().unwrap_or_else(|poison| poison.into_inner()).take();
                if let Some(sender) = sender {
                    let _ = sender.send(result);
                }
            })
            .copy();
            let _: () = msg_send![webview, takeSnapshotWithConfiguration: configuration completionHandler: &*handler];
            let _: () = msg_send![configuration, release];
        })
        .map_err(|error| error.to_string())?;
    let image = tokio::time::timeout(CAPTURE_TIMEOUT, receiver)
        .await
        .map_err(|_| "the snapshot did not complete in time".to_owned())?
        .map_err(|_| "the snapshot was abandoned".to_owned())??;
    tauri::async_runtime::spawn_blocking(move || encode(&image, format))
        .await
        .map_err(|error| error.to_string())?
}

fn describe(error: id) -> String {
    if error == nil {
        return "the snapshot failed without an error".to_owned();
    }
    unsafe {
        let description: id = msg_send![error, localizedDescription];
        let utf8: *const std::os::raw::c_char = msg_send![description, UTF8String];
        if utf8.is_null() {
            "the snapshot failed".to_owned()
        } else {
            std::ffi::CStr::from_ptr(utf8)
                .to_string_lossy()
                .into_owned()
        }
    }
}

fn encode(image: &CgImage, format: ImageFormat) -> Result<Vec<u8>, String> {
    unsafe {
        let pool: id = msg_send![class!(NSAutoreleasePool), new];
        let result = (|| {
            let rep: id = msg_send![class!(NSBitmapImageRep), alloc];
            let rep: id = msg_send![rep, initWithCGImage: image.0];
            if rep == nil {
                return Err("the snapshot could not be read".to_owned());
            }
            let _: id = msg_send![rep, autorelease];
            let (file_type, properties) = match format {
                ImageFormat::Png => (FILE_TYPE_PNG, msg_send![class!(NSDictionary), dictionary]),
                ImageFormat::Jpeg => {
                    let quality: id = msg_send![class!(NSNumber), numberWithDouble: 0.85f64];
                    let key: id = msg_send![class!(NSString), stringWithUTF8String: c"NSImageCompressionFactor".as_ptr()];
                    let properties: id =
                        msg_send![class!(NSDictionary), dictionaryWithObject: quality forKey: key];
                    (FILE_TYPE_JPEG, properties)
                }
            };
            let data: id =
                msg_send![rep, representationUsingType: file_type properties: properties];
            if data == nil {
                return Err("the snapshot could not be encoded".to_owned());
            }
            let length: usize = msg_send![data, length];
            let bytes: *const u8 = msg_send![data, bytes];
            Ok(std::slice::from_raw_parts(bytes, length).to_vec())
        })();
        let _: () = msg_send![pool, drain];
        result
    }
}

/// The processes WebKit runs for a webview. They are XPC services, not
/// children of the app, and which app they serve is not in the process table;
/// the webview names them (SPI, checked before use).
pub async fn webview_processes<R: Runtime>(
    window: &WebviewWindow<R>,
) -> Result<Vec<(u32, Role)>, String> {
    let (sender, receiver) = oneshot::channel();
    window
        .with_webview(move |webview| unsafe {
            let webview = webview.inner() as id;
            let configuration: id = msg_send![webview, configuration];
            let store: id = msg_send![configuration, websiteDataStore];
            let mut found = Vec::new();
            for (object, selector, role) in [
                (webview, sel!(_webProcessIdentifier), Role::Page),
                (webview, sel!(_gpuProcessIdentifier), Role::Gpu),
                (store, sel!(_networkProcessIdentifier), Role::Network),
            ] {
                let responds: bool = msg_send![object, respondsToSelector: selector];
                if !responds {
                    log::warn!("understudy: WebKit does not name its {role:?} process");
                    continue;
                }
                let pid: i32 = Message::send_message(&*object, selector, ()).unwrap_or_default();
                // 0: not started yet, or it has crashed.
                if pid > 0 {
                    found.push((pid as u32, role));
                }
            }
            // A request that gave up has no one waiting for the answer.
            let _ = sender.send(found);
        })
        .map_err(|error| error.to_string())?;
    tokio::time::timeout(PROCESSES_TIMEOUT, receiver)
        .await
        .map_err(|_| "the webview did not name its processes in time".to_owned())?
        .map_err(|_| "the webview was closed".to_owned())
}
