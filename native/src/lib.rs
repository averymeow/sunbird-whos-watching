//! WhosWatching native library for Sunbird on Discord Phoenix (Windows x86-64).
//!
//! Sunbird's JS surface (`phoenix.ui.patchView`) can only add text and up to eight
//! single-colour SVG icons to a view, so the plugin's JS badges cannot show a
//! spectator's real avatar. This library goes one level lower. Sunbird hands it
//! an [`Api`] with its own shared code index and hook helper; the library uses
//! `phoenix-sigs` to find, in the running Discord binary:
//!
//! * the render entry of the account-row panel view (`...::user_panel_view::PanelView`
//!   on older builds, `discord_desktop_user_panel_view::view::UserPanelView` since
//!   Discord Phoenix 2.0.101321/2.0.101652),
//! * GPUI's `Div` and `Img` builders and the struct offsets they need,
//!
//! hooks that render entry through `Api::hook`, and after the original renders,
//! appends one horizontal row of small round `Img` elements to the view's root,
//! each showing a spectator's avatar from `cdn.discordapp.com`. The plugin's JS
//! side sends the spectators to draw with the `ww_set_viewers` export.
//!
//! On builds where Sunbird's view table does not name the panel view (2.0.101652),
//! it uses Sunbird's own user-panel locator instead: the library finds the user
//! panel render, hooks the single call to it at the call site (Sunbird hooks the
//! render entry itself, and its ShadowHook refuses a second hook there), and
//! appends the row to the element that render returns. Hooking the call site
//! keeps every argument the render is called with, including the `&mut App`
//! newer builds need to build an `Img`. It first asks
//! `phoenix_sigs::locate::user_panel::user_panels`; when that locator fails (its
//! `wrap_call` check found no matching call on 2.0.101652), the library looks up
//! the render itself by the div id it names (`user-panels-host`, else
//! `user-panels`), with the same defaults Sunbird uses for its argument count,
//! and takes the render's single call site.
//!
//! Nothing here hard-codes an address or offset for a particular Discord
//! version; everything is located at runtime. It is still tied to one ABI (the
//! `Api` layout below and the Sunbird revision noted in `Cargo.toml`), and it
//! has not been run against a live Discord client. See `native/README.md`.

use std::{
    ffi::c_void,
    mem::offset_of,
    panic::{AssertUnwindSafe, catch_unwind},
    ptr,
    sync::{
        Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
};

use phoenix_hook::image::Image;
use phoenix_sigs::{
    index::{Index, Isa, Parts},
    locate::{
        gpui::{Gpui, gpui},
        gpui_layout::{GpuiLayout, StyleOffsets, gpui_layouts},
        image::img_builders,
        stack_arity,
        user_panel::{Anchor, MOST_ARGS, user_panels},
        views::views,
    },
};
use serde::Deserialize;

// ---------------------------------------------------------------------------
// Limits and names
// ---------------------------------------------------------------------------

/// The `Api::version` this library was written for.
const ABI_VERSION: u32 = 1;
/// Most avatars drawn in the row; extra spectators stay in the panel's count.
const MAX_AVATARS: usize = 8;
/// Avatar diameter in pixels (a 32px image is 16px per corner radius 8).
const AVATAR_PX: f32 = 16.0;
/// Space between avatars.
const ROW_GAP_PX: f32 = 2.0;
/// Longest avatar URL accepted from the plugin.
const MAX_URL: usize = 512;
/// Only Discord's CDN is drawn. The JS side only ever sends URLs under this prefix.
const URL_PREFIX: &str = "https://cdn.discordapp.com/";
/// The view's full Rust type name, and the suffix every build's name ends with.
/// The account-row panel view's full type path, newest Discord build first.
const PANEL_VIEW_NAMES: &[&str] = &[
    "discord_desktop_user_panel_view::view::UserPanelView",
    "discord_desktop::ui::user_panel_view::PanelView",
];
/// The older builds' path suffix, for when the full name is not in the table.
const PANEL_VIEW_SUFFIX: &str = "::user_panel_view::PanelView";

/// Buffer sizes Sunbird's `phoenix_sigs::layout` fixes for these GPUI structs.
const DIV_CAP: usize = 0x100;
const ANY_CAP: usize = 0x20;
const IMG_CAP: usize = 0x800;

/// `AlignItems::Center`.
const ALIGN_CENTER: u8 = 4;

// ---------------------------------------------------------------------------
// Sunbird's native API (crates/runtime/src/native.rs, ABI version 1)
// ---------------------------------------------------------------------------

type Reply = unsafe extern "C" fn(slot: *mut c_void, bytes: *const u8, len: usize);
type DrawCallback = unsafe extern "C" fn(renderer: usize, entering: i32);

/// Field-for-field copy of Sunbird's `Api`. Must stay in step with the runtime.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Api {
    version: u32,
    context: usize,
    /// Logs `text` as the plugin: 0 error, 1 warn, 2 info, 3 debug.
    log: unsafe extern "C" fn(context: usize, level: u32, text: *const u8, len: usize),
    /// Hooks `target` with Sunbird's ShadowHook; the original entry lands in `original`.
    /// Returns 0 on success. Every hook comes off when the plugin unloads.
    hook: unsafe extern "C" fn(
        context: usize,
        target: *mut c_void,
        detour: *mut c_void,
        original: *mut *mut c_void,
    ) -> i32,
    unhook: unsafe extern "C" fn(context: usize, target: *mut c_void) -> i32,
    query: unsafe extern "C" fn(
        context: usize,
        what: *const u8,
        len: usize,
        reply: Reply,
        slot: *mut c_void,
    ) -> i32,
    observe_draw: unsafe extern "C" fn(context: usize, callback: Option<DrawCallback>) -> i32,
    redraw: unsafe extern "C" fn(context: usize),
    /// The index of Discord's code as `phoenix_sigs::index::Parts`, valid for the process.
    index: unsafe extern "C" fn(context: usize) -> *const c_void,
    cached: unsafe extern "C" fn(
        context: usize,
        name: *const u8,
        len: usize,
        reply: Reply,
        slot: *mut c_void,
    ) -> i32,
    cache: unsafe extern "C" fn(
        context: usize,
        name: *const u8,
        len: usize,
        value: *const u8,
        value_len: usize,
    ) -> i32,
    keep_frames: unsafe extern "C" fn(context: usize, on: i32) -> i32,
    present_again: unsafe extern "C" fn(context: usize, pace_with_display: i32),
    backdrop: unsafe extern "C" fn(context: usize, drawing: i32, reason: *const u8, len: usize) -> i32,
}

// The plugin is only built for 64-bit Windows; make an accidental layout change fail the build.
#[cfg(target_pointer_width = "64")]
const _: () = {
    assert!(size_of::<Api>() == 112);
    assert!(offset_of!(Api, context) == 8);
    assert!(offset_of!(Api, hook) == 24);
    assert!(offset_of!(Api, redraw) == 56);
    assert!(offset_of!(Api, index) == 64);
    assert!(offset_of!(Api, keep_frames) == 88);
    assert!(offset_of!(Api, backdrop) == 104);
};

// ---------------------------------------------------------------------------
// Raw GPUI buffers and the builder signatures decoded by phoenix-sigs
// ---------------------------------------------------------------------------

#[repr(C, align(16))]
struct RawDiv([u8; DIV_CAP]);

impl RawDiv {
    const fn zeroed() -> Self {
        Self([0; DIV_CAP])
    }

    fn as_mut_ptr(&mut self) -> *mut u8 {
        self.0.as_mut_ptr()
    }
}

#[repr(C, align(8))]
struct RawAny([u8; ANY_CAP]);

impl RawAny {
    const fn zeroed() -> Self {
        Self([0; ANY_CAP])
    }
}

#[repr(C, align(16))]
struct RawImg([u8; IMG_CAP]);

impl RawImg {
    const fn zeroed() -> Self {
        Self([0; IMG_CAP])
    }

    fn as_mut_ptr(&mut self) -> *mut u8 {
        self.0.as_mut_ptr()
    }
}

type DivNewFn = unsafe extern "C" fn(*mut RawDiv, usize) -> *mut RawDiv;
type DivMutFn = unsafe extern "C" fn(*mut RawDiv, *mut RawDiv) -> *mut RawDiv;
type DivStyleMutFn = unsafe extern "C" fn(*mut RawDiv) -> *mut u8;
type DivIntoAnyFn = unsafe extern "C" fn(*mut RawAny, *mut RawDiv) -> *mut RawAny;
type DivPushAnyFn = unsafe extern "C" fn(*mut c_void, *mut RawAny);
type ImgNewFn = unsafe extern "C" fn(*mut RawImg, *const u8, usize) -> *mut RawImg;
type ImgNewCxFn = unsafe extern "C" fn(*mut RawImg, *const u8, usize, usize) -> *mut RawImg;
type ImgIntoAnyFn = unsafe extern "C" fn(*mut RawAny, *mut RawImg) -> *mut RawAny;

/// A cached view's render closure: writes the finished element through `out`, returns `out`.
type RenderFn = unsafe extern "C" fn(*mut RawAny, usize, usize, usize) -> *mut RawAny;

/// The user panel render: x86-64 sret, the return slot first and `&mut App` last,
/// at most [`MOST_ARGS`] arguments. Extra arguments forwarded past the real count
/// are ignored by the callee, as Sunbird's own detour forwards all eight.
type UserPanelRenderFn =
    unsafe extern "C" fn(usize, usize, usize, usize, usize, usize, usize, usize) -> usize;

/// Which render entry the install hooks.
enum Target {
    /// The panel view's render entry, hooked through `Api::hook`.
    View(usize),
    /// The single call to the user panel render, hooked at the call site; `app_arg`
    /// is the argument index of its `&mut App` (the last one).
    UserPanel { site: usize, app_arg: usize },
}

/// The route that hooked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Route {
    View,
    UserPanel,
}

/// `gpui::img`: builds an `Img` from a source string, with the live `App` on newer builds.
enum ImgNew {
    Plain(ImgNewFn),
    WithCx(ImgNewCxFn),
}

/// Everything located once per process: the builders and the offsets they are used with.
struct Hooked {
    gpui: Gpui,
    layout: GpuiLayout,
    img_new: ImgNew,
    img_into_any: ImgIntoAnyFn,
    /// Offset of `Img`'s boxed `StyleRefinement` pointer inside the `Img` buffer.
    img_style_box: usize,
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/// One spectator to draw.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
struct Viewer {
    /// Discord user id; only used to drop duplicates.
    id: String,
    /// Avatar URL on Discord's CDN.
    url: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Status {
    /// `sunbird_native_init` has not run.
    NoApi,
    /// Locating or hooking is still in progress on the worker thread.
    Pending,
    /// The panel view is hooked; the row is drawn on every render.
    Hooked,
    /// Locating or hooking failed; the plugin falls back to its JS badges.
    Failed(String),
}

struct State {
    api: Option<Api>,
    /// The last viewer list the plugin sent.
    viewers: Vec<Viewer>,
    /// Whether the install worker thread is running.
    installing: bool,
    /// Why the last install failed, if it did.
    error: Option<String>,
}

impl State {
    fn status(&self) -> Status {
        if self.api.is_none() {
            return Status::NoApi;
        }
        if row_hooked() && HOOKED.get().is_some() {
            return Status::Hooked;
        }
        if let Some(error) = &self.error {
            return Status::Failed(error.clone());
        }
        Status::Pending
    }
}

static STATE: Mutex<State> = Mutex::new(State {
    api: None,
    viewers: Vec::new(),
    installing: false,
    error: None,
});

/// The view's render entry once located. Kept across reloads, since the address is the same.
static TARGET: AtomicUsize = AtomicUsize::new(0);
/// The entry that runs the original view render, filled in by `Api::hook`. Zero while unhooked.
static ORIG: AtomicUsize = AtomicUsize::new(0);
/// The call site of the user panel render, when the view route found no view.
static PANEL_SITE: AtomicUsize = AtomicUsize::new(0);
/// The argument index of the user panel render's `&mut App`, or `usize::MAX` before locating.
static PANEL_APP_ARG: AtomicUsize = AtomicUsize::new(usize::MAX);
/// The entry the user panel call site originally called, returned by `Image::hook_call`.
/// Zero while the call site is not redirected.
static PANEL_ORIG: AtomicUsize = AtomicUsize::new(0);
/// Discord's own image, kept for putting the user panel call instruction back on unload.
static HOST: OnceLock<&'static Image<'static>> = OnceLock::new();
/// The call bytes `Image::hook_call` replaced at the user panel call site, to
/// restore on unload: `(site, len, original bytes)`.
static SAVED_CALL: Mutex<Option<(usize, usize, [u8; 6])>> = Mutex::new(None);
/// The located builders. Set once; the addresses do not change while Discord runs.
static HOOKED: OnceLock<Hooked> = OnceLock::new();

/// Whether either route currently has its hook in place.
fn row_hooked() -> bool {
    ORIG.load(Ordering::Acquire) != 0 || PANEL_ORIG.load(Ordering::Acquire) != 0
}

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(PoisonError::into_inner)
}

fn log(api: &Api, level: u32, text: &str) {
    // SAFETY: the text is valid UTF-8 for the duration of the call, which copies it.
    unsafe { (api.log)(api.context, level, text.as_ptr(), text.len()) };
}

// ---------------------------------------------------------------------------
// Public exports
// ---------------------------------------------------------------------------

/// `int sunbird_native_init(const SunbirdApi *api)`. Stores the API and starts
/// locating the builders on a worker thread, because Sunbird's index can take
/// seconds to build and this runs on Discord's UI thread.
///
/// # Safety
///
/// `api` is Sunbird's live `Api` for the duration of the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_init(api: *const Api) -> i32 {
    if api.is_null() {
        return 1;
    }
    // SAFETY: the caller passes a valid `Api`.
    let api = unsafe { *api };
    if api.version != ABI_VERSION {
        return 2;
    }
    {
        let mut state = state();
        state.api = Some(api);
        state.error = None;
    }
    log(&api, 2, "whos-watching native: loaded");
    spawn_install(api);
    0
}

/// `void sunbird_native_unload(void)`. Takes the hook off and forgets the API.
/// Sunbird also removes every hook of a plugin on unload; doing it here keeps
/// the export usable if the library is ever unloaded on its own.
///
/// # Safety
///
/// Called by Sunbird when the plugin unloads.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_unload() {
    let target = TARGET.load(Ordering::Acquire);
    let api = state().api;
    if let (Some(api), true) = (api, target != 0 && ORIG.load(Ordering::Acquire) != 0) {
        // SAFETY: `target` is the entry this library hooked through the same API.
        let _ = unsafe { (api.unhook)(api.context, target as *mut c_void) };
    }
    if PANEL_ORIG.load(Ordering::Acquire) != 0 {
        restore_user_panel_call();
    }
    ORIG.store(0, Ordering::Release);
    PANEL_ORIG.store(0, Ordering::Release);
    let mut state = state();
    state.api = None;
    state.viewers.clear();
    state.error = None;
}

/// `void ww_set_viewers(const u8 *arg, usize len, reply, slot)`.
///
/// `arg` is a JSON array of `{"id": "...", "url": "https://cdn.discordapp.com/..."}`,
/// in display order, at most [`MAX_AVATARS`] are drawn. Replies with JSON:
/// `{"ok": true, "hooked": bool, "pending": bool, "error": string|null, "count": n}`,
/// or `{"ok": false, "error": "..."}` when `arg` is not such an array.
///
/// # Safety
///
/// `arg` points at `len` readable bytes for the call; `reply`, when given, is a
/// function pointer Sunbird provided.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ww_set_viewers(
    arg: *const u8,
    len: usize,
    reply: Option<Reply>,
    slot: *mut c_void,
) {
    let bytes: &[u8] = if arg.is_null() || len == 0 {
        &[]
    } else {
        // SAFETY: the host passes `len` readable bytes for the duration of the call.
        unsafe { std::slice::from_raw_parts(arg, len) }
    };
    let viewers = match parse_viewers(bytes) {
        Ok(viewers) => viewers,
        Err(error) => {
            reply_json(reply, slot, &format!("{{\"ok\":false,\"error\":{}}}", json_string(&error)));
            return;
        }
    };

    // Store first, then read the status with the lock released, so nothing that
    // can request a frame runs while STATE is held.
    let (changed, status, api, count) = {
        let mut state = state();
        let changed = state.viewers != viewers;
        state.viewers = viewers;
        (changed, state.status(), state.api, state.viewers.len())
    };
    if changed && let Some(api) = api {
        // Ask for a frame so the hooked view renders again with the new list.
        // SAFETY: plain call into Sunbird with its own context.
        unsafe { (api.redraw)(api.context) };
    }

    let (hooked, pending, error) = match &status {
        Status::Hooked => (true, false, None),
        Status::Pending | Status::NoApi => (false, true, None),
        Status::Failed(error) => (false, false, Some(error.clone())),
    };
    let error_json = error.as_deref().map_or_else(|| "null".to_owned(), json_string);
    reply_json(
        reply,
        slot,
        &format!(
            "{{\"ok\":true,\"hooked\":{hooked},\"pending\":{pending},\"error\":{error_json},\"count\":{count}}}"
        ),
    );
}

// ---------------------------------------------------------------------------
// Install: locate, then hook
// ---------------------------------------------------------------------------

fn spawn_install(api: Api) {
    {
        let mut state = state();
        if state.installing {
            return;
        }
        state.installing = true;
    }
    let spawned = std::thread::Builder::new()
        .name("whos-watching-native".to_owned())
        .spawn(move || {
            let result = ensure_hooked(&api);
            match &result {
                Ok(Route::View) => log(&api, 2, "avatar row: native library hooked the account-row panel view"),
                Ok(Route::UserPanel) => log(&api, 2, "avatar row: native library hooked the user panel render"),
                Err(error) => {
                    log(&api, 0, &format!("avatar row: native library could not hook the panel view: {error}; the plugin falls back to SVG badges"));
                }
            }
            {
                let mut state = state();
                state.installing = false;
                state.error = result.err();
            }
        });
    if let Err(error) = spawned {
        let mut state = state();
        state.installing = false;
        state.error = Some(format!("could not start the install thread: {error}"));
        log(&api, 0, &format!("avatar row: could not start the install thread: {error}"));
    }
}

/// Locates the panel view (or the user panel render) and the builders on first
/// use, then hooks that render through Sunbird. A reload after unload only hooks again.
fn ensure_hooked(api: &Api) -> Result<Route, String> {
    let mut view_target = TARGET.load(Ordering::Acquire);
    let mut panel_site = PANEL_SITE.load(Ordering::Acquire);
    if HOOKED.get().is_none() || (view_target == 0 && panel_site == 0) {
        let (found, builders) = locate(api)?;
        let _ = HOOKED.set(builders);
        match found {
            Target::View(addr) => {
                TARGET.store(addr, Ordering::Release);
                view_target = addr;
            }
            Target::UserPanel { site, app_arg } => {
                PANEL_APP_ARG.store(app_arg, Ordering::Release);
                PANEL_SITE.store(site, Ordering::Release);
                panel_site = site;
            }
        }
    }
    if view_target != 0 {
        if ORIG.load(Ordering::Acquire) != 0 {
            return Ok(Route::View);
        }
        let detour: RenderFn = render_detour;
        let mut original: *mut c_void = ptr::null_mut();
        // SAFETY: `view_target` is the panel view's render entry with `RenderFn`'s signature,
        // and the detour forwards every argument to the original Sunbird fills in.
        let rc = unsafe {
            (api.hook)(
                api.context,
                view_target as *mut c_void,
                detour as *const () as *mut c_void,
                &mut original,
            )
        };
        if rc != 0 || original.is_null() {
            return Err(format!("Sunbird's hook call returned {rc}"));
        }
        ORIG.store(original as usize, Ordering::Release);
        return Ok(Route::View);
    }
    if panel_site != 0 {
        if PANEL_ORIG.load(Ordering::Acquire) != 0 {
            return Ok(Route::UserPanel);
        }
        hook_user_panel_call(panel_site)?;
        return Ok(Route::UserPanel);
    }
    Err("neither the panel view nor the user panel render could be located".to_owned())
}

/// Length of the x86 call instruction at `site`, from its first bytes: `call rel32`
/// (5 bytes) or `call [rip + slot]` (6 bytes), the two `Image::hook_call` patches.
fn hookable_call_len(first: &[u8]) -> Option<usize> {
    match first {
        [0xE8, _] => Some(5),
        [0xFF, 0x15] => Some(6),
        _ => None,
    }
}

/// The argument index of the user panel render's `&mut App`, which is its last
/// argument, or an error when the render takes more arguments than a hook passes on.
fn panel_app_arg(args: usize) -> Result<usize, String> {
    if args == 0 {
        return Err("the user panel render takes no arguments".to_owned());
    }
    if args > MOST_ARGS {
        return Err(format!(
            "the user panel render takes {args} arguments, more than the {MOST_ARGS} a hook forwards"
        ));
    }
    Ok(args - 1)
}

/// The one call site calling the user panel render at `render`.
fn single_call_site(sites: &[usize], render: usize) -> Result<usize, String> {
    match sites {
        [only] => Ok(*only),
        [] => Err(format!("nothing calls the user panel render at {render:#x}")),
        many => Err(format!(
            "the user panel render at {render:#x} has {} call sites, not 1",
            many.len()
        )),
    }
}

/// Sunbird's fallback argument counts for the user panel render when the
/// stack reads do not show how many arguments it takes: 5 for the `user-panels`
/// stack render, 7 for the `user-panels-host` render.
const fn default_panel_args(anchor: Anchor) -> usize {
    match anchor {
        Anchor::Stack => 5,
        Anchor::Host => 7,
    }
}

/// Finds the user panel render without Sunbird's `wrap_call` check: the one
/// function naming the `user-panels-host` div, else the one naming
/// `user-panels`, which must have one caller. Its argument count comes from the
/// stack reads of its arguments, else [`default_panel_args`]. Returns the
/// render's single call site and the argument index of its `&mut App`.
fn find_user_panel_render(index: &Index<'_>) -> Result<(usize, usize), String> {
    let (render, anchor) = match index.literal(Anchor::Host.id()).one("user panel host") {
        Ok(render) => (render, Anchor::Host),
        Err(_) => (
            index.literal(Anchor::Stack.id()).one("user panel render")?,
            Anchor::Stack,
        ),
    };
    let callers = render.callers();
    let count = callers.iter().count();
    if count != 1 {
        return Err(format!(
            "user panel render {render:?} has {count} callers, not 1"
        ));
    }
    // In a live process the stack walk can over-count (indirect calls through
    // CFG/IAT slots are no longer in-image calls), reporting more arguments than
    // a hook can forward; fall back to the anchor's verified count then.
    let args = stack_arity(index, &render)
        .filter(|&n| (1..=MOST_ARGS).contains(&n))
        .unwrap_or(default_panel_args(anchor));
    let app_arg = panel_app_arg(args)?;
    let sites = index.call_sites(render.start);
    let site = single_call_site(&sites, render.start)?;
    Ok((site, app_arg))
}

/// Finds the user panel render and the single call to it, first with Sunbird's
/// locator and, when that fails, by looking up the render directly.
fn user_panel_target(index: &Index<'_>) -> Result<Target, String> {
    match user_panels(index) {
        Ok(found) => {
            let app_arg = panel_app_arg(found.args)?;
            let sites = index.call_sites(found.render);
            let site = single_call_site(&sites, found.render)?;
            Ok(Target::UserPanel { site, app_arg })
        }
        Err(locator_error) => {
            let (site, app_arg) = find_user_panel_render(index).map_err(|direct_error| {
                format!(
                    "the user panel render was not found either: {locator_error}; looking it up by its div id failed too: {direct_error}"
                )
            })?;
            Ok(Target::UserPanel { site, app_arg })
        }
    }
}

/// Redirects the user panel render's call site to [`user_panel_detour`].
///
/// Sunbird hooks the render entry itself (its ShadowHook refuses a second hook
/// there) and the call that wraps the finished panel stack; hooking the call to
/// the render instead leaves Sunbird's hooks in place and hands the detour every
/// argument the render is called with, including `&mut App`.
fn hook_user_panel_call(site: usize) -> Result<(), String> {
    let host = *HOST
        .get()
        .ok_or_else(|| "Discord's image was not kept for the hook".to_owned())?;
    // SAFETY: `site` is a call instruction inside Discord's mapped code.
    let first = unsafe { std::slice::from_raw_parts(site as *const u8, 2) };
    let len = hookable_call_len(first)
        .ok_or_else(|| format!("the call at {site:#x} is not a call rel32 or through a slot"))?;
    // SAFETY: as above, and `len` covers the whole call instruction.
    let before = unsafe { std::slice::from_raw_parts(site as *const u8, len) };
    let mut bytes = [0u8; 6];
    bytes[..len].copy_from_slice(before);
    *SAVED_CALL.lock().unwrap_or_else(PoisonError::into_inner) = Some((site, len, bytes));
    // SAFETY: `site` is the call to the user panel render, which takes
    // `app_arg + 1 <= MOST_ARGS` arguments; `user_panel_detour` forwards all eight
    // and has the x86-64 sret signature, and the prefix is empty.
    let original = unsafe { host.hook_call(site, &[], user_panel_detour as *const () as usize) }
        .map_err(|error| {
            let _ = SAVED_CALL.lock().map(|mut saved| saved.take());
            format!("could not hook the user panel render's call site: {error}")
        })?;
    PANEL_ORIG.store(original, Ordering::Release);
    Ok(())
}

/// Puts the call instruction back the way it was before [`hook_user_panel_call`].
fn restore_user_panel_call() {
    let saved = SAVED_CALL
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();
    if let (Some((site, len, bytes)), Some(host)) = (saved, HOST.get()) {
        // SAFETY: these are the call's own bytes, read just before `hook_call`
        // rewrote them; writing them back unredirects the call.
        let _ = unsafe { host.write_code(site, &bytes[..len]) };
    }
}

/// Asks Sunbird for its index of Discord, finds the panel view's render entry
/// (or the user panel render's call site) and GPUI's builders in it, and decodes
/// the offsets they need.
fn locate(api: &Api) -> Result<(Target, Hooked), String> {
    // SAFETY: Sunbird's index takes its context and returns a process-lifetime pointer or null.
    let parts_ptr = unsafe { (api.index)(api.context) };
    if parts_ptr.is_null() {
        return Err("Sunbird could not index Discord on this build".to_owned());
    }
    // SAFETY: valid for the life of the process once returned non-null.
    let parts: &'static Parts = unsafe { &*parts_ptr.cast::<Parts>() };

    // SAFETY: lists the modules loaded in this process and borrows their mapped code.
    let images = unsafe { Image::loaded() };
    let host = images
        .into_iter()
        .find(|image| image_base(image) == parts.base && parts.base != 0)
        .ok_or_else(|| "Discord's own module is not among the loaded images".to_owned())?;
    // The index borrows the image for as long as the hook lives, so it must not
    // live on this thread's stack.
    let host: &'static Image<'static> = Box::leak(Box::new(host));
    let _ = HOST.set(host);

    // SAFETY: `parts` came from Sunbird's index of this same image in this process.
    let index = unsafe { Index::from_parts(host, Isa::HOST, parts) }
        .map_err(|error| format!("could not read Sunbird's index: {error}"))?;

    let target = match panel_view(&index) {
        Ok(render) => Target::View(render),
        Err(view_error) => user_panel_target(&index)
            .map_err(|panel_error| format!("{view_error}; {panel_error}"))?,
    };

    let found = gpui(&index).map_err(|error| format!("GPUI builders not found: {error}"))?;
    if found.div_push_any.is_none() {
        return Err("this build has no Div::push_any to add the avatar row with".to_owned());
    }
    let layout = gpui_layouts(&index, &found)
        .map_err(|error| format!("GPUI layout not decoded: {error}"))?;
    let img = img_builders(&index, &layout.div)
        .map_err(|error| format!("GPUI image builders not found: {error}"))?;
    if img.size > IMG_CAP {
        return Err(format!(
            "Img is {:#x} bytes, more than the {IMG_CAP:#x} reserved for it",
            img.size
        ));
    }
    // SAFETY: the signatures are the ones `img_builders` decoded from Discord's own calls.
    let img_new = unsafe {
        if img.takes_cx {
            ImgNew::WithCx(std::mem::transmute::<usize, ImgNewCxFn>(img.new))
        } else {
            ImgNew::Plain(std::mem::transmute::<usize, ImgNewFn>(img.new))
        }
    };
    let hooked = Hooked {
        gpui: found,
        layout,
        img_new,
        // SAFETY: as above.
        img_into_any: unsafe { std::mem::transmute::<usize, ImgIntoAnyFn>(img.into_any) },
        img_style_box: img.style_box,
    };
    Ok((target, hooked))
}

/// The lowest mapped address of an image, which is what `Parts::base` records.
fn image_base(image: &Image<'_>) -> usize {
    image.segments.iter().map(|segment| segment.addr).min().unwrap_or(0)
}

/// The render entry of the account-row panel view: the entry with one of the
/// view's full type names (newest first), else the only entry whose name ends
/// with the older builds' path.
fn panel_view(index: &Index<'_>) -> Result<usize, String> {
    let found = views(index).map_err(|error| format!("view entries not found: {error}"))?;
    let names: Vec<&str> = found.entries.iter().map(|entry| entry.name.as_str()).collect();
    let name = pick_panel_view(&names)?;
    let entry = found.entries.iter().find(|entry| entry.name == name);
    entry.map(|entry| entry.render).ok_or_else(|| format!("no view named {name} on this build"))
}

/// Picks the panel view's name from the view table's names: the first full
/// name in [`PANEL_VIEW_NAMES`] that is present, else the single name ending
/// with [`PANEL_VIEW_SUFFIX`].
fn pick_panel_view<'a>(names: &[&'a str]) -> Result<&'a str, String> {
    if let Some(found) = PANEL_VIEW_NAMES.iter().find_map(|wanted| names.iter().copied().find(|name| name == wanted)) {
        return Ok(found);
    }
    let matched: Vec<&'a str> = names.iter().copied().filter(|name| name.ends_with(PANEL_VIEW_SUFFIX)).collect();
    match matched.as_slice() {
        [] => Err(format!(
            "no view named {} (or {}) on this build",
            PANEL_VIEW_NAMES[0],
            PANEL_VIEW_NAMES[1..].join(" / ")
        )),
        [only] => Ok(only),
        several => Err(format!(
            "several views end with {PANEL_VIEW_SUFFIX} and none has the full name: {}",
            several.join(", ")
        )),
    }
}

// ---------------------------------------------------------------------------
// The render detour: draw real avatars under the panel
// ---------------------------------------------------------------------------

unsafe extern "C" fn render_detour(
    out: *mut RawAny,
    closure: usize,
    window: usize,
    cx: usize,
) -> *mut RawAny {
    let orig = ORIG.load(Ordering::Acquire);
    if orig == 0 {
        return out;
    }
    // SAFETY: Sunbird stored the original entry here before calling this detour;
    // it takes the render closure's arguments unchanged.
    let original: RenderFn = unsafe { std::mem::transmute(orig) };
    let ret = unsafe { original(out, closure, window, cx) };
    // A bug in here must never unwind into GPUI's render code.
    let _ = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: `out` holds the element the render entry just wrote, and `cx`
        // is the live `&mut App` it was handed.
        unsafe { decorate(out, cx) };
    }));
    ret
}

/// The user panel render's detour, installed at its single call site: forwards
/// all eight arguments to the render (Sunbird's own detour on the entry runs
/// first when it is installed), then appends the avatar row to the element the
/// render returned.
unsafe extern "C" fn user_panel_detour(
    a0: usize,
    a1: usize,
    a2: usize,
    a3: usize,
    a4: usize,
    a5: usize,
    a6: usize,
    a7: usize,
) -> usize {
    let mut orig = PANEL_ORIG.load(Ordering::Acquire);
    if orig == 0 {
        // The hook is in place just before the install thread stores `orig`;
        // wait for it instead of returning without an element.
        for _ in 0..1_000_000 {
            std::hint::spin_loop();
            orig = PANEL_ORIG.load(Ordering::Acquire);
            if orig != 0 {
                break;
            }
        }
        if orig == 0 {
            return a0;
        }
    }
    // SAFETY: `orig` is the entry the call reached before `Image::hook_call`
    // redirected it, with `UserPanelRenderFn`'s sret signature.
    let original: UserPanelRenderFn = unsafe { std::mem::transmute(orig) };
    let out = unsafe { original(a0, a1, a2, a3, a4, a5, a6, a7) };
    let all = [a0, a1, a2, a3, a4, a5, a6, a7];
    let app = PANEL_APP_ARG.load(Ordering::Acquire);
    let cx = if app < all.len() { all[app] } else { 0 };
    let slot = if out != 0 { out } else { a0 };
    let _ = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: `slot` is the render's return slot, where the original wrote
        // an `AnyElement`, and `cx` is the `&mut App` the render was handed.
        unsafe { decorate(slot as *mut RawAny, cx) };
    }));
    out
}

/// Adds the avatar row to the element the panel view rendered.
///
/// # Safety
///
/// `out` holds a live `AnyElement` written by the view's render entry, and
/// `cx` is the `&mut App` that render was given (or 0 when unknown).
unsafe fn decorate(out: *mut RawAny, cx: usize) {
    let Some(hooked) = HOOKED.get() else {
        return;
    };
    if out.is_null() {
        return;
    }
    let viewers = state().viewers.clone();
    if viewers.is_empty() {
        return;
    }
    // SAFETY: forwarded from the caller; builds elements on GPUI's UI thread.
    let Some(mut row) = (unsafe { build_row(hooked, &viewers, cx) }) else {
        return;
    };

    // The view's root is almost always a `Div`: append the row as its last child,
    // so it sits inside the panel, under what the panel drew.
    // SAFETY: forwarded from the caller.
    if let Some(root) = unsafe { root_div(hooked, out) }
        && let Some(push_addr) = hooked.gpui.div_push_any
    {
        let mut element = RawAny::zeroed();
        // SAFETY: moves `row` into a 32-byte `AnyElement`.
        unsafe { into_any_fn(hooked)(&mut element, &mut row) };
        // SAFETY: `push_addr` is `Div::push_any`'s address, with the signature
        // `phoenix_sigs::locate::gpui` decoded for it.
        let push: DivPushAnyFn = unsafe { std::mem::transmute(push_addr) };
        // SAFETY: `children` is the live root `Div`'s `SmallVec<[AnyElement; 2]>`, at
        // the decoded offset; `push` moves `element` into it.
        let children = unsafe { root.add(hooked.layout.div.children) };
        unsafe { push(children.cast(), &mut element) };
        return;
    }

    // Anything else (a root that is not a plain `Div`): wrap it and the row in a
    // column, `[view, row]`, and put the column where the view's element was.
    let Some(mut column) = v_stack(hooked, 0.0) else {
        return;
    };
    // SAFETY: the original wrote a whole `AnyElement` to `out`; it moves into the column.
    let mut view = unsafe { ptr::read(out) };
    if !push_any(hooked, &mut column, &mut view) {
        // SAFETY: the view was not moved; it goes back where it came from.
        unsafe { ptr::write(out, view) };
        return;
    }
    let mut row_element = RawAny::zeroed();
    // SAFETY: moves `row` into a 32-byte `AnyElement`.
    unsafe { into_any_fn(hooked)(&mut row_element, &mut row) };
    let _ = push_any(hooked, &mut column, &mut row_element);
    // SAFETY: writes the column's `AnyElement` over the view's own.
    unsafe { into_any_fn(hooked)(out, &mut column) };
}

/// One horizontal row of round avatar images, or `None` when not a single image
/// could be built.
///
/// # Safety
///
/// `cx` is the live `&mut App` when the build's `img` takes one, or may be 0.
unsafe fn build_row(hooked: &Hooked, viewers: &[Viewer], cx: usize) -> Option<RawDiv> {
    // `div.flex()` then `flex_row()`-style chaining: both move the `Div` by value.
    let mut row = chain(hooked, hooked.gpui.div_flex, raw_div(hooked));
    // SAFETY: `row` is a fresh `Div`; the write goes into its own style refinement.
    if let Some(style) = unsafe { style_of(hooked, &mut row) } {
        let gap = gpui_px(ROW_GAP_PX);
        style.length(style.at.gap[0], gap);
        style.length(style.at.gap[1], gap);
        style.set(style.at.align_items, ALIGN_CENTER);
    }
    let mut drawn = 0usize;
    for viewer in viewers.iter().take(MAX_AVATARS) {
        // SAFETY: forwarded from `decorate`.
        let Some(mut avatar) = (unsafe { avatar_any(hooked, &viewer.url, cx) }) else {
            continue;
        };
        if push_any(hooked, &mut row, &mut avatar) {
            drawn += 1;
        }
    }
    (drawn > 0).then_some(row)
}

/// One round `Img` of [`AVATAR_PX`] pixels showing `url`, as an `AnyElement`.
///
/// # Safety
///
/// `cx` is the live `&mut App` when the build's `img` takes one, or may be 0.
unsafe fn avatar_any(hooked: &Hooked, url: &str, cx: usize) -> Option<RawAny> {
    let mut img = RawImg::zeroed();
    // SAFETY: `img` is a buffer that fits an `Img` on this build (checked at
    // install), and `img` copies the string, which lives for the call.
    match hooked.img_new {
        ImgNew::Plain(new) => unsafe { new(&mut img, url.as_ptr(), url.len()) },
        ImgNew::WithCx(new) => {
            if cx == 0 {
                return None;
            }
            unsafe { new(&mut img, url.as_ptr(), url.len(), cx) }
        }
    };
    // SAFETY: the `Img`'s boxed style pointer, at the offset decoded from `Img`
    // style setters and bounded by the `Img`'s size at install.
    let style_ptr = unsafe {
        img.as_mut_ptr()
            .add(hooked.img_style_box)
            .cast::<*mut u8>()
            .read_unaligned()
    };
    if !style_ptr.is_null() {
        // SAFETY: `style_ptr` is the `Img`'s live boxed `StyleRefinement`.
        let style = unsafe { style_of_ptr(style_ptr, &hooked.layout.style) };
        let side = gpui_px(AVATAR_PX);
        style.length(style.at.size[0], side);
        style.length(style.at.size[1], side);
        let radius = gpui_px(AVATAR_PX / 2.0);
        for field in style.at.corner_radii {
            style.length(field, radius);
        }
        // Keep the avatars at 16px inside the row.
        style.float(style.at.flex_shrink, 0.0);
    }
    let mut any = RawAny::zeroed();
    // SAFETY: moves the `Img` into a 32-byte `AnyElement`.
    unsafe { (hooked.img_into_any)(&mut any, &mut img) };
    Some(any)
}

// ---------------------------------------------------------------------------
// Small GPUI helpers (own implementations over the located builders)
// ---------------------------------------------------------------------------

/// `Div::new()`, written into a zeroed buffer.
fn raw_div(hooked: &Hooked) -> RawDiv {
    let mut div = RawDiv::zeroed();
    // SAFETY: `div_new` constructs a `Div` (fits `DIV_CAP`) at `div` with the
    // build's own caller-location constant, which only labels the element's id.
    let new: DivNewFn = unsafe { std::mem::transmute(hooked.gpui.div_new) };
    unsafe { new(&mut div, hooked.gpui.caller_loc) };
    div
}

/// `f(div)` for a builder method that takes and returns a `Div` by value
/// (`flex`, `flex_col`).
fn chain(_hooked: &Hooked, method: usize, mut div: RawDiv) -> RawDiv {
    let mut out = RawDiv::zeroed();
    // SAFETY: `method` moves `div` into `out`; both buffers fit a `Div`.
    let method: DivMutFn = unsafe { std::mem::transmute(method) };
    unsafe { method(&mut out, &mut div) };
    out
}

/// `Div::style_mut()`'s `StyleRefinement`, or `None` before the box exists.
///
/// # Safety
///
/// `div` is a live `Div`.
unsafe fn style_of<'a>(hooked: &'a Hooked, div: &mut RawDiv) -> Option<StyleRef<'a>> {
    // SAFETY: forwarded from the caller; returns the `Div`'s boxed style refinement.
    let method: DivStyleMutFn = unsafe { std::mem::transmute(hooked.gpui.div_style_mut) };
    let ptr = unsafe { method(div) };
    // SAFETY: as above.
    (!ptr.is_null()).then(|| unsafe { style_of_ptr(ptr, &hooked.layout.style) })
}

/// A writer for a live `StyleRefinement` at `ptr`.
///
/// # Safety
///
/// `ptr` points at a `StyleRefinement` of `at.bytes` bytes that stays alive for
/// the returned value's lifetime.
unsafe fn style_of_ptr<'a>(ptr: *mut u8, at: &'a StyleOffsets) -> StyleRef<'a> {
    StyleRef { ptr, at }
}

/// `Div::into_any_element` for this build: `(out, &mut Div) -> out`.
fn into_any_fn(hooked: &Hooked) -> DivIntoAnyFn {
    // SAFETY: `div_into_any` is an address inside Discord's module, located by
    // `phoenix_sigs::locate::gpui::gpui` as `Div::into_any_element`.
    unsafe { std::mem::transmute::<usize, DivIntoAnyFn>(hooked.gpui.div_into_any) }
}

/// `div` as an `AnyElement`.
fn div_any(hooked: &Hooked, mut div: RawDiv) -> Option<RawAny> {
    let mut any = RawAny::zeroed();
    // SAFETY: `div_into_any` moves the `Div` into the 32-byte element buffer.
    unsafe { into_any_fn(hooked)(&mut any, &mut div) };
    Some(any)
}

/// Moves `child` into `parent`'s children. Returns false where the build has no
/// `Div::push_any` (checked at install, so not reached there).
fn push_any(hooked: &Hooked, parent: &mut RawDiv, child: &mut RawAny) -> bool {
    let Some(push) = hooked.gpui.div_push_any else {
        return false;
    };
    // SAFETY: `children` is `parent`'s `SmallVec<[AnyElement; 2]>`, at the decoded
    // offset inside the `Div`; `push` moves `child` into it.
    let push: DivPushAnyFn = unsafe { std::mem::transmute(push) };
    let children = unsafe { parent.as_mut_ptr().add(hooked.layout.div.children) };
    unsafe { push(children.cast(), child) };
    true
}

/// A fresh column `Div` with `gap_px` between its children.
fn v_stack(hooked: &Hooked, gap_px: f32) -> Option<RawDiv> {
    let mut div = chain(hooked, hooked.gpui.div_flex, raw_div(hooked));
    div = chain(hooked, hooked.gpui.div_flex_col, div);
    // SAFETY: `div` is a fresh `Div`.
    if let Some(style) = unsafe { style_of(hooked, &mut div) } {
        let gap = gpui_px(gap_px);
        style.length(style.at.gap[0], gap);
        style.length(style.at.gap[1], gap);
    }
    Some(div)
}

/// `Width::Definite(DefiniteLength::Fraction(f))`, as `w_full` encodes it.
/// (Not used by the row yet; kept so the test pins the encoding.)
#[cfg(test)]
fn fraction(f: f32) -> u64 {
    (u64::from(f.to_bits()) << 32) | 2
}

/// `Some(AbsoluteLength::Pixels(px))` in a `StyleRefinement`.
const fn gpui_px(px: f32) -> u64 {
    (px.to_bits() as u64) << 32
}

/// Writes `StyleRefinement` fields at the offsets `gpui_layouts` decoded.
struct StyleRef<'a> {
    ptr: *mut u8,
    at: &'a StyleOffsets,
}

impl StyleRef<'_> {
    fn put<T: Copy>(&self, field: usize, value: T) {
        if field + size_of::<T>() <= self.at.bytes {
            // SAFETY: `self.ptr` is a live `StyleRefinement` of `at.bytes` bytes,
            // and the write stays inside it.
            unsafe { self.ptr.add(field).cast::<T>().write_unaligned(value) };
        }
    }

    /// An `Option<Length>`-style 8-byte field.
    fn length(&self, field: usize, value: u64) {
        self.put(field, value);
    }

    /// A one-byte enum field.
    fn set(&self, field: usize, value: u8) {
        self.put(field, value);
    }

    /// `Some(f32)`: a `u32` tag, then the value.
    fn float(&self, field: usize, value: f32) {
        if field + 8 <= self.at.bytes {
            self.put(field, 1u32);
            self.put(field + 4, value);
        }
    }
}

/// An `AnyElement`'s words: arena, data, element vtable, zero.
const fn words(element: &RawAny) -> [usize; 4] {
    // SAFETY: an `AnyElement` is four pointer-sized words and `RawAny` is aligned
    // for them; reading the buffer as an array is a plain copy.
    unsafe { ptr::from_ref(element).cast::<[usize; 4]>().read_unaligned() }
}

/// Where a `Div` sits inside the arena allocation its `AnyElement` points at:
/// (element vtable, byte offset from `data` to the `Div`). Read off a `Div`
/// built here, by finding where its boxed `Interactivity` lands.
fn div_shape(hooked: &Hooked) -> Option<(usize, usize)> {
    static SHAPE: OnceLock<Option<(usize, usize)>> = OnceLock::new();
    *SHAPE.get_or_init(|| {
        let mut div = raw_div(hooked);
        // SAFETY: a `Div` keeps its boxed `Interactivity` pointer at the decoded
        // offset, where the arena allocation holds the moved `Div`.
        let boxed = unsafe {
            div.as_mut_ptr()
                .add(hooked.layout.div.interactivity)
                .cast::<usize>()
                .read_unaligned()
        };
        if boxed == 0 {
            return None;
        }
        let element = div_any(hooked, div)?;
        let [_, data, vtable, _] = words(&element);
        if data == 0 {
            return None;
        }
        // The arena allocation holds the `Div` at some multiple of 8 bytes from
        // `data`; the first word equal to the boxed pointer marks it.
        let word_size = size_of::<usize>();
        let span = (hooked.layout.div.size.max(1) * 4) / word_size;
        (0..span).find_map(|word| {
            // SAFETY: `data` is the arena allocation of the fresh element above,
            // which is at least a few `Div` sizes wide.
            let at = unsafe {
                ptr::with_exposed_provenance::<usize>(data)
                    .add(word)
                    .read_unaligned()
            };
            (at == boxed)
                .then(|| word * word_size)
                .and_then(|offset| offset.checked_sub(hooked.layout.div.interactivity))
                .map(|offset| (vtable, offset))
        })
    })
}

/// The `Div` behind the element at `out`, when the view's root is one.
///
/// # Safety
///
/// `out` holds a live `AnyElement`.
unsafe fn root_div(hooked: &Hooked, out: *const RawAny) -> Option<*mut u8> {
    let (vtable, offset) = div_shape(hooked)?;
    // SAFETY: the caller's guarantee.
    let [_, data, held, _] = words(unsafe { &*out });
    (held == vtable && data != 0)
        .then(|| ptr::with_exposed_provenance_mut::<u8>(data).wrapping_add(offset))
}

// ---------------------------------------------------------------------------
// JSON helpers (no serde derive for replies: the shapes are tiny)
// ---------------------------------------------------------------------------

/// Parses the plugin's viewer list: at most [`MAX_AVATARS`] entries, each with
/// a Discord CDN URL, ids unique.
fn parse_viewers(bytes: &[u8]) -> Result<Vec<Viewer>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let parsed: Vec<Viewer> =
        serde_json::from_slice(bytes).map_err(|error| format!("viewer list is not a JSON array of {{id, url}}: {error}"))?;
    let mut out: Vec<Viewer> = Vec::new();
    for viewer in parsed {
        if out.len() >= MAX_AVATARS {
            break;
        }
        if viewer.url.len() > MAX_URL || !viewer.url.starts_with(URL_PREFIX) {
            continue;
        }
        // Only printable ASCII: a URL with spaces or control characters would not load anyway.
        if !viewer.url.bytes().all(|byte| byte.is_ascii_graphic()) {
            continue;
        }
        if out.iter().any(|kept| kept.id == viewer.id) {
            continue;
        }
        out.push(viewer);
    }
    Ok(out)
}

/// `text` as a JSON string literal.
fn json_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if (ch as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn reply_json(reply: Option<Reply>, slot: *mut c_void, json: &str) {
    if let Some(reply) = reply {
        // SAFETY: `json` is valid UTF-8 for the call, which copies the bytes before returning.
        unsafe { reply(slot, json.as_ptr(), json.len()) };
    }
}

// ---------------------------------------------------------------------------
// Tests for the pure parts (run with `cargo test` on any platform)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_layout_matches_the_runtime() {
        assert_eq!(size_of::<Api>(), 112);
        assert_eq!(offset_of!(Api, version), 0);
        assert_eq!(offset_of!(Api, context), 8);
        assert_eq!(offset_of!(Api, log), 16);
        assert_eq!(offset_of!(Api, hook), 24);
        assert_eq!(offset_of!(Api, unhook), 32);
        assert_eq!(offset_of!(Api, query), 40);
        assert_eq!(offset_of!(Api, observe_draw), 48);
        assert_eq!(offset_of!(Api, redraw), 56);
        assert_eq!(offset_of!(Api, index), 64);
        assert_eq!(offset_of!(Api, cached), 72);
        assert_eq!(offset_of!(Api, cache), 80);
        assert_eq!(offset_of!(Api, keep_frames), 88);
        assert_eq!(offset_of!(Api, present_again), 96);
        assert_eq!(offset_of!(Api, backdrop), 104);
    }

    #[test]
    fn parses_a_viewer_list() {
        let list = parse_viewers(
            br#"[{"id":"1","url":"https://cdn.discordapp.com/avatars/1/a.png?size=80"},
                 {"id":"2","url":"https://cdn.discordapp.com/embed/avatars/0.png"}]"#,
        )
        .unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "1");
    }

    #[test]
    fn drops_foreign_urls_duplicates_and_extras() {
        let mut json = String::from("[");
        json.push_str(r#"{"id":"1","url":"https://example.com/a.png"},"#);
        json.push_str(r#"{"id":"2","url":"https://cdn.discordapp.com/embed/avatars/1.png"},"#);
        json.push_str(r#"{"id":"2","url":"https://cdn.discordapp.com/embed/avatars/2.png"},"#);
        for index in 3..15 {
            json.push_str(&format!(
                r#"{{"id":"{index}","url":"https://cdn.discordapp.com/embed/avatars/0.png"}},"#
            ));
        }
        json.push_str(r#"{"id":"99","url":"https://cdn.discordapp.com/embed/avatars/0.png"}]"#);
        let list = parse_viewers(json.as_bytes()).unwrap();
        assert_eq!(list.len(), MAX_AVATARS);
        assert_eq!(list[0].id, "2");
        assert_eq!(list[0].url, "https://cdn.discordapp.com/embed/avatars/1.png");
        assert!(list.iter().all(|viewer| viewer.id != "1"));
        assert!(list.iter().all(|viewer| viewer.id != "99"));
    }

    #[test]
    fn rejects_non_arrays() {
        assert!(parse_viewers(br#"{"id":"1"}"#).is_err());
        assert!(parse_viewers(b"not json").is_err());
        assert_eq!(parse_viewers(b"[]").unwrap().len(), 0);
        assert_eq!(parse_viewers(b"").unwrap().len(), 0);
    }

    #[test]
    fn escapes_json_strings() {
        assert_eq!(json_string("plain"), "\"plain\"");
        assert_eq!(json_string("a\"b\\c\nd"), "\"a\\\"b\\\\c\\nd\"");
        assert_eq!(json_string("\u{1}"), "\"\\u0001\"");
    }

    #[test]
    fn encodes_gpui_lengths() {
        assert_eq!(gpui_px(16.0), u64::from(16.0f32.to_bits()) << 32);
        assert_eq!(fraction(1.0), 0x3F80_0000_0000_0002);
    }

    #[test]
    fn picks_the_panel_view_by_each_builds_name() {
        // 2.0.101321/2.0.101652 name the view in its own crate.
        let new_build = [
            "leyline::hosted::Button",
            "discord_desktop_user_panel_view::view::UserPanelView",
        ];
        assert_eq!(
            pick_panel_view(&new_build).unwrap(),
            "discord_desktop_user_panel_view::view::UserPanelView"
        );
        // Older builds use the shared ui module's name, full or as a suffix.
        let old_build = [
            "leyline::hosted::Button",
            "discord_desktop::ui::user_panel_view::PanelView",
        ];
        assert_eq!(
            pick_panel_view(&old_build).unwrap(),
            "discord_desktop::ui::user_panel_view::PanelView"
        );
        let moved_build = ["some_crate::user_panel_view::PanelView"];
        assert_eq!(pick_panel_view(&moved_build).unwrap(), "some_crate::user_panel_view::PanelView");
        // A table without it (as on 2.0.101652, where Sunbird's view locator does
        // not name app views) reports that plainly instead of picking a stranger.
        let missing = ["leyline::hosted::Button", "discord_desktop_chat::chat::pane::ChatPaneView"];
        let err = pick_panel_view(&missing).unwrap_err();
        assert!(err.contains("discord_desktop_user_panel_view::view::UserPanelView"), "{err}");
        // Ambiguous short names are refused.
        let ambiguous = [
            "a::user_panel_view::PanelView",
            "b::user_panel_view::PanelView",
        ];
        assert!(pick_panel_view(&ambiguous).unwrap_err().contains("several views"));
    }

    #[test]
    fn picks_the_user_panel_app_argument_and_call_site() {
        assert_eq!(panel_app_arg(5).unwrap(), 4);
        assert_eq!(panel_app_arg(7).unwrap(), 6);
        assert_eq!(panel_app_arg(8).unwrap(), 7);
        assert!(panel_app_arg(0).is_err());
        assert!(panel_app_arg(9).unwrap_err().contains("9 arguments"));
        assert_eq!(single_call_site(&[0x1234], 0x1000).unwrap(), 0x1234);
        assert!(single_call_site(&[], 0x1000).unwrap_err().contains("nothing calls"));
        assert!(single_call_site(&[0x1234, 0x2345], 0x1000).unwrap_err().contains("2 call sites"));
        // Fallback argument counts match Sunbird's own defaults.
        assert_eq!(default_panel_args(Anchor::Stack), 5);
        assert_eq!(default_panel_args(Anchor::Host), 7);
        assert_eq!(panel_app_arg(default_panel_args(Anchor::Stack)).unwrap(), 4);
        assert_eq!(panel_app_arg(default_panel_args(Anchor::Host)).unwrap(), 6);
    }

    #[test]
    fn recognises_x86_call_sites() {
        assert_eq!(hookable_call_len(&[0xE8, 0x00]), Some(5));
        assert_eq!(hookable_call_len(&[0xFF, 0x15]), Some(6));
        assert_eq!(hookable_call_len(&[0x90, 0x90]), None);
        assert_eq!(hookable_call_len(&[0xE8]), None);
    }
}
