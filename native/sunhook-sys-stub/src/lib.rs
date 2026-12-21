//! Link-time stand-in for `sunhook-sys`.
//!
//! `phoenix-hook` (pulled in for its image scanner, `Image::loaded`) names the
//! ShadowHook C functions, which normally come from the `sunhook-sys` build
//! script. Inside Discord those symbols are already provided by the host
//! process, so this library never calls them: hooks go through Sunbird's
//! `Api::hook`, which owns the real ShadowHook instance. Building standalone
//! still needs the symbols to exist, so they are defined here and fail loudly
//! (return "not supported") if anything ever calls them.
//!
//! The patch in `native/Cargo.toml` swaps the real crate for this one.

#![no_std]
#![allow(non_camel_case_types)]

use core::{
   ffi::{
      c_char,
      c_int,
      c_void,
   },
   ptr,
};

pub type shadowhook_mode_t = c_int;

pub const SHADOWHOOK_MODE_UNIQUE: shadowhook_mode_t = 1;

const NOT_SUPPORTED: c_int = 38;
static MESSAGE: &[u8] = b"sunhook is stubbed in whos-watching-native\0";

#[unsafe(no_mangle)]
pub extern "C" fn shadowhook_init(_mode: shadowhook_mode_t, _debuggable: bool) -> c_int {
   NOT_SUPPORTED
}

#[unsafe(no_mangle)]
pub extern "C" fn shadowhook_get_errno() -> c_int {
   NOT_SUPPORTED
}

#[unsafe(no_mangle)]
pub extern "C" fn shadowhook_to_errmsg(_errno: c_int) -> *const c_char {
   MESSAGE.as_ptr().cast::<c_char>()
}

#[unsafe(no_mangle)]
pub extern "C" fn shadowhook_hook_func_addr(
   _addr: *mut c_void,
   _stub: *mut c_void,
   _orig: *mut *mut c_void,
) -> *mut c_void {
   ptr::null_mut()
}

#[unsafe(no_mangle)]
pub extern "C" fn shadowhook_unhook(_stub: *mut c_void) -> c_int {
   NOT_SUPPORTED
}
