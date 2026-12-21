# WhosWatching for Discord Phoenix (Sunbird plugin)

See who is watching your screenshare. This is a port of Equicord's
[WhosWatching](https://github.com/Equicord/Equicord/tree/main/src/equicordplugins/whosWatching)
plugin (by Fres and thororen) to a Sunbird custom plugin for Discord Phoenix.

The plugin is a single file, built in two variants from the same source:

| File | Permissions | What it is |
| --- | --- | --- |
| [`whos-watching.js`](whos-watching.js) | `gateway discord-read native` | The full plugin. On Windows x86-64 it downloads and loads the native library (from the repository's `native-v2` release, verified by SHA-256) by itself, which replaces the SVG avatar badges with the spectators' real avatar pictures; see [Installing the native library](#installing-the-native-library-windows-x64). Sunbird asks you to accept the library hash the first time. |
| [`whos-watching-no-native.js`](whos-watching-no-native.js) | `gateway discord-read` | The same plugin without the `native` permission. The native-library loader is removed from the bundle entirely, so it can never request, load or call a DLL. It always draws the SVG avatar badges. |

Both files have identical behaviour otherwise. Install whichever one you want; you do not need both.

## What it does

While you are sharing your screen, the plugin tracks the viewers of your stream and shows them in four places:

- **Spectators panel (desktop)** — a live row above your account row. The title reads `Spectators · N`. With the avatar row enabled (the default, see below) the spectators are drawn under the panel as small round avatars instead of names; otherwise the subtitle lists up to 6 names (then `+N more`, `Loading…` or `Names unavailable`) and the newest spectator's avatar is used as the picture. It is hidden when you are not streaming.
- **Round avatar row (desktop, x86-64)** — one small round avatar per spectator, drawn directly under the account-row panel. By default these are SVG avatar badges (a coloured disc per viewer, about the height of two lines of text) added through Sunbird's GPUI view hook (`phoenix.ui.patchView` on the user panel view). When the native library is loaded (on Windows, `whos-watching.js` loads it automatically from the repository's `native-v1` release), it hooks the same view one level lower and draws the spectators' real avatar pictures (16px circles from `cdn.discordapp.com`) instead; see limitations.
- **Watch notification** — when someone new starts watching, a notification appears for 6 seconds with their avatar, their name (or `Someone` if the name could not be looked up) and the text "is now watching your screenshare". Tapping it opens the spectators sheet.
- **Header button** — `Spectators` (or `Spectators (N)` while you have viewers). Pressing it opens the spectators sheet.
- **`/spectators` command** — shows the same list. If the sheet cannot be opened, the list falls back to a reply (a toast on desktop, a local message on mobile).

## Install

1. Open Discord with Sunbird installed and go to **Settings → Sunbird**.
2. Install the plugin from [`whos-watching.js`](whos-watching.js) (full version) or [`whos-watching-no-native.js`](whos-watching-no-native.js) (no `native` permission) — Custom plugins → install from file.
3. Turn it on. Turn it on **before** you start sharing your screen so it sees the stream from the start.

When it is loaded it declares the `gateway`, `discord-read` permissions, plus `native` in the full `whos-watching.js` (see [Permissions](#permissions)). `gateway` and `discord-read` are needed for the plugin to work: without them it will either not load or not be able to resolve names. `native` is only used for the native library described below: on Windows, `whos-watching.js` downloads the DLL from the repository's `native-v1` release, checks its SHA-256, and asks Sunbird to load it (Sunbird shows a one-time warning naming the plugin and the hash before a library runs). The `whos-watching-no-native.js` copy does not declare `native` at all and never downloads anything.

The plugin adds these settings:

| Setting | Default | What it does |
| --- | --- | --- |
| **Spectators panel** | on | Keeps the live panel above your account row on Desktop Phoenix while you share. Toggling it takes effect immediately. |
| **Notify when someone starts watching** | on | Shows the notification when a new spectator joins your screenshare. |
| **Round avatar row under the panel** | on | On Desktop Phoenix (x86-64), hooks the account-row panel view and draws the spectators as small round avatars under the panel instead of listing names (real avatar pictures when the optional native library is loaded, SVG badges otherwise). Falls back to the name list, with a log line, where the hook is unavailable. Turning it off also stops the native library from loading or drawing. |
| **Developer: simulate 3 spectators** | off | Preview mode: while you are not sharing, the panel, header button, sheet and `/spectators` act as if three people were watching. The pretend viewers are named `Spectator 1`, `Spectator 2` and `Spectator 3` and use Discord's default avatars 0, 1 and 2. No API requests are made for them, and your real stream takes over as soon as you start one. |

### Previewing without going live

Turn on **Developer: simulate 3 spectators** in the plugin's settings. The panel appears immediately as `Spectators · 3` with the three generic names and the default avatar, the header button reads `Spectators (3)`, and `/spectators` (or pressing the button) opens the sheet with the three names. Turn the setting off to return to the normal state (`You are not sharing your screen, so nobody is watching.`). Simulated viewers never trigger notifications.

### Installing the native library (Windows x64)

The native library is the only way to draw the viewers' **real avatar pictures**: Sunbird's JS view hook can only add text and single-colour SVG icons. It is a separate DLL built from [`native/`](native/) by the GitHub Actions workflow in [`.github/workflows/native.yml`](.github/workflows/native.yml).

[`whos-watching.js`](whos-watching.js) in this repository already points at the `native-v2` DLL and its SHA-256, so on Windows it downloads, verifies and loads the library by itself the first time it wants the avatar row; there is nothing to edit. Discord still shows the SVG badges until you accept Sunbird's warning for that library hash (step 3). The [`whos-watching-no-native.js`](whos-watching-no-native.js) copy has no `native` permission and never loads a DLL.

**1. Where the DLL comes from.** The current release, [`native-v2`](https://github.com/averymeow/sunbird-whos-watching/releases/tag/native-v2) (Native library v1.1, the first build that also looks up the 2.0.101652 view type `discord_desktop_user_panel_view::view::UserPanelView`), was built by the **Build native library** workflow ([`.github/workflows/native.yml`](.github/workflows/native.yml)) on `windows-latest` and carries these assets:

| Release asset | What it is |
| --- | --- |
| `whos-watching-native.dll` | The native library for Windows x64 (663,552 bytes). **URL:** `https://github.com/averymeow/sunbird-whos-watching/releases/download/native-v2/whos-watching-native.dll` · **SHA-256:** `9c99c295f4e8f25dc12e8280c6d72a4d794721c38645d921d734874790994a93` |
| `whos-watching-native.dll.sha256` | The same checksum, as written by the build. |

The earlier [`native-v1`](https://github.com/averymeow/sunbird-whos-watching/releases/tag/native-v1) release also has `whos-watching.js` and `whos-watching-no-native.js` attached (built with the `native-v1` DLL URL and SHA-256). `native-v2`'s tag run attached only the two DLL assets, so install the repository's [`whos-watching.js`](whos-watching.js) — it already carries the `native-v2` URL and hash.

The plugin's built-in DLL URL is `https://github.com/averymeow/sunbird-whos-watching/releases/download/native-v2/whos-watching-native.dll`. To publish a new build, go to **Releases → Draft a new release**, enter the next tag (for example `native-v3`), and publish; the same workflow runs on `native-v*` tags and attaches the DLL and its checksum, plus `whos-watching.js` and `whos-watching-no-native.js` rebuilt with that tag's URL and hash. You can also start it by hand from **Actions → Build native library → Run workflow**; that run only builds the DLL and uploads it (plus `whos-watching-native.dll.sha256`) as the `whos-watching-native-windows-x64` artifact with the hash in the summary.

**2. Point the plugin at a different DLL (optional).** To use another DLL or release, set these in [`src/whos-watching.ts`](src/whos-watching.ts#L73-L74) (shown with the `native-v2` values):

```ts
const NATIVE_LIBRARY_URL: string = "https://github.com/averymeow/sunbird-whos-watching/releases/download/native-v2/whos-watching-native.dll";
const NATIVE_LIBRARY_SHA256: string = "9c99c295f4e8f25dc12e8280c6d72a4d794721c38645d921d734874790994a93";
```

The URL must be `https`; anywhere that serves the DLL over HTTPS works (a GitHub release is the easy choice). Sunbird downloads it once, checks the hash, and keeps a copy. Then rebuild with `npm run build` and reinstall [`whos-watching.js`](whos-watching.js). If you would rather not rebuild, edit the two `NATIVE_LIBRARY_URL` and `NATIVE_LIBRARY_SHA256` constants in the installed `whos-watching.js` instead; they sit near the top of the plugin body, after the `// @` header lines, and are left as named constants in the built file for exactly this reason. Setting both to `""` turns the native row off so only the SVG badges are drawn. (The `whos-watching-no-native.js` copy has no such constants and never loads a DLL.)

**3. Accept the library in Discord.** The first time the plugin wants the avatar row on Windows, Sunbird shows a warning naming the plugin and the library hash. Accept it to let the DLL load; decline or ignore it and the plugin keeps drawing the SVG badges.

**What happens after that:** the library indexes Discord's code in the background for a few seconds, so the SVG badges stay until it reports the panel view is hooked. Then the panel shows `Spectators · N` and the row under it shows up to 8 real avatars (the first 8 viewers in the order Discord lists them). Accepted copies are remembered per hash, so a new DLL build means a new hash and a new prompt. Anything unexpected (not Windows, empty constants, no `phoenix.native`, the hash not accepted, or a Discord build where the view cannot be found) logs a warning and leaves the SVG badges in place. Turn off **Round avatar row under the panel** to stop drawing altogether.

## Commands

| Command | Description |
| --- | --- |
| `/spectators` | Shows who is watching your screenshare. |

The command takes no arguments. Its output looks like this:

- When you are not sharing: `You are not sharing your screen, so nobody is watching.`
- When you are sharing and nobody is watching: `Spectators: 0` followed by `No spectators`.
- Otherwise: `Spectators: N` followed by one `• name` line per viewer (up to 50 in the reply, 100 in the sheet), then `+k still loading` and/or `+k more (names unavailable)` when some names could not be resolved yet or at all.

The header button opens a sheet titled `Spectators (N)` with the same list (without the heading line). It waits up to 1.5 seconds for names to load before showing the sheet; `/spectators` uses the same wait.

## Permissions

The plugin header declares:

```
// @permissions gateway discord-read native
```

- **`gateway`** — lets the plugin listen to Discord gateway events. The plugin uses `READY` (to learn your user id and reset its state on a new session), `STREAM_CREATE`, `STREAM_UPDATE` and `STREAM_DELETE`. Stream events are the only source of stream and viewer information available to a Sunbird plugin; Equicord's internal `ApplicationStreamingStore` is not reachable from the plugin sandbox.
- **`discord-read`** — lets the plugin make `GET` requests through `phoenix.discord.get`. Stream events contain only user ids, so names and avatars are fetched from the Discord API:
  - Guild streams: `GET /guilds/{guildId}/members/{userId}` (server nickname, then global name, then username).
  - Calls and a fallback when the member lookup fails: `GET /users/{userId}` (global name, then username).
  - Avatars are loaded from `cdn.discordapp.com` (Discord's own CDN, which needs no extra permission); users without a custom avatar get the default Discord avatar derived from their id.
- **`native`** — gives the plugin `phoenix.native`, used only to load the avatar-row library on Windows x86-64 (see [Installing the native library](#installing-the-native-library-windows-x64)). Sunbird makes the user accept a warning per library hash before the DLL runs. [`whos-watching.js`](whos-watching.js) names the `native-v1` release's DLL and SHA-256, so on Windows it requests that one file from GitHub, verifies the hash and loads it once accepted; nowhere else is a DLL requested. Only [`whos-watching.js`](whos-watching.js) declares this permission; [`whos-watching-no-native.js`](whos-watching-no-native.js) is built from the same source without it (`// @permissions gateway discord-read`) and with the loader code removed.

No other permissions are requested. In particular the plugin does not send messages, does not use `http` in JS (no non-Discord hosts are fetched from the plugin itself; the native library, if you choose to load one, only draws images from `cdn.discordapp.com`) and does not store anything on disk from JS.

## How it maps to the Equicord plugin

| Equicord | This plugin |
| --- | --- |
| Reads `ApplicationStreamingStore` | Follows `STREAM_CREATE` / `STREAM_UPDATE` / `STREAM_DELETE` gateway events and parses the stream key (`call:<channel>:<owner>` or `guild:<guild>:<channel>:<owner>`). |
| Hover tooltip on the stream preview | Not portable (see limitations). Replaced by the desktop panel, the header button, `/spectators` and the notifications. |
| Viewer avatars and names from Discord's stores | Fetched from the Discord API by id: nicknames in servers, global name or username otherwise. Cached for 1 hour; a failed lookup is retried after 5 minutes rather than on every refresh. |
| Tooltip lists all viewers | Panel lists up to 6 names, the sheet and command up to 100/50; the rest are summarised as `+N more`. |

## Known limitations

- **No hover tooltip on the stream preview.** Sunbird plugins cannot attach a tooltip to that view, and the desktop view-patching API needs internal view names that are not available for this. The panel, header button, `/spectators` and notifications are the replacements.
- **Without the native library the avatar row draws badges, not real avatars.** Sunbird's JS GPUI hook (`patchView`) only accepts text or up to 8 single-colour SVG icons per row, and it strips image URLs from patched rows, so the viewers' actual avatar pictures cannot be drawn from the plugin file alone. Each badge is a round SVG with a head-and-shoulders cut-out, coloured from a hash of the viewer's id (an honest placeholder for the avatar). With more than 8 viewers, 8 badges are drawn and the panel title still shows the full count. The row is text-free and not tappable.
- **The native avatar row is Windows x86-64 only, and drawing real avatars inside Discord is still untested.** The `native/` crate's `cargo test --locked` passes (9 unit tests) and `cargo check --locked --target x86_64-pc-windows-msvc` is clean, both against Sunbird's v0.8.6 tag; the Windows DLL is built and linked by the GitHub Actions workflow on `windows-latest`. In live Sunbird v0.8.6 on Windows (Discord Phoenix 2.0.101652), the `native-v2` DLL was loaded, indexed the binary and reported `no view named discord_desktop_user_panel_view::view::UserPanelView (or discord_desktop::ui::user_panel_view::PanelView) on this build`; the `native-v3` DLL (loaded from a file whose SHA-256 starts `d5fec7d0…`) repeated that and added `the user panel render was not found either: user panel render 0x…: 0 wrap calls, not 1` — its fallback found the user panel render through Sunbird's `user_panels` locator, but that locator's `wrap_call` check did not pass. The source in [`native/`](native/) has changed since: it pins Sunbird's v0.8.6 tag (`9db86e4…`) and, when `user_panels` fails, looks up the user panel render directly by its div id (`user-panels-host`, else `user-panels`) and hooks the render's single call site. That lookup is not in any published DLL yet; it is built by the next `native-v*` tag (`native-v4`). Whether the row draws correctly inside Discord is still unverified. It goes through Sunbird's native API version 1 at the Sunbird revision pinned in [`native/Cargo.toml`](native/Cargo.toml); a different Sunbird or Discord build can change the `Api` layout or defeat the view and builder lookup, in which case the plugin logs a warning and the SVG badges remain. The real avatars are drawn for at most 8 viewers and are not clickable.
- **The avatar row needs Desktop Phoenix on x86-64** and a build whose Sunbird view table names the user panel view: `discord_desktop_user_panel_view::view::UserPanelView` on Discord Phoenix 2.0.101321/2.0.101652 (the type name found in the 2.0.101652 `Discord.exe`), or `discord_desktop::ui::user_panel_view::PanelView` on older builds. Sunbird v0.8.6's view locator does not currently name the panel view — or other app views such as `ChatPaneView` — on 2.0.101652: its table has 212 entries, all from `leyline`, `mana_gpui` and small component crates. On that build `phoenix.ui.patchView` answers `no view named ...` for every candidate name, so the JS badge row reports that the panel view cannot be found and the panel lists names instead (the `patchView` half of [Sunbird issue #694](https://github.com/sunbird-tools/sunbird/issues/694)); the native library repeats the missing-view error and falls back to locating the user panel render and hooking its single call site instead. The published `native-v3` DLL tried Sunbird's `user_panels` locator for that and stopped at its `wrap_call` check (`0 wrap calls, not 1`); the source now in [`native/`](native/) also looks the render up directly, without that check, for the next tag `native-v4`. The plugin tries the new view name first, so it works once Sunbird locates the view. Elsewhere (mobile, other architectures, a build whose view and user panel render cannot be found, or no `patchView`) the plugin logs one warning and the panel falls back to listing names. Turning the setting off removes the hook.
- **The row sits under the whole user-panel area**, not inside this plugin's panel, because the hook wraps Discord's view. It is cleared whenever you are not streaming, have the panel setting off, or have the avatar row setting off.
- **The live panel is desktop only.** Phoenix's mobile runtime accepts the same call but does not display account-row panels, so on mobile you get the header button, `/spectators` and notifications. Mobile notifications also ignore the avatar image.
- **It can only report what the gateway reports.** If a Discord build does not expose `STREAM_UPDATE`, the plugin logs a warning and can only show the viewers as they were when the stream started. If it exposes no `STREAM_*` events at all, the plugin logs a warning and cannot see spectators.
- **No notifications for people already watching.** The viewer list on the first event seen for a stream (its `STREAM_CREATE`, or an update for a stream the plugin had not seen before, e.g. when the plugin was enabled mid-stream) is taken as a baseline. Only viewers added afterwards trigger a notification. For the same reason, enable the plugin before you start sharing.
- **Names depend on the Discord API.** If a lookup fails (rate limit, missing access, removed member), the viewer is still counted and the list shows `+N more (names unavailable)`; notifications say `Someone`. Failed lookups are retried after 5 minutes, or sooner if the viewer leaves and rejoins.
- **State resets on reconnect with a new `READY`.** A resumed session keeps its state; a fresh session clears the tracked streams because Phoenix's stream state starts empty.
- **Verification status.** The plugin source type-checks against Sunbird's `phoenix.d.ts` typings and bundles as two self-contained files. The built bundles are exercised by `npm test` ([`test/smoke.test.mjs`](test/smoke.test.mjs)), which runs each built file in a Node `vm` with a mock `phoenix` global: the no-native copy loads without touching `phoenix.native`, the simulation toggle drives the panel, header button, SVG badges and sheet, a gateway stream fetches names and notifies, and the native copy — as shipped, with the `native-v2` DLL URL and SHA-256 baked in — loads that library, sends the viewer list, polls while the library is `pending`, clears the SVG badges once it hooks, and falls back to badges when the library cannot hook or fails to load (and, with the two constants blanked in memory, never loads anything). None of this is a live Discord client, so the GPUI hook's real output (row placement and badge rendering) is still untested in Discord. The view name itself was checked against Discord 2.0.101652: `Discord.exe` from the official `full.distro` contains `discord_desktop_user_panel_view::view::UserPanelView` and no longer contains `ui::user_panel_view::PanelView`; running Sunbird v0.8.6's own `sigscan check --only views` on that binary reports 212 named views, none of them the panel view (or `ChatPaneView`). For the `native/` crate, `cargo test --locked` passes (9 unit tests, including the choice between the old and new view names, the user-panel fallback's argument and call-site checks, and the fallback argument counts) and `cargo check --locked --target x86_64-pc-windows-msvc` passes with no warnings, both against the pinned Sunbird v0.8.6 tag (`9db86e4…`); the library exports `sunbird_native_init`, `sunbird_native_unload` and `ww_set_viewers`. The workflow's Windows job succeeded for the manual run, the `native-v1` tag run and the `native-v2` tag run; the DLLs are attached to the [`native-v1`](https://github.com/averymeow/sunbird-whos-watching/releases/tag/native-v1) (662,016 bytes, SHA-256 `d081ba220340dfcf12797cd7a7d267613396cd4263675865712be91a0d25ab63`) and [`native-v2`](https://github.com/averymeow/sunbird-whos-watching/releases/tag/native-v2) (663,552 bytes, SHA-256 `9c99c295f4e8f25dc12e8280c6d72a4d794721c38645d921d734874790994a93`) releases, and both hashes were re-checked against the downloaded files and match their `.sha256` assets. `native-v2` was built from the source with the added `UserPanelView` lookup (the string is present in the DLL); in a live client it reported that view missing. The `native-v3` DLL (loaded from a file whose SHA-256 starts `d5fec7d0…`), run in the same client, reported the view missing and `0 wrap calls, not 1` from Sunbird's user-panel locator. The direct render lookup now in the source has not yet been built into a published DLL or run in Discord.

## Building from source

Plugin source lives in [`src/whos-watching.ts`](src/whos-watching.ts); the types it is checked against are in [`ref/phoenix.d.ts`](ref/phoenix.d.ts).

```
npm install
npm run typecheck          # tsc --noEmit against ref/phoenix.d.ts
npm run build              # writes both whos-watching.js and whos-watching-no-native.js
npm run build:native       # only whos-watching.js (with `native`)
npm run build:no-native    # only whos-watching-no-native.js (without `native`)
npm test                   # smoke tests of both built bundles in a mocked Sunbird runtime
```

Both bundles are IIFE, es2023, with the header lifted from the `// @` lines of [`src/whos-watching.ts`](src/whos-watching.ts). The build script refuses to write a bundle that has imports or exports, and places the `// @description`, `// @version`, `// @author` and `// @permissions` lines that Sunbird reads at the very top of the output. The variant is chosen at build time by a `__WW_NATIVE__` switch: the no-native copy drops `native` from `@permissions` and the bundler removes the native-library loader from it (no `phoenix.native`, `ww_set_viewers` or `NATIVE_LIBRARY_*` references remain), while the native copy keeps the two library constants as editable named constants.

### Native library

The optional avatar-row DLL is the Rust crate in [`native/`](native/) (see [`native/README.md`](native/README.md)). The easiest way to build it is the **Build native library** GitHub Actions workflow ([`.github/workflows/native.yml`](.github/workflows/native.yml)), which tests and builds it on `windows-latest`: run it by hand for the DLL artifact, or publish a release with a `native-v*` tag (such as `native-v1`) to get the DLL, its checksum and a pre-configured `whos-watching.js` attached to that release (see [Installing the native library](#installing-the-native-library-windows-x64)). To build it yourself on a Windows machine with Rust installed:

```
cargo test --manifest-path native/Cargo.toml     # pure helper tests, any platform
cargo build --release --manifest-path native/Cargo.toml --target x86_64-pc-windows-msvc
```

The DLL is written to `native/target/x86_64-pc-windows-msvc/release/whos_watching_native.dll`; copy it somewhere served over HTTPS (for example a GitHub release) and put its URL and SHA-256 into `NATIVE_LIBRARY_URL` and `NATIVE_LIBRARY_SHA256` in [`src/whos-watching.ts`](src/whos-watching.ts#L68-L70) before running `npm run build`.
