// Smoke tests for the two built Sunbird bundles: whos-watching.js (with the `native`
// permission and the optional DLL loader) and whos-watching-no-native.js.
//
// Each test runs a built file in a Node `vm` context with a small stand-in for the
// Sunbird `phoenix` global, so the bundle executes exactly as distributed. These
// tests check the plugin's own logic and the bundled output; they do not run in a
// live Discord client.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE = path.join(root, "whos-watching.js");
const NO_NATIVE = path.join(root, "whos-watching-no-native.js");

const plain = (value) => JSON.parse(JSON.stringify(value));

async function flush() {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Builds a fake `phoenix` and records everything the plugin asks it to do.
 * `patchViewNames` are the view names this fake Sunbird build can patch: by
 * default the older name every shipped build used to accept.
 */
function makePhoenix({ native, users = {}, patchViewNames = ["user_panel_view::PanelView"] } = {}) {
  const log = { info: [], warn: [], error: [], debug: [] };
  const calls = {
    logs: log,
    headerUpdates: [],
    panel: { state: "unset" },
    sheets: [],
    toasts: [],
    notifies: [],
    patchViews: [],
    patchUpdates: [],
    commands: [],
    getPaths: [],
    sleeps: [],
    nativeLoads: [],
    nativeCalls: [],
    nativeGetterReads: 0,
    handlers: new Map(),
  };

  const settingsDefs = {};
  const raw = {};
  // The plugin and the test both read/write settings through this proxy, so a
  // test toggle runs `onChange` just like a user flipping the switch in Sunbird.
  const settings = new Proxy(raw, {
    get(target, key) {
      return key in target ? target[key] : undefined;
    },
    set(target, key, value) {
      target[key] = value;
      const def = settingsDefs[key];
      if (def && typeof def.onChange === "function") def.onChange(value);
      return true;
    },
  });
  const values = settings;

  const headerButton = {
    label: "",
    update(patch) {
      calls.headerUpdates.push(plain(patch));
      this.label = patch.label;
    },
  };
  const panel = {
    update(state) {
      calls.panel.state = state === null ? null : plain(state);
    },
  };
  let patchHandle = null;

  const phoenix = {
    platform: "windows",
    log: {
      info: (m) => log.info.push(String(m)),
      warn: (m) => log.warn.push(String(m)),
      error: (m) => log.error.push(String(m)),
      debug: (m) => log.debug.push(String(m)),
    },
    here: () => ({ userId: "1" }),
    settings: {
      define(defs) {
        Object.assign(settingsDefs, defs);
        // Defaults go straight into the backing store: defining settings must not
        // fire `onChange` (the plugin's own `settings` const does not exist yet then).
        for (const [key, def] of Object.entries(defs)) raw[key] = def.default;
        return settings;
      },
    },
    gateway: {
      ready: "READY",
      streamCreate: "STREAM_CREATE",
      streamUpdate: "STREAM_UPDATE",
      streamDelete: "STREAM_DELETE",
    },
    on(event, handler) {
      if (!calls.handlers.has(event)) calls.handlers.set(event, []);
      calls.handlers.get(event).push(handler);
    },
    onAccountSwitch() {},
    ui: {
      addHeaderButton(options) {
        headerButton.label = options.label;
        calls.headerPress = () => options.onPress();
        return headerButton;
      },
      addUserPanel() {
        return panel;
      },
      showSheet(options) {
        calls.sheets.push(plain(options));
        return Promise.resolve(true);
      },
      toast(text) {
        calls.toasts.push(String(text));
      },
      notify(options) {
        calls.notifies.push({ ...plain(options), onPress: typeof options.onPress });
      },
      patchView(name) {
        calls.patchViews.push(name);
        if (!patchViewNames.includes(name)) throw new Error(`unknown view ${name}`);
        let current = null;
        patchHandle = {
          update(patch) {
            current = patch;
            calls.patchUpdates.push(plain(patch));
          },
          get current() {
            return current;
          },
        };
        return patchHandle;
      },
    },
    commands: {
      register(command) {
        calls.commands.push(command);
      },
    },
    discord: {
      get(urlPath) {
        calls.getPaths.push(urlPath);
        const memberMatch = /^\/guilds\/\d+\/members\/(\d+)$/.exec(urlPath);
        const userMatch = /^\/users\/(\d+)$/.exec(urlPath);
        const id = memberMatch?.[1] ?? userMatch?.[1];
        const user = id ? users[id] : undefined;
        if (!user) return Promise.resolve({ ok: false, json: () => null });
        const body = memberMatch ? { nick: user.nick ?? null, user: user.user } : user.user;
        return Promise.resolve({ ok: true, json: () => plain(body) });
      },
    },
    sleep(ms) {
      calls.sleeps.push(ms);
      return Promise.resolve();
    },
    ...(native !== undefined
      ? {
          native: {
            load(url, sha) {
              calls.nativeLoads.push({ url, sha });
              return native.load(url, sha);
            },
            call(lib, name, arg) {
              calls.nativeCalls.push({ lib, name, arg });
              return native.call(lib, name, arg);
            },
          },
        }
      : {}),
  };

  // Track any read of `phoenix.native` when the test did not supply one.
  if (native === undefined) {
    Object.defineProperty(phoenix, "native", {
      get() {
        calls.nativeGetterReads += 1;
        return undefined;
      },
    });
  }

  return { phoenix, calls, values };
}

async function load(file, options, transform) {
  const raw = await readFile(file, "utf8");
  const source = transform ? transform(raw) : raw;
  const { phoenix, calls, values } = makePhoenix(options);
  const errors = [];
  const context = vm.createContext({
    phoenix,
    console: {
      log: (...args) => errors.push(args.join(" ")),
      warn: (...args) => errors.push(args.join(" ")),
      error: (...args) => errors.push(args.join(" ")),
    },
  });
  vm.runInContext(source, context, { filename: path.basename(file) });
  return { source, phoenix, calls, values, errors };
}

const SIMULATED_URLS = [
  "https://cdn.discordapp.com/embed/avatars/0.png",
  "https://cdn.discordapp.com/embed/avatars/1.png",
  "https://cdn.discordapp.com/embed/avatars/2.png",
];

/** The 2.0.101652 name the plugin tries first, and the older one after it. */
const NEW_VIEW = "discord_desktop_user_panel_view::view::UserPanelView";
const OLD_VIEW = "user_panel_view::PanelView";
const OLD_BUILD_ATTEMPTS = [NEW_VIEW, OLD_VIEW];

// ---------------------------------------------------------------------------
// whos-watching-no-native.js
// ---------------------------------------------------------------------------

test("no-native: header has no native permission and the bundle has no loader", async () => {
  const source = await readFile(NO_NATIVE, "utf8");
  const header = source.split("\n").find((line) => line.startsWith("// @permissions"));
  assert.equal(header, "// @permissions gateway discord-read");
  assert.equal(source.includes("phoenix.native"), false);
  assert.equal(source.includes("ww_set_viewers"), false);
  assert.equal(source.includes("NATIVE_LIBRARY_URL"), false);
});

test("no-native: simulated spectators drive the panel, header button, badges and sheet", async () => {
  const { calls, values } = await load(NO_NATIVE);
  assert.equal(calls.nativeGetterReads, 0, "no-native bundle must not touch phoenix.native");
  assert.equal(calls.patchViews.length, 0, "nothing to draw before anyone is watching");
  assert.equal(calls.panel.state, null);

  // Developer toggle: three simulated spectators appear everywhere.
  values.simulateViewers = true;
  await flush();

  assert.deepEqual(calls.panel.state, { title: "Spectators \u00b7 3" });
  assert.equal(calls.headerUpdates.at(-1).label, "Spectators (3)");
  assert.deepEqual(calls.patchViews, OLD_BUILD_ATTEMPTS);
  const badge = calls.patchUpdates.at(-1);
  assert.equal(badge.after.text, "");
  assert.equal(badge.after.icons.length, 3);
  assert.ok(badge.after.icons.every((icon) => icon.svg.startsWith("<svg") && Number.isInteger(icon.color)));
  assert.equal(new Set(badge.after.icons.map((icon) => icon.color)).size, 3, "one colour per spectator");
  assert.equal(calls.sleeps.length, 0, "simulated spectators are never fetched or polled");
  assert.equal(calls.getPaths.length, 0);
  assert.equal(calls.notifies.length, 0);

  // Header button opens the sheet with the names.
  calls.headerPress();
  await flush();
  assert.equal(calls.sheets.length, 1);
  assert.equal(calls.sheets[0].title, "Spectators (3)");
  assert.equal(calls.sheets[0].text, "\u2022 Spectator 1\n\u2022 Spectator 2\n\u2022 Spectator 3");

  // /spectators does the same.
  const command = calls.commands.find((c) => c.name === "spectators");
  command.execute({}, { reply: (text) => calls.toasts.push(text) });
  await flush();
  assert.equal(calls.sheets.length, 2);
  assert.equal(calls.toasts.length, 0);

  // Turning the avatar row off clears the badges and lists names in the panel.
  values.avatarRow = false;
  await flush();
  assert.deepEqual(calls.patchUpdates.at(-1), {});
  assert.deepEqual(calls.panel.state, {
    title: "Spectators \u00b7 3",
    subtitle: "Spectator 1, Spectator 2, Spectator 3",
    image: SIMULATED_URLS[2],
  });

  // Turning simulation off hides everything again.
  values.simulateViewers = false;
  await flush();
  assert.equal(calls.panel.state, null);
  assert.equal(calls.headerUpdates.at(-1).label, "Spectators");
});

test("no-native: hooks the 2.0.101652 view name when the build names only that one", async () => {
  const { calls, values } = await load(NO_NATIVE, { patchViewNames: [NEW_VIEW] });
  values.simulateViewers = true;
  await flush();

  assert.deepEqual(calls.patchViews, [NEW_VIEW], "the newer name is tried first and accepted");
  assert.equal(calls.patchUpdates.at(-1).after.icons.length, 3);
  assert.equal(calls.logs.warn.length, 0);
  assert.deepEqual(calls.panel.state, { title: "Spectators \u00b7 3" });

  // On this build the plugin knows not to keep retrying, and turning the row
  // off clears it through the same handle.
  values.avatarRow = false;
  await flush();
  assert.deepEqual(calls.patchUpdates.at(-1), {});
  assert.equal(calls.patchViews.length, 1);
});

test("no-native: a real stream fetches names, notifies on a new viewer, and lists them", async () => {
  const users = {
    200: { user: { id: "200", username: "alice", global_name: "Alice", avatar: "abc123" } },
  };
  const { calls, values } = await load(NO_NATIVE, { users });
  values.avatarRow = false; // name-list mode

  const handlers = calls.handlers;
  // I (user 1) start sharing in a server channel; the stream starts with no viewers.
  for (const fn of handlers.get("STREAM_CREATE") ?? []) {
    fn({ stream_key: "guild:300:400:1", viewer_ids: [], paused: false });
  }
  await flush();
  assert.deepEqual(calls.panel.state, { title: "Spectators \u00b7 0", subtitle: "No spectators" });

  // Someone starts watching: a STREAM_UPDATE adds them.
  for (const fn of handlers.get("STREAM_UPDATE") ?? []) {
    fn({ stream_key: "guild:300:400:1", viewer_ids: ["200"], paused: false });
  }
  await flush();

  assert.deepEqual(calls.getPaths, ["/guilds/300/members/200"]);
  assert.deepEqual(calls.panel.state, {
    title: "Spectators \u00b7 1",
    subtitle: "Alice",
    image: "https://cdn.discordapp.com/avatars/200/abc123.png?size=80",
  });
  assert.equal(calls.headerUpdates.at(-1).label, "Spectators (1)");
  assert.equal(calls.notifies.length, 1);
  assert.equal(calls.notifies[0].title, "Alice");
  assert.equal(calls.notifies[0].body, "is now watching your screenshare");
  assert.equal(calls.notifies[0].image, "https://cdn.discordapp.com/avatars/200/abc123.png?size=80");
  assert.equal(calls.notifies[0].imageShape, "circle");

  // The stream ends: the panel and button reset.
  for (const fn of handlers.get("STREAM_DELETE") ?? []) fn({ stream_key: "guild:300:400:1" });
  await flush();
  assert.equal(calls.panel.state, null);
  assert.equal(calls.headerUpdates.at(-1).label, "Spectators");

  // /spectators while not sharing replies locally instead of opening a sheet.
  const command = calls.commands.find((c) => c.name === "spectators");
  command.execute({}, { reply: (text) => calls.toasts.push(text) });
  await flush();
  assert.deepEqual(calls.toasts, ["You are not sharing your screen, so nobody is watching."]);
});

// ---------------------------------------------------------------------------
// whos-watching.js (native variant)
// ---------------------------------------------------------------------------

const URL_LINE = /const NATIVE_LIBRARY_URL = "([^"]*)";/;
const SHA_LINE = /const NATIVE_LIBRARY_SHA256 = "([^"]*)";/;

/** The library URL and SHA-256 the built native bundle carries. */
function shippedConstants(source) {
  const url = URL_LINE.exec(source);
  const sha = SHA_LINE.exec(source);
  assert.ok(url && sha, "the built native bundle should carry NATIVE_LIBRARY_URL and NATIVE_LIBRARY_SHA256");
  return { url: url[1], sha: sha[1] };
}

/**
 * Runs the shipped native bundle. `constants: "empty"` blanks the two library
 * constants in memory, to check the no-library path without rebuilding.
 */
async function loadNativeBundle(native, { constants = "built" } = {}) {
  return load(NATIVE, { native }, (raw) => {
    if (constants !== "empty") return raw;
    const patched = raw.replace(URL_LINE, 'const NATIVE_LIBRARY_URL = "";').replace(SHA_LINE, 'const NATIVE_LIBRARY_SHA256 = "";');
    assert.notEqual(patched, raw, "the two constants should be present and blankable");
    return patched;
  });
}

test("native: header declares native, and the library constants are baked into the built file", async () => {
  const source = await readFile(NATIVE, "utf8");
  const header = source.split("\n").find((line) => line.startsWith("// @permissions"));
  assert.equal(header, "// @permissions gateway discord-read native");
  const { url, sha } = shippedConstants(source);
  // Either both are empty (the plugin never loads a DLL) or they name an HTTPS
  // library and its full SHA-256 (the plugin loads it on its own).
  if (url !== "" || sha !== "") {
    assert.match(url, /^https:\/\/\S+\.dll$/);
    assert.match(sha, /^[0-9a-f]{64}$/);
  }
  assert.ok(source.includes("ww_set_viewers"));
});

test("native: the repository bundle points at the native-v1 DLL", async () => {
  const { url, sha } = shippedConstants(await readFile(NATIVE, "utf8"));
  assert.equal(
    url,
    "https://github.com/averymeow/sunbird-whos-watching/releases/download/native-v1/whos-watching-native.dll",
  );
  assert.equal(sha, "d081ba220340dfcf12797cd7a7d267613396cd4263675865712be91a0d25ab63");
});

test("native: with empty constants the library is never loaded and badges are used", async () => {
  const { calls, values } = await loadNativeBundle(
    { load: () => Promise.reject(new Error("must not be called")), call: () => undefined },
    { constants: "empty" },
  );
  values.simulateViewers = true;
  await flush();
  assert.equal(calls.nativeLoads.length, 0);
  assert.equal(calls.nativeCalls.length, 0);
  assert.deepEqual(calls.patchViews, OLD_BUILD_ATTEMPTS);
  assert.equal(calls.patchUpdates.at(-1).after.icons.length, 3);
});

test("native: loads the DLL, sends real avatar URLs, waits while pending, then draws natively", async () => {
  // While the library is still locating the view it answers `pending`; it finishes
  // locating after the second call that carries viewers.
  let withViewers = 0;
  const native = {
    load: () => Promise.resolve(7),
    call(_lib, name, arg) {
      assert.equal(name, "ww_set_viewers");
      const list = JSON.parse(arg);
      if (list.length > 0) withViewers += 1;
      if (withViewers < 2) {
        return JSON.stringify({ ok: true, hooked: false, pending: true, error: null, count: 0 });
      }
      return JSON.stringify({ ok: true, hooked: true, pending: false, error: null, count: list.length });
    },
  };
  const { calls, values, errors, source } = await loadNativeBundle(native);
  assert.deepEqual(errors, []);

  // The plugin tries to load the library as soon as it wants an avatar row, from the
  // URL and SHA-256 baked into the bundle (no editing needed after install).
  const shipped = shippedConstants(source);
  assert.deepEqual(calls.nativeLoads, [shipped]);
  assert.match(calls.nativeLoads[0].url, /^https:\/\/github\.com\//);
  assert.match(calls.nativeLoads[0].sha, /^[0-9a-f]{64}$/);
  assert.equal(calls.patchViews.length, 0, "no JS badge hook while the native library is loading");

  values.simulateViewers = true;
  await flush();

  const withPayload = calls.nativeCalls.filter((c) => JSON.parse(c.arg).length > 0);
  assert.ok(withPayload.length >= 2, "pending reply should be polled until the hook is ready");
  assert.deepEqual(JSON.parse(withPayload[0].arg), [
    { id: "25165825", url: SIMULATED_URLS[0] },
    { id: "29360129", url: SIMULATED_URLS[1] },
    { id: "33554433", url: SIMULATED_URLS[2] },
  ]);
  assert.equal(withPayload[0].lib, 7);
  assert.ok(calls.sleeps.includes(1200), "poll interval");
  // While the library was still locating, the plugin drew SVG badges as a stopgap;
  // once the native hook is ready the JS badge patch is cleared and never updated again.
  const badgeUpdates = calls.patchUpdates.filter((patch) => patch.after);
  assert.equal(badgeUpdates.length, 1);
  assert.equal(badgeUpdates[0].after.icons.length, 3);
  assert.deepEqual(calls.patchUpdates.at(-1), {});
  assert.deepEqual(calls.panel.state, { title: "Spectators \u00b7 3" });
  assert.equal(calls.headerUpdates.at(-1).label, "Spectators (3)");
  assert.ok(calls.logs.info.some((line) => line.includes("hooked the panel view")));

  // Nothing changed: the same payload is not sent again.
  const countBefore = calls.nativeCalls.length;
  calls.headerPress();
  await flush();
  assert.equal(calls.nativeCalls.length, countBefore);
  assert.equal(calls.sheets.length, 1);

  // Turning simulation off tells the library to draw nothing.
  values.simulateViewers = false;
  await flush();
  assert.deepEqual(JSON.parse(calls.nativeCalls.at(-1).arg), []);
  assert.equal(calls.panel.state, null);
});

test("native: a library that cannot hook falls back to SVG badges with one warning", async () => {
  const native = {
    load: () => Promise.resolve(3),
    call: (_lib, _name, arg) =>
      JSON.parse(arg).length === 0
        ? JSON.stringify({ ok: true, hooked: false, pending: true, error: null, count: 0 })
        : JSON.stringify({ ok: false, hooked: false, pending: false, error: "view not found", count: 0 }),
  };
  const { calls, values } = await loadNativeBundle(native);
  values.simulateViewers = true;
  await flush();

  assert.equal(calls.nativeLoads.length, 1);
  assert.equal(calls.nativeCalls.filter((c) => c.arg !== "[]").length, 1, "stops calling after a failure");
  assert.equal(calls.logs.warn.filter((line) => line.includes("view not found")).length, 1);
  assert.deepEqual(calls.patchViews, OLD_BUILD_ATTEMPTS);
  assert.equal(calls.patchUpdates.at(-1).after.icons.length, 3);
  assert.deepEqual(calls.panel.state, { title: "Spectators \u00b7 3" });

  // Turning the row off and on again does not retry the failed library.
  values.avatarRow = false;
  values.avatarRow = true;
  await flush();
  assert.equal(calls.nativeCalls.filter((c) => c.arg !== "[]").length, 1);
});

test("native: a failed load (or no phoenix.native) falls back to SVG badges", async () => {
  const failing = await loadNativeBundle({ load: () => Promise.reject(new Error("user declined")), call: () => undefined });
  failing.values.simulateViewers = true;
  await flush();
  assert.equal(failing.calls.nativeCalls.length, 0);
  assert.equal(failing.calls.patchUpdates.at(-1).after.icons.length, 3);
  assert.ok(failing.calls.logs.warn.some((line) => line.includes("user declined")));

  const missing = await loadNativeBundle(undefined);
  missing.values.simulateViewers = true;
  await flush();
  assert.equal(missing.calls.nativeCalls.length, 0);
  assert.equal(missing.calls.patchUpdates.at(-1).after.icons.length, 3);
  assert.equal(missing.calls.logs.error.length, 0);
});
