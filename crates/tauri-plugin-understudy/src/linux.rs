//! Linux: captures of the webview itself, through WebKitGTK's C API. The plugin
//! runs with whatever `webkit2gtk` crate the app's Tauri resolves, and Tauri 2
//! releases differ in it, so naming that crate's types here would tie the
//! plugin to one of them. The C library underneath is the same for all.

use std::ffi::{c_char, c_double, c_int, c_uint, c_void, CStr};
use std::ptr::null_mut;
use std::time::Duration;

use tauri::{Runtime, WebviewWindow};
use tokio::sync::oneshot;

use crate::server::ImageFormat;

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);
/// `WEBKIT_SNAPSHOT_REGION_VISIBLE` and `WEBKIT_SNAPSHOT_OPTIONS_NONE`.
const REGION_VISIBLE: c_uint = 0;
const OPTIONS_NONE: c_uint = 0;

#[repr(C)]
struct GError {
    domain: u32,
    code: c_int,
    message: *mut c_char,
}

type AsyncReady = unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void);

#[link(name = "webkit2gtk-4.1")]
extern "C" {
    fn webkit_web_view_get_snapshot(
        view: *mut c_void,
        region: c_uint,
        options: c_uint,
        cancellable: *mut c_void,
        callback: AsyncReady,
        data: *mut c_void,
    );
    fn webkit_web_view_get_snapshot_finish(
        view: *mut c_void,
        result: *mut c_void,
        error: *mut *mut GError,
    ) -> *mut c_void;
}

#[link(name = "cairo")]
extern "C" {
    fn cairo_image_surface_get_width(surface: *mut c_void) -> c_int;
    fn cairo_image_surface_get_height(surface: *mut c_void) -> c_int;
    fn cairo_surface_set_device_scale(surface: *mut c_void, x: c_double, y: c_double);
    fn cairo_surface_destroy(surface: *mut c_void);
}

#[link(name = "gdk-3")]
extern "C" {
    fn gdk_pixbuf_get_from_surface(
        surface: *mut c_void,
        x: c_int,
        y: c_int,
        width: c_int,
        height: c_int,
    ) -> *mut c_void;
}

#[link(name = "gdk_pixbuf-2.0")]
extern "C" {
    fn gdk_pixbuf_save_to_bufferv(
        pixbuf: *mut c_void,
        buffer: *mut *mut c_char,
        size: *mut usize,
        kind: *const c_char,
        keys: *mut *mut c_char,
        values: *mut *mut c_char,
        error: *mut *mut GError,
    ) -> c_int;
}

#[link(name = "gobject-2.0")]
extern "C" {
    fn g_object_unref(object: *mut c_void);
}

#[link(name = "glib-2.0")]
extern "C" {
    fn g_free(memory: *mut c_void);
    fn g_error_free(error: *mut GError);
}

type Captured = Result<Vec<u8>, String>;

struct Request {
    format: ImageFormat,
    sender: oneshot::Sender<Captured>,
}

/// The GObject behind a gtk-rs wrapper, still owned by the wrapper.
fn object<T>(wrapper: &T) -> *mut c_void {
    // Every gtk-rs object is `repr(transparent)` over its pointer.
    const { assert!(size_of::<T>() == size_of::<*mut c_void>()) };
    // SAFETY: same size, checked above, and a wrapper is never null.
    unsafe { std::mem::transmute_copy(wrapper) }
}

/// Captures the webview's visible viewport at device resolution.
pub async fn snapshot<R: Runtime>(window: &WebviewWindow<R>, format: ImageFormat) -> Captured {
    let (sender, receiver) = oneshot::channel();
    window
        .with_webview(move |webview| {
            let view = webview.inner();
            let request = Box::new(Request { format, sender });
            // SAFETY: on the main thread with a live web view, which WebKit
            // holds until the callback; the callback takes the request back.
            unsafe {
                webkit_web_view_get_snapshot(
                    object(&view),
                    REGION_VISIBLE,
                    OPTIONS_NONE,
                    null_mut(),
                    captured,
                    Box::into_raw(request).cast(),
                );
            }
        })
        .map_err(|error| error.to_string())?;
    tokio::time::timeout(CAPTURE_TIMEOUT, receiver)
        .await
        .map_err(|_| "the snapshot did not complete in time".to_owned())?
        .map_err(|_| "the snapshot was abandoned".to_owned())?
}

unsafe extern "C" fn captured(view: *mut c_void, result: *mut c_void, data: *mut c_void) {
    let Request { format, sender } = *Box::from_raw(data.cast::<Request>());
    let mut error = null_mut();
    let surface = webkit_web_view_get_snapshot_finish(view, result, &mut error);
    let image = if surface.is_null() {
        Err(take_message(error))
    } else {
        let image = encode(surface, format);
        cairo_surface_destroy(surface);
        image
    };
    // A capture that timed out has no one waiting for it.
    let _ = sender.send(image);
}

unsafe fn encode(surface: *mut c_void, format: ImageFormat) -> Captured {
    // Read the pixels as they are, not scaled back to CSS pixels.
    cairo_surface_set_device_scale(surface, 1.0, 1.0);
    let pixbuf = gdk_pixbuf_get_from_surface(
        surface,
        0,
        0,
        cairo_image_surface_get_width(surface),
        cairo_image_surface_get_height(surface),
    );
    if pixbuf.is_null() {
        return Err("the snapshot has no bitmap".to_owned());
    }
    let kind = match format {
        ImageFormat::Png => c"png",
        ImageFormat::Jpeg => c"jpeg",
    };
    let (mut buffer, mut size, mut error) = (null_mut(), 0, null_mut());
    let saved = gdk_pixbuf_save_to_bufferv(
        pixbuf,
        &mut buffer,
        &mut size,
        kind.as_ptr(),
        null_mut(),
        null_mut(),
        &mut error,
    );
    g_object_unref(pixbuf);
    if saved == 0 {
        return Err(take_message(error));
    }
    let bytes = std::slice::from_raw_parts(buffer.cast::<u8>(), size).to_vec();
    g_free(buffer.cast());
    Ok(bytes)
}

unsafe fn take_message(error: *mut GError) -> String {
    if error.is_null() || (*error).message.is_null() {
        return "the snapshot failed without an error".to_owned();
    }
    let message = CStr::from_ptr((*error).message)
        .to_string_lossy()
        .into_owned();
    g_error_free(error);
    message
}
