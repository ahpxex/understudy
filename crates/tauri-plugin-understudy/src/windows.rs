//! Windows: a window shown behind the others, and captures of the webview
//! itself.

use std::ffi::c_void;
use std::time::Duration;

use tauri::{Runtime, WebviewWindow};
use tokio::sync::oneshot;
use webview2_com::CapturePreviewCompletedHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
};
use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{IStream, STREAM_SEEK_END, STREAM_SEEK_SET};
use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
};

use crate::server::ImageFormat;

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);

type Captured = Result<Vec<u8>, String>;

/// Shows the window without activating it (tao does so for a window built
/// unfocused) and puts it below every other window.
pub fn show_behind_other_windows<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    window.show()?;
    let handle = window.hwnd()?.0 as usize;
    window.run_on_main_thread(move || {
        // SAFETY: the window's own handle, on the thread that owns it.
        let moved = unsafe {
            SetWindowPos(
                HWND(handle as *mut c_void),
                Some(HWND_BOTTOM),
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            )
        };
        if let Err(error) = moved {
            log::warn!("understudy: could not put the window behind the others: {error}");
        }
    })
}

/// Captures the webview's visible viewport at device resolution.
pub async fn snapshot<R: Runtime>(window: &WebviewWindow<R>, format: ImageFormat) -> Captured {
    let (sender, receiver) = oneshot::channel();
    window
        .with_webview(move |webview| {
            let controller = webview.controller();
            // The app's Tauri may resolve another release of webview2-com than
            // this plugin; the COM interface behind both is the same one.
            // SAFETY: a COM interface is `repr(transparent)` over its pointer,
            // and `controller` keeps it alive for the borrow.
            let controller = unsafe { std::mem::transmute::<&_, &*mut c_void>(&controller) };
            let Some(controller) =
                (unsafe { ICoreWebView2Controller::from_raw_borrowed(controller) })
            else {
                let _ = sender.send(Err("the webview has no controller".to_owned()));
                return;
            };
            capture(controller, format, sender);
        })
        .map_err(|error| error.to_string())?;
    tokio::time::timeout(CAPTURE_TIMEOUT, receiver)
        .await
        .map_err(|_| "the snapshot did not complete in time".to_owned())?
        .map_err(|_| "the snapshot was abandoned".to_owned())?
}

/// Starts a capture that answers through `sender`, now or once it is done.
fn capture(
    controller: &ICoreWebView2Controller,
    format: ImageFormat,
    sender: oneshot::Sender<Captured>,
) {
    let format = match format {
        ImageFormat::Png => COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
        ImageFormat::Jpeg => COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
    };
    // Shared by the completion handler and the paths that never reach it.
    let sender = std::rc::Rc::new(std::cell::Cell::new(Some(sender)));
    let answer = {
        let sender = sender.clone();
        move |image: Captured| {
            if let Some(sender) = sender.take() {
                // A capture that timed out has no one waiting for it.
                let _ = sender.send(image);
            }
        }
    };
    // SAFETY: on the thread that owns the webview; the handler and the stream
    // are reference counted and outlive the call.
    let started = unsafe {
        controller.CoreWebView2().and_then(|view| {
            let stream = CreateStreamOnHGlobal(Default::default(), true)?;
            let written = stream.clone();
            let answer = answer.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                answer(
                    result
                        .and_then(|()| read_all(&written))
                        .map_err(|error| error.to_string()),
                );
                Ok(())
            }));
            view.CapturePreview(format, &stream, &handler)
        })
    };
    if let Err(error) = started {
        answer(Err(error.to_string()));
    }
}

fn read_all(stream: &IStream) -> windows::core::Result<Vec<u8>> {
    let mut size = 0;
    // SAFETY: an in-memory stream no one else reads; the buffer holds `size` bytes.
    unsafe {
        stream.Seek(0, STREAM_SEEK_END, Some(&mut size))?;
        stream.Seek(0, STREAM_SEEK_SET, None)?;
        let mut bytes = vec![0; size as usize];
        let mut read = 0;
        stream
            .Read(
                bytes.as_mut_ptr().cast(),
                bytes.len() as u32,
                Some(&mut read),
            )
            .ok()?;
        bytes.truncate(read as usize);
        Ok(bytes)
    }
}
