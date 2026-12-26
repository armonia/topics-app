//! `alert`, `confirm` and `prompt` for the pages of the native browser pane.
//!
//! WKWebView shows nothing on its own: the three calls go to its `WKUIDelegate`,
//! and wry 0.57 implements none of them, so `confirm()` answered `false` in
//! silence. They are added to wry's delegate class at runtime, like the
//! navigation-failure hook. WebView2 and WebKitGTK draw their own dialogs and wry
//! leaves them on, so this file is macOS only.
//!
//! The delegate class is shared with Topics' own UI, so only the webviews passed
//! to [`adopt`] get a dialog; any other keeps the silent default.
//!
//! The dialog is a sheet on the window hosting the page, never `runModal`: the
//! main thread keeps serving the rest of the app while the page waits.

use objc2::runtime::{AnyClass, AnyObject, Bool, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use std::ffi::{c_char, c_void};

type Id = *mut AnyObject;

extern "C" {
    fn class_addMethod(cls: *const AnyClass, name: Sel, imp: *const c_void, types: *const c_char) -> Bool;
    fn objc_setAssociatedObject(object: Id, key: *const c_void, value: Id, policy: usize);
    fn objc_getAssociatedObject(object: Id, key: *const c_void) -> Id;
}

const RETAIN_NONATOMIC: usize = 1;
/// `NSAlertFirstButtonReturn`.
const FIRST_BUTTON: isize = 1000;

// Keys of the objects hung on a webview: they die with it, so a new view at a
// recycled address inherits nothing. `static mut` keeps the two addresses apart.
/// Present on an adopted webview; holds the address whose dialogs are muted.
static mut MUTED: u8 = 0;
/// The address of the last page that opened a dialog.
static mut SEEN: u8 = 0;

unsafe fn put(webview: Id, key: *const u8, text: &str) {
    let value = NSString::from_str(text);
    objc_setAssociatedObject(webview, key.cast(), (&*value as *const NSString as Id).cast(), RETAIN_NONATOMIC);
}

unsafe fn read(webview: Id, key: *const u8) -> Option<String> {
    text_of(objc_getAssociatedObject(webview, key.cast()))
}

unsafe fn text_of(value: Id) -> Option<String> {
    (!value.is_null()).then(|| (*value.cast::<NSString>()).to_string())
}

/// Give `webview` (a `WKWebView`) visible dialogs.
///
/// # Safety
/// Main thread only, with a live `WKWebView` pointer.
pub(crate) unsafe fn adopt(webview: Id) {
    if webview.is_null() {
        return;
    }
    let delegate: Id = msg_send![webview, UIDelegate];
    if delegate.is_null() {
        return;
    }
    let class: &AnyClass = msg_send![delegate, class];
    // `class_addMethod` never replaces a method: a wry that grows its own wins.
    let alert: extern "C-unwind" fn(Id, Sel, Id, Id, Id, &block2::Block<dyn Fn()>) = alert_panel;
    class_addMethod(
        class,
        sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
        alert as *const c_void,
        c"v@:@@@@?".as_ptr(),
    );
    let confirm: extern "C-unwind" fn(Id, Sel, Id, Id, Id, &block2::Block<dyn Fn(Bool)>) = confirm_panel;
    class_addMethod(
        class,
        sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
        confirm as *const c_void,
        c"v@:@@@@?".as_ptr(),
    );
    let prompt: extern "C-unwind" fn(Id, Sel, Id, Id, Id, Id, &block2::Block<dyn Fn(Id)>) = prompt_panel;
    class_addMethod(
        class,
        sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:),
        prompt as *const c_void,
        c"v@:@@@@@?".as_ptr(),
    );
    put(webview, &raw const MUTED, "");
    // WebKit reads which methods a delegate answers when it is SET.
    let _: () = msg_send![webview, setUIDelegate: delegate];
}

extern "C-unwind" fn alert_panel(_: Id, _: Sel, webview: Id, message: Id, frame: Id, done: &block2::Block<dyn Fn()>) {
    eprintln!("DBG delegate called");
    let done = done.copy();
    unsafe { show(webview, frame, message, false, None, move |_, _| done.call(())) }
}

extern "C-unwind" fn confirm_panel(_: Id, _: Sel, webview: Id, message: Id, frame: Id, done: &block2::Block<dyn Fn(Bool)>) {
    eprintln!("DBG delegate called");
    let done = done.copy();
    unsafe { show(webview, frame, message, true, None, move |ok, _| done.call((Bool::new(ok),))) }
}

extern "C-unwind" fn prompt_panel(
    _: Id,
    _: Sel,
    webview: Id,
    message: Id,
    default_text: Id,
    frame: Id,
    done: &block2::Block<dyn Fn(Id)>,
) {
    eprintln!("DBG delegate called");
    let done = done.copy();
    unsafe {
        let preset = text_of(default_text).unwrap_or_default();
        show(webview, frame, message, true, Some(preset), move |ok, field| {
            // `null` to the page is Cancel; an empty field with OK is "".
            let value: Id = if ok && !field.is_null() { msg_send![field, stringValue] } else { std::ptr::null_mut() };
            done.call((value,));
        })
    }
}

/// Show one dialog and hand `answer` the choice and the text field (null without
/// one). `answer` runs exactly once on every path: WebKit raises on a completion
/// handler that is dropped uncalled.
unsafe fn show(
    webview: Id,
    frame: Id,
    message: Id,
    cancellable: bool,
    preset: Option<String>,
    answer: impl Fn(bool, Id) + 'static,
) {
    eprintln!("DBG step 0");
    let url: Id = msg_send![webview, URL];
    let address: Id = if url.is_null() { url } else { msg_send![url, absoluteString] };
    let page = text_of(address).unwrap_or_else(|| "about:blank".into());
    let window: Id = msg_send![webview, window];
    // A window nobody can see would leave the page waiting on an invisible sheet.
    let visible = !window.is_null() && {
        let shown: bool = msg_send![window, isVisible];
        shown
    };
    let muted = read(webview, &raw const MUTED);
    if !visible || muted.as_deref().is_none_or(|m| m == page) {
        answer(false, std::ptr::null_mut());
        return;
    }

    eprintln!("DBG step 1");
    let origin: Id = msg_send![frame, securityOrigin];
    let host: Id = msg_send![origin, host];
    let title = match text_of(host) {
        Some(h) if !h.is_empty() => format!("{h} says"),
        _ => "This page says".into(),
    };
    let alert: objc2::rc::Retained<AnyObject> = msg_send![class!(NSAlert), new];
    let _: () = msg_send![&*alert, setMessageText: &*NSString::from_str(&title)];
    let body = NSString::from_str(&text_of(message).unwrap_or_default());
    let _: () = msg_send![&*alert, setInformativeText: &*body];
    let _: Id = msg_send![&*alert, addButtonWithTitle: &*NSString::from_str("OK")];
    if cancellable {
        // AppKit gives Escape to a button with this title.
        let _: Id = msg_send![&*alert, addButtonWithTitle: &*NSString::from_str("Cancel")];
    }
    eprintln!("DBG step 2");
    let field: Option<objc2::rc::Retained<AnyObject>> = preset.map(|preset| {
        let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(260.0, 24.0));
        let field: objc2::rc::Allocated<AnyObject> = msg_send![class!(NSTextField), alloc];
        let field: objc2::rc::Retained<AnyObject> = msg_send![field, initWithFrame: rect];
        let _: () = msg_send![&*field, setStringValue: &*NSString::from_str(&preset)];
        let _: () = msg_send![&*alert, setAccessoryView: &*field];
        let sheet: Id = msg_send![&*alert, window];
        let _: () = msg_send![sheet, setInitialFirstResponder: &*field];
        field
    });
    eprintln!("DBG step 3");
    // From the second dialog of a page on, the person can end a dialog loop: the
    // sheet blocks its window, so closing the pane is not a way out.
    let again = read(webview, &raw const SEEN).as_deref() == Some(page.as_str());
    put(webview, &raw const SEEN, &page);
    if again {
        let _: () = msg_send![&*alert, setShowsSuppressionButton: true];
        let tick: Id = msg_send![&*alert, suppressionButton];
        let _: () = msg_send![tick, setTitle: &*NSString::from_str("Stop this page from opening dialogs")];
    }

    // Retained: the pane can be closed while its sheet is still up.
    let view = objc2::rc::Retained::retain(webview);
    let shown = alert.clone();
    let done = block2::RcBlock::new(move |response: isize| {
        if again {
            let tick: Id = msg_send![&*shown, suppressionButton];
            let state: isize = msg_send![tick, state];
            if let (1, Some(view)) = (state, &view) {
                put(objc2::rc::Retained::as_ptr(view).cast_mut(), &raw const MUTED, &page);
            }
        }
        let field = field.as_ref().map_or(std::ptr::null_mut(), |f| objc2::rc::Retained::as_ptr(f).cast_mut());
        answer(response == FIRST_BUTTON, field);
    });
    eprintln!("DBG step 4");
    let _: () = msg_send![&*alert, beginSheetModalForWindow: window, completionHandler: &*done];
    eprintln!("DBG sheet begun");
}
