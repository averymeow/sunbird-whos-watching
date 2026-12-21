# whos-watching-native

Optional native library (Windows x86-64 DLL) for the WhosWatching Sunbird plugin. It draws the
spectators' real avatar pictures in a small row under Discord's account-row panel, where the
plugin's JS alone can only draw single-colour SVG badges.

> **Status: builds for Windows in CI, passes its unit tests, and loads in Sunbird on Windows;
> drawing avatars inside Discord is still unverified.** `cargo test --locked` passes (9 tests) and
> `cargo check --locked --target x86_64-pc-windows-msvc` is clean, both against Sunbird's v0.8.6
> tag (commit `9db86e4db7684ae6e87b6b57312d87974348c622`). The Windows DLL is built and linked by
> `.github/workflows/native.yml` on `windows-latest`. Published DLLs: `native-v1` (662,016 bytes,
> SHA-256 `d081ba220340dfcf12797cd7a7d267613396cd4263675865712be91a0d25ab63`), `native-v2`
> (663,552 bytes, SHA-256 `9c99c295f4e8f25dc12e8280c6d72a4d794721c38645d921d734874790994a93`,
> the first build that also looks up `discord_desktop_user_panel_view::view::UserPanelView`), and
> `native-v3` (loaded from a DLL whose SHA-256 starts `d5fec7d0…`, the first build with the
> user-panel call-site fallback). In live Sunbird v0.8.6 on Windows with Discord Phoenix
> 2.0.101652, `native-v2` reported
> `no view named discord_desktop_user_panel_view::view::UserPanelView (or discord_desktop::ui::user_panel_view::PanelView) on this build`,
> and `native-v3` reported the same missing view plus
> `the user panel render was not found either: user panel render 0x…: 0 wrap calls, not 1` —
> Sunbird's `user_panels` locator found the render but its `wrap_call` check did not pass.
> Drawing real avatars inside Discord is still unverified. **The source in this folder has since
> changed**: the pinned Sunbird revision is the v0.8.6 tag, and when `user_panels` fails the
> library looks the render up itself by its div id, without the `wrap_call` check. That is not
> in any published DLL yet; it is built by the next `native-v*` tag (`native-v4`). The library
> is tied to Sunbird's native API version 1 and to the Sunbird revision pinned in `Cargo.toml`.
> If locating or hooking fails on a Discord build, the library reports the error and the plugin
> keeps drawing its SVG badges.

## How it works

The plugin declares the `native` permission and loads this DLL with
`phoenix.native.load(url, sha256)` on Windows, then calls it with `phoenix.native.call`.

1. `sunbird_native_init(api)` stores Sunbird's `Api` (a field-for-field copy of
   `crates/runtime/src/native.rs`) and starts a worker thread, because Sunbird's code index
   can take seconds to build and `init` runs on Discord's UI thread.
2. The worker asks Sunbird for its index of Discord (`Api::index`), builds a `phoenix_sigs`
   `Index` from it, and looks up:
   - the render entry of the account-row panel view: `discord_desktop_user_panel_view::view::UserPanelView`
     on Discord Phoenix 2.0.101321/2.0.101652, or `discord_desktop::ui::user_panel_view::PanelView`
     on older builds (or the single view whose name ends with `::user_panel_view::PanelView`).
     Sunbird's view table on 2.0.101652 does not currently include the panel view (or other app
     views), so when the view lookup fails the library falls back to the user panel render,
     located in two steps. First it calls Sunbird's own locator,
     `locate::user_panel::user_panels`. On 2.0.101652 that locator found the render (at
     `0x7ff7503eebc7` in the live `native-v3` run) but then failed its `wrap_call` check with
     `0 wrap calls, not 1`. If it returns an error, the library looks the render up itself: the
     one function naming the `user-panels-host` div, else the one naming `user-panels`, which
     must have one caller. Its argument count comes from `locate::stack_arity`, else 7 for the
     host render or 5 for the stack render (the defaults Sunbird uses). The library then hooks
     the one call to that render instead of the render entry: Sunbird itself hooks the entry
     (and its ShadowHook refuses a second hook on one function), and the call site receives
     every argument the render is called with, including the `&mut App` that newer builds need
     to build an `Img`. (This route is in the source in the v0.8.6-pinned form, but not in any
     published DLL: `native-v2` has no fallback, and `native-v3` called `user_panels` directly
     and stopped when its `wrap_call` check failed.) If neither step yields a render and its
     single call site, the library reports the view error, Sunbird's locator error and its own
     lookup error, and the plugin keeps the JS badges; and
   - GPUI's `Div` and `Img` builders and struct offsets (`locate::gpui`, `locate::gpui_layout`,
     `locate::image::img_builders`).
3. On the view route it hooks the render entry through `Api::hook` (Sunbird's own ShadowHook,
   which removes the hook when the plugin unloads). Sunbird's `phoenix.ui.patchView` hooks the
   same entry. On the user-panel route it redirects the call with `Image::hook_call` (five or
   six call bytes rewritten through `write_code`) and puts the original call bytes back on
   unload.
4. After the original render runs, the detour appends a horizontal row of 16px `Img` elements
   with an 8px corner radius (circles) to the view's root `Div`, or wraps the view and the row
   in a column when the root is not a plain `Div`. The user-panel detour forwards all eight
   arguments (the render takes at most eight), takes the last one as `&mut App`, and decorates
   the element the render returned.
5. `ww_set_viewers` receives the viewer list from the plugin as a JSON array of
   `{"id": "...", "url": "https://cdn.discordapp.com/..."}` (at most 8 are drawn; only URLs on
   `https://cdn.discordapp.com/` are accepted), stores it, and asks Sunbird for a redraw.

## Exports

| Export | Signature | Purpose |
| --- | --- | --- |
| `sunbird_native_init` | `int (const SunbirdApi *api)` | Stores the API, starts locating and hooking. Returns 0 on success. |
| `sunbird_native_unload` | `void (void)` | Removes the hook (or restores the hooked call instruction) and forgets the API. |
| `ww_set_viewers` | `void (const u8 *arg, usize len, reply, slot)` | Sets the viewers to draw; replies with JSON `{"ok", "hooked", "pending", "error", "count"}`. |

`ww_set_viewers` reply:

- `hooked: true` — the panel view (or, on the fallback route, the user panel render) is hooked and the row is drawn.
- `hooked: false, pending: true` — locating is still running (the plugin polls again).
- `hooked: false, pending: false, error: "..."` — locating or hooking failed; the plugin stops
  calling and falls back to its SVG badges.

## Building

The easiest way is the **Build native library** workflow in the repository root
(`.github/workflows/native.yml`). It has two jobs:

- `windows-x64` (any run) tests and builds the crate on `windows-latest` and uploads
  `dist/whos-watching-native.dll` and its `.sha256` as a workflow artifact. When the run is
  triggered by a `native-v*` tag (for example by publishing a GitHub release with the tag
  `native-v1`), the DLL and its checksum are attached to that release too.
- `plugin` (tags only) rebuilds the plugin with that release's DLL URL and SHA-256 filled in
  and attaches `whos-watching.js` and `whos-watching-no-native.js` to the release, so the
  release's `whos-watching.js` matches its own release whatever the source currently points
  at. Nothing is committed back to the repository: its source and its `whos-watching.js`
  keep pointing at the `native-v2` release. (The `native-v2` release was tagged while the
  repository still had an older copy of this workflow, whose `plugin` job could not patch
  the source's `: string` constants, so only the DLL and its checksum were attached there;
  the repository's `whos-watching.js` carries the same `native-v2` URL and hash.)

Locally, on Windows with Rust installed:

```
cargo test --locked --manifest-path native/Cargo.toml
cargo build --locked --release --manifest-path native/Cargo.toml --target x86_64-pc-windows-msvc
```

The DLL lands in `native/target/x86_64-pc-windows-msvc/release/whos_watching_native.dll`.

Then host the DLL at an HTTPS URL and put the URL and SHA-256 into `NATIVE_LIBRARY_URL` and
`NATIVE_LIBRARY_SHA256` in `src/whos-watching.ts` (or directly in the built `whos-watching.js`,
where they stay as editable named constants) and rebuild the plugin (`npm run build`, or
`npm run build:native` for just the native variant; the build also writes
`whos-watching-no-native.js`, which has no `native` permission and no loader). The source
already points at the `native-v2` release (`9c99c295…4a93`), so a plain `npm run build`
produces a plugin that loads the DLL on Windows by itself.
Sunbird shows the user a warning with the hash before it loads a library for the first time.

### Why the stub crate

`phoenix-hook` references ShadowHook's C functions, which only exist inside Discord. The
`[patch]` section in `Cargo.toml` swaps `sunhook-sys` for `sunhook-sys-stub/`, a small `no_std`
crate that defines those symbols as "not supported". This library never calls them: hooks go
through Sunbird's `Api::hook`, which owns the real ShadowHook instance.

## Files

- `src/lib.rs` — everything: the `Api` copy, the `ww_set_viewers` export, locating, the render
  detour, the GPUI element helpers and unit tests for the pure parts.
- `sunhook-sys-stub/` — the ShadowHook symbol stub described above.
- `Cargo.toml` — dependencies (`phoenix-hook` and `phoenix-sigs` from GitHub at the pinned
  Sunbird revision) and release profile.
