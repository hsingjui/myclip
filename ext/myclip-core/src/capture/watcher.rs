//! Background clipboard watcher with 50 ms debounce coalescing.

use std::{
    sync::{Arc, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[cfg(not(target_os = "windows"))]
use clipboard_rs::{ClipboardHandler, ClipboardWatcher, ClipboardWatcherContext, WatcherShutdown};

use crate::store::db::StoreEngine;

use super::processor::{ClipboardSource, SystemClipboard, capture_once};

/// Debounce window to coalesce rapid consecutive clipboard updates.
pub const DEBOUNCE_DURATION: Duration = Duration::from_millis(50);

/// Maximum total wait when clipboard events arrive continuously without pause.
const MAX_DEBOUNCE_WAIT: Duration = Duration::from_millis(250);

/// Polling interval used on macOS (`NSPasteboard.changeCount`).
#[cfg(target_os = "macos")]
const MACOS_POLL_INTERVAL: Duration = Duration::from_millis(150);

/// Debounced capture worker that coalesces burst notifications before reading
/// from a [`ClipboardSource`] and persisting into [`StoreEngine`].
pub struct DebouncedCapturer {
    trigger_tx: Option<mpsc::Sender<()>>,
    worker_thread: Option<JoinHandle<()>>,
}

impl DebouncedCapturer {
    /// Starts the debounced capture worker thread.
    pub fn start(
        store: Arc<StoreEngine>,
        source: Box<dyn ClipboardSource>,
        debounce: Duration,
    ) -> Result<Self, String> {
        let (trigger_tx, trigger_rx) = mpsc::channel::<()>();
        let worker_thread = thread::Builder::new()
            .name("myclip-capture-debounce".into())
            .spawn(move || run_debounce_loop(store, source, debounce, trigger_rx))
            .map_err(|err| format!("failed to spawn capture debounce thread: {err}"))?;

        Ok(Self {
            trigger_tx: Some(trigger_tx),
            worker_thread: Some(worker_thread),
        })
    }

    /// Returns a sender handle that notifies the debouncer of a clipboard change.
    pub fn trigger_sender(&self) -> Option<mpsc::Sender<()>> {
        self.trigger_tx.clone()
    }

    /// Signals a clipboard change event to the debouncer.
    pub fn notify_change(&self) {
        if let Some(tx) = &self.trigger_tx {
            let _ = tx.send(());
        }
    }

    /// Stops the debouncer thread and waits for it to exit.
    pub fn stop(&mut self) {
        self.trigger_tx.take();
        if let Some(handle) = self.worker_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for DebouncedCapturer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn run_debounce_loop(
    store: Arc<StoreEngine>,
    source: Box<dyn ClipboardSource>,
    debounce: Duration,
    rx: mpsc::Receiver<()>,
) {
    while rx.recv().is_ok() {
        let first_seen = Instant::now();
        let mut deadline = first_seen + debounce;
        let max_deadline = first_seen + MAX_DEBOUNCE_WAIT.max(debounce);

        loop {
            let now = Instant::now();
            if now >= deadline || now >= max_deadline {
                break;
            }
            let remaining = deadline.min(max_deadline).saturating_duration_since(now);
            match rx.recv_timeout(remaining) {
                Ok(()) => {
                    deadline = (Instant::now() + debounce).min(max_deadline);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }

        if store.is_paused() {
            continue;
        }
        let _ = capture_once(source.as_ref(), &store);
    }
}

#[cfg(not(target_os = "windows"))]
struct WatcherHandler {
    store: Arc<StoreEngine>,
    trigger_tx: mpsc::Sender<()>,
}

#[cfg(not(target_os = "windows"))]
impl ClipboardHandler for WatcherHandler {
    fn on_clipboard_change(&mut self) {
        if self.store.is_paused() {
            return;
        }
        let _ = self.trigger_tx.send(());
    }
}

/// Live OS clipboard capture service combining OS clipboard change notifications
/// (`WM_CLIPBOARDUPDATE` on Windows, `clipboard-rs` watcher elsewhere) with 50 ms debouncing.
pub struct CaptureService {
    #[cfg(not(target_os = "windows"))]
    shutdown: Option<WatcherShutdown>,
    #[cfg(target_os = "windows")]
    hwnd_raw: Option<isize>,
    watcher_thread: Option<JoinHandle<()>>,
    debouncer: DebouncedCapturer,
}

impl CaptureService {
    /// Starts monitoring the system clipboard and persisting new clips into `store`.
    pub fn start(store: Arc<StoreEngine>) -> Result<Self, String> {
        Self::start_with_debounce(store, DEBOUNCE_DURATION)
    }

    /// Starts monitoring the system clipboard with a custom debounce interval.
    pub fn start_with_debounce(
        store: Arc<StoreEngine>,
        debounce: Duration,
    ) -> Result<Self, String> {
        let source = SystemClipboard::new()?;
        let debouncer = DebouncedCapturer::start(Arc::clone(&store), Box::new(source), debounce)?;
        let trigger_tx = debouncer
            .trigger_sender()
            .ok_or_else(|| "capture debouncer channel unavailable".to_owned())?;

        #[cfg(target_os = "windows")]
        {
            let (hwnd_raw, watcher_thread) = win_watcher::start(store, trigger_tx)?;
            Ok(Self {
                hwnd_raw: Some(hwnd_raw),
                watcher_thread: Some(watcher_thread),
                debouncer,
            })
        }

        #[cfg(not(target_os = "windows"))]
        {
            #[cfg(target_os = "macos")]
            let mut watcher = ClipboardWatcherContext::new_with_interval(MACOS_POLL_INTERVAL)
                .map_err(|err| format!("failed to initialize clipboard watcher: {err}"))?;
            #[cfg(not(target_os = "macos"))]
            let mut watcher = ClipboardWatcherContext::new()
                .map_err(|err| format!("failed to initialize clipboard watcher: {err}"))?;

            let shutdown = watcher.get_shutdown_channel();
            watcher.add_handler(WatcherHandler { store, trigger_tx });

            let watcher_thread = thread::Builder::new()
                .name("myclip-capture-watcher".into())
                .spawn(move || {
                    watcher.start_watch();
                })
                .map_err(|err| format!("failed to spawn clipboard watcher thread: {err}"))?;

            Ok(Self {
                shutdown: Some(shutdown),
                watcher_thread: Some(watcher_thread),
                debouncer,
            })
        }
    }

    /// Stops the clipboard watcher and debouncer threads cleanly.
    pub fn stop(&mut self) {
        #[cfg(target_os = "windows")]
        if let Some(hwnd_raw) = self.hwnd_raw.take() {
            win_watcher::request_stop(hwnd_raw);
        }
        #[cfg(not(target_os = "windows"))]
        if let Some(shutdown) = self.shutdown.take() {
            shutdown.stop();
        }
        if let Some(handle) = self.watcher_thread.take() {
            let _ = handle.join();
        }
        self.debouncer.stop();
    }
}

impl Drop for CaptureService {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(target_os = "windows")]
mod win_watcher {
    use std::{
        ffi::c_void,
        sync::{Arc, Once, mpsc},
        thread::{self, JoinHandle},
    };

    use windows::{
        Win32::{
            Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM},
            System::{
                DataExchange::{AddClipboardFormatListener, RemoveClipboardFormatListener},
                LibraryLoader::GetModuleHandleW,
            },
            UI::WindowsAndMessaging::{
                CREATESTRUCTW, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW,
                GWLP_USERDATA, GetMessageW, GetWindowLongPtrW, HWND_MESSAGE, MSG, PostMessageW,
                PostQuitMessage, RegisterClassExW, SetWindowLongPtrW, TranslateMessage,
                WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLIPBOARDUPDATE, WM_CLOSE, WM_DESTROY,
                WM_NCCREATE, WM_NCDESTROY, WNDCLASSEXW,
            },
        },
        core::{PCWSTR, w},
    };

    use crate::store::db::StoreEngine;

    const CLASS_NAME: PCWSTR = w!("MyClipClipboardWatcherWindow");

    static REGISTER_CLASS: Once = Once::new();

    struct WinWatcherState {
        store: Arc<StoreEngine>,
        trigger_tx: mpsc::Sender<()>,
    }

    pub fn start(
        store: Arc<StoreEngine>,
        trigger_tx: mpsc::Sender<()>,
    ) -> Result<(isize, JoinHandle<()>), String> {
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<isize, String>>(1);

        let handle = thread::Builder::new()
            .name("myclip-capture-watcher".into())
            .spawn(move || {
                run_message_loop(store, trigger_tx, ready_tx);
            })
            .map_err(|err| format!("failed to spawn Windows clipboard watcher thread: {err}"))?;

        match ready_rx.recv() {
            Ok(Ok(hwnd_raw)) => Ok((hwnd_raw, handle)),
            Ok(Err(err)) => {
                let _ = handle.join();
                Err(err)
            }
            Err(_) => {
                let _ = handle.join();
                Err("Windows clipboard watcher thread terminated before signaling ready".into())
            }
        }
    }

    pub fn request_stop(hwnd_raw: isize) {
        if hwnd_raw != 0 {
            let hwnd = HWND(hwnd_raw as *mut c_void);
            // SAFETY: Posting `WM_CLOSE` to our message-only window is thread-safe.
            let _ = unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
        }
    }

    fn run_message_loop(
        store: Arc<StoreEngine>,
        trigger_tx: mpsc::Sender<()>,
        ready_tx: mpsc::SyncSender<Result<isize, String>>,
    ) {
        let hmodule = match unsafe { GetModuleHandleW(None) } {
            Ok(h) => HINSTANCE(h.0),
            Err(err) => {
                let _ = ready_tx.send(Err(format!("GetModuleHandleW failed: {err}")));
                return;
            }
        };

        REGISTER_CLASS.call_once(|| {
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(wnd_proc),
                hInstance: hmodule,
                lpszClassName: CLASS_NAME,
                ..Default::default()
            };
            // SAFETY: `wc` is properly initialized and `CLASS_NAME` is a static wide string.
            let _ = unsafe { RegisterClassExW(&wc) };
        });

        let state = Box::new(WinWatcherState { store, trigger_tx });
        let state_ptr = Box::into_raw(state);

        // SAFETY: Creating a message-only window (`HWND_MESSAGE`) owned by this thread.
        let hwnd = match unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                CLASS_NAME,
                w!("MyClip Clipboard Watcher"),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                Some(hmodule),
                Some(state_ptr.cast::<c_void>()),
            )
        } {
            Ok(hwnd) => hwnd,
            Err(err) => {
                // SAFETY: Window creation failed before `WM_NCDESTROY` could free `state_ptr`.
                unsafe { drop(Box::from_raw(state_ptr)) };
                let _ = ready_tx.send(Err(format!("CreateWindowExW failed: {err}")));
                return;
            }
        };

        // SAFETY: `hwnd` is a valid window owned by the current thread.
        if let Err(err) = unsafe { AddClipboardFormatListener(hwnd) } {
            let _ = unsafe { DestroyWindow(hwnd) };
            let _ = ready_tx.send(Err(format!("AddClipboardFormatListener failed: {err}")));
            return;
        }

        let _ = ready_tx.send(Ok(hwnd.0 as isize));

        let mut msg = MSG::default();
        // SAFETY: Standard Win32 message pump for the watcher thread.
        unsafe {
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_NCCREATE => {
                let cs = lparam.0 as *const CREATESTRUCTW;
                if let Some(cs_ref) = unsafe { cs.as_ref() } {
                    unsafe {
                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, cs_ref.lpCreateParams as isize);
                    }
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_CLIPBOARDUPDATE => {
                let ptr =
                    unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const WinWatcherState;
                if let Some(state) = unsafe { ptr.as_ref() }
                    && !state.store.is_paused()
                {
                    let _ = state.trigger_tx.send(());
                }
                LRESULT(0)
            }
            WM_CLOSE => {
                let _ = unsafe { RemoveClipboardFormatListener(hwnd) };
                let _ = unsafe { DestroyWindow(hwnd) };
                LRESULT(0)
            }
            WM_DESTROY => {
                unsafe { PostQuitMessage(0) };
                LRESULT(0)
            }
            WM_NCDESTROY => {
                let ptr =
                    unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0) } as *mut WinWatcherState;
                if !ptr.is_null() {
                    // SAFETY: Pointer was allocated via `Box::into_raw` and stored in `GWLP_USERDATA`.
                    unsafe { drop(Box::from_raw(ptr)) };
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }
}
