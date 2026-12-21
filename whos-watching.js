// @description See who is watching your screenshare: a live Spectators panel on desktop, a notification when someone starts watching, a header button and /spectators
// @version 1.0.0
// @author Freecode (port of Equicord's WhosWatching by Fres and thororen)
// @permissions gateway discord-read native
"use strict";
(() => {
  // src/whos-watching.ts
  (() => {
    "use strict";
    const AVATAR_SIZE = 80;
    const PROFILE_TTL_MS = 60 * 60 * 1e3;
    const FAILURE_TTL_MS = 5 * 60 * 1e3;
    const PANEL_MAX_NAMES = 6;
    const NOTIFY_MS = 6e3;
    const SNOWFLAKE = /^\d{1,25}$/;
    const MAX_AVATAR_ICONS = 8;
    const PANEL_VIEW_NAMES = [
      "discord_desktop_user_panel_view::view::UserPanelView",
      "user_panel_view::PanelView",
      "discord_desktop::ui::user_panel_view::PanelView"
    ];
    const AVATAR_BADGE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill-rule="evenodd" d="M8 0a8 8 0 1 0 0 16A8 8 0 0 0 8 0ZM8 3.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2ZM3.4 13.6a4.6 4.6 0 0 1 9.2 0Z"/></svg>';
    const NATIVE_LIBRARY_URL = "https://github.com/averymeow/sunbird-whos-watching/releases/download/native-v1/whos-watching-native.dll";
    const NATIVE_LIBRARY_SHA256 = "d081ba220340dfcf12797cd7a7d267613396cd4263675865712be91a0d25ab63";
    const NATIVE_VIEWER_LIMIT = 8;
    const NATIVE_POLL_MS = 1200;
    const NATIVE_MAX_POLLS = 40;
    const SIMULATED_VIEWERS = [
      { id: "25165825", name: "Spectator 1" },
      // (id >> 22) % 6 === 0
      { id: "29360129", name: "Spectator 2" },
      // (id >> 22) % 6 === 1
      { id: "33554433", name: "Spectator 3" }
      // (id >> 22) % 6 === 2
    ];
    const streams = /* @__PURE__ */ new Map();
    const profiles = /* @__PURE__ */ new Map();
    const lookups = /* @__PURE__ */ new Map();
    let meId = null;
    let avatarPatch = null;
    let avatarPatchFailed = false;
    let nativeLib = null;
    let nativeFailed = false;
    let nativeLoading = false;
    let nativeHooked = false;
    let nativePolls = 0;
    let nativeLastPayload = "";
    const settings = phoenix.settings.define({
      showPanel: {
        type: "switch",
        title: "Spectators panel",
        description: "On Desktop Phoenix, keep a live Spectators panel above your account row while you share your screen.",
        default: true,
        onChange() {
          refreshUi();
        }
      },
      notifyOnWatch: {
        type: "switch",
        title: "Notify when someone starts watching",
        description: "Show a notification when a new spectator joins a screenshare that is yours.",
        default: true
      },
      avatarRow: {
        type: "switch",
        title: "Round avatar row under the panel",
        description: "On Desktop Phoenix (x86-64), hook the account-row panel view and draw one small round avatar badge per spectator under the panel instead of listing names. The sheet and /spectators still list names.",
        default: true,
        onChange() {
          refreshUi();
        }
      },
      simulateViewers: {
        type: "switch",
        title: "Developer: simulate 3 spectators",
        description: "Preview the spectators panel, button and /spectators as if three people were watching, without sharing your screen. They have generic names and Discord's default avatars.",
        default: false,
        onChange() {
          refreshUi();
        }
      }
    });
    function parseStreamKey(key) {
      if (typeof key !== "string") return null;
      const parts = key.split(":");
      if (parts.length !== 3 && parts.length !== 4) return null;
      const ownerId = parts[parts.length - 1];
      if (!SNOWFLAKE.test(ownerId)) return null;
      if (parts.length === 4) {
        return {
          ownerId,
          guildId: SNOWFLAKE.test(parts[1]) ? parts[1] : null,
          channelId: SNOWFLAKE.test(parts[2]) ? parts[2] : null
        };
      }
      return { ownerId, guildId: null, channelId: SNOWFLAKE.test(parts[1]) ? parts[1] : null };
    }
    function viewerIdsOf(data) {
      const raw = data.viewer_ids;
      if (!Array.isArray(raw)) return null;
      const out = [];
      for (const id of raw) {
        if (typeof id === "string" && SNOWFLAKE.test(id) && out.indexOf(id) === -1) out.push(id);
      }
      return out;
    }
    function applyStream(payload, created) {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      const data = payload;
      const location = parseStreamKey(data.stream_key);
      if (!location) return null;
      const key = data.stream_key;
      const existing = streams.get(key);
      const isNew = !existing;
      const stream = existing ?? {
        key,
        ownerId: location.ownerId,
        guildId: location.guildId,
        channelId: location.channelId,
        viewerIds: [],
        paused: false
      };
      stream.ownerId = location.ownerId;
      if (location.guildId) stream.guildId = location.guildId;
      if (location.channelId) stream.channelId = location.channelId;
      if (typeof data.paused === "boolean") stream.paused = data.paused;
      const viewers = viewerIdsOf(data);
      const added = [];
      if (viewers) {
        if (!created && !isNew) {
          for (const id of viewers) {
            if (stream.viewerIds.indexOf(id) === -1) added.push(id);
          }
        }
        stream.viewerIds = viewers;
      }
      streams.set(key, stream);
      return { stream, added, isNew };
    }
    function currentUserId() {
      if (meId) return meId;
      try {
        const here = typeof phoenix.here === "function" ? phoenix.here() : void 0;
        if (here && typeof here.userId === "string" && here.userId) {
          meId = here.userId;
          return meId;
        }
      } catch (err) {
      }
      return null;
    }
    function isMine(stream) {
      const me = currentUserId();
      return me !== null && stream.ownerId === me;
    }
    function selfStream() {
      const me = currentUserId();
      if (me === null) return null;
      let found = null;
      for (const stream of streams.values()) {
        if (stream.ownerId === me) found = stream;
      }
      return found;
    }
    function simulatedStream() {
      return {
        key: "simulated:me",
        ownerId: currentUserId() ?? "0",
        guildId: null,
        channelId: null,
        viewerIds: SIMULATED_VIEWERS.map((viewer) => viewer.id),
        paused: false
      };
    }
    function displayStream() {
      const mine = selfStream();
      if (mine) return mine;
      return settings.simulateViewers ? simulatedStream() : null;
    }
    function onReady(payload) {
      const user = payload && typeof payload === "object" ? payload.user : void 0;
      if (user && typeof user.id === "string" && SNOWFLAKE.test(user.id)) meId = user.id;
      if (streams.size > 0) {
        streams.clear();
        refreshUi();
      }
    }
    function onStreamCreate(payload) {
      const applied = applyStream(payload, true);
      if (applied && isMine(applied.stream)) refreshUi();
    }
    function onStreamUpdate(payload) {
      const applied = applyStream(payload, false);
      if (!applied || !isMine(applied.stream)) return;
      const { stream, added } = applied;
      for (const id of added) {
        const wait = ensureProfile(id, stream.guildId);
        announce(stream, id, wait);
      }
      refreshUi();
    }
    function onStreamDelete(payload) {
      if (!payload || typeof payload !== "object") return;
      const key = payload.stream_key;
      if (typeof key !== "string") return;
      const stream = streams.get(key);
      if (!stream) return;
      streams.delete(key);
      if (isMine(stream)) refreshUi();
    }
    const gateway = phoenix.gateway;
    let streamEvents = 0;
    if (gateway.ready) phoenix.on(gateway.ready, onReady);
    if (gateway.streamCreate) {
      phoenix.on(gateway.streamCreate, onStreamCreate);
      streamEvents += 1;
    }
    if (gateway.streamUpdate) {
      phoenix.on(gateway.streamUpdate, onStreamUpdate);
      streamEvents += 1;
    }
    if (gateway.streamDelete) {
      phoenix.on(gateway.streamDelete, onStreamDelete);
      streamEvents += 1;
    }
    if (streamEvents === 0) {
      phoenix.log.warn("this Discord build exposes no STREAM_* gateway events; the plugin cannot see spectators");
    } else if (!phoenix.gateway.streamUpdate) {
      phoenix.log.warn("this Discord build exposes no STREAM_UPDATE event; spectators are only counted as they were when a stream started");
    }
    phoenix.onAccountSwitch((userId) => {
      if (typeof userId === "string" && userId) {
        meId = userId;
        refreshUi();
      }
    });
    function defaultAvatarUrl(id) {
      try {
        const index = Number((BigInt(id) >> 22n) % 6n);
        return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
      } catch (err) {
        return null;
      }
    }
    function simulatedProfile(id) {
      for (const viewer of SIMULATED_VIEWERS) {
        if (viewer.id === id) {
          return { name: viewer.name, avatar: defaultAvatarUrl(id), fetchedAt: 0, failed: false };
        }
      }
      return void 0;
    }
    function freshProfile(id) {
      const simulated = simulatedProfile(id);
      if (simulated) return simulated;
      const profile = profiles.get(id);
      if (!profile) return void 0;
      const ttl = profile.failed ? FAILURE_TTL_MS : PROFILE_TTL_MS;
      return Date.now() - profile.fetchedAt < ttl ? profile : void 0;
    }
    function storeProfile(id, name, avatar, failed) {
      profiles.set(id, { name, avatar, fetchedAt: Date.now(), failed });
    }
    function pickName(...candidates) {
      for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      }
      return "";
    }
    function avatarUrl(user, id) {
      if (typeof user.avatar === "string" && /^[a-zA-Z0-9_]+$/.test(user.avatar)) {
        const extension = user.avatar.indexOf("a_") === 0 ? "gif" : "png";
        return `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.${extension}?size=${AVATAR_SIZE}`;
      }
      return defaultAvatarUrl(id);
    }
    function getJson(path) {
      return phoenix.discord.get(path).then(
        (res) => {
          if (!res.ok) return null;
          try {
            return res.json();
          } catch (err) {
            return null;
          }
        },
        (err) => {
          phoenix.log.debug(`GET ${path} failed: ${String(err)}`);
          return null;
        }
      );
    }
    async function fetchProfile(id, guildId) {
      if (!SNOWFLAKE.test(id)) {
        storeProfile(id, "", null, true);
        return;
      }
      if (guildId && SNOWFLAKE.test(guildId)) {
        const member = await getJson(`/guilds/${guildId}/members/${id}`);
        if (member && member.user) {
          const name = pickName(member.nick, member.user.global_name, member.user.username);
          if (name) {
            storeProfile(id, name, avatarUrl(member.user, id), false);
            return;
          }
        }
      }
      const user = await getJson(`/users/${id}`);
      if (user) {
        const name = pickName(user.global_name, user.username);
        if (name) {
          storeProfile(id, name, avatarUrl(user, id), false);
          return;
        }
      }
      storeProfile(id, "", null, true);
    }
    function ensureProfile(id, guildId) {
      if (freshProfile(id)) return null;
      const running = lookups.get(id);
      if (running) return running;
      const task = fetchProfile(id, guildId).catch((err) => {
        phoenix.log.debug(`profile ${id}: ${String(err)}`);
        storeProfile(id, "", null, true);
      }).then(() => {
        lookups.delete(id);
        refreshUi();
      });
      lookups.set(id, task);
      return task;
    }
    function summarize(stream) {
      const names = [];
      let loading = 0;
      let unavailable = 0;
      for (const id of stream.viewerIds) {
        const profile = freshProfile(id);
        if (profile && !profile.failed) {
          names.push(profile.name);
        } else if (lookups.has(id)) {
          loading += 1;
        } else if (profile) {
          unavailable += 1;
        } else {
          ensureProfile(id, stream.guildId);
          loading += 1;
        }
      }
      return { names, loading, unavailable };
    }
    function newestAvatar(stream) {
      for (let i = stream.viewerIds.length - 1; i >= 0; i -= 1) {
        const profile = freshProfile(stream.viewerIds[i]);
        if (profile && !profile.failed && profile.avatar) return profile.avatar;
      }
      return null;
    }
    async function withProfiles(stream, timeoutMs, render) {
      if (stream && stream.viewerIds.length > 0) {
        const waits = [];
        for (const id of stream.viewerIds) {
          const wait = ensureProfile(id, stream.guildId);
          if (wait) waits.push(wait);
        }
        if (waits.length > 0) {
          await Promise.race([
            Promise.all(waits.map((wait) => wait.catch(() => void 0))),
            phoenix.sleep(timeoutMs)
          ]);
        }
      }
      return render();
    }
    const NOT_STREAMING = "You are not sharing your screen, so nobody is watching.";
    function bulletList(names, limit) {
      const lines = names.slice(0, limit).map((name) => `• ${name}`);
      if (names.length > limit) lines.push(`+${names.length - limit} more`);
      return lines;
    }
    function replyText(stream) {
      if (!stream) return NOT_STREAMING;
      const count = stream.viewerIds.length;
      if (count === 0) return "Spectators: 0\nNo spectators";
      const { names, loading, unavailable } = summarize(stream);
      const lines = [`Spectators: ${count}`];
      for (const line of bulletList(names, 50)) lines.push(line);
      if (loading > 0) lines.push(`+${loading} still loading`);
      if (unavailable > 0) lines.push(`+${unavailable} more (names unavailable)`);
      return lines.join("\n");
    }
    function sheetText(stream) {
      if (!stream) return NOT_STREAMING;
      const count = stream.viewerIds.length;
      if (count === 0) return "No spectators";
      const { names, loading, unavailable } = summarize(stream);
      const lines = [];
      for (const line of bulletList(names, 100)) lines.push(line);
      if (loading > 0) lines.push(`+${loading} still loading`);
      if (unavailable > 0) lines.push(`+${unavailable} more (names unavailable)`);
      return lines.join("\n");
    }
    function sheetTitle(stream) {
      if (!stream) return "Spectators";
      return `Spectators (${stream.viewerIds.length})`;
    }
    const headerButton = phoenix.ui.addHeaderButton({
      icon: "res://ic_mana_chat_eye",
      label: "Spectators",
      onPress() {
        openSpectatorsSheet();
      }
    });
    const panel = phoenix.ui.addUserPanel({ title: "Spectators", subtitle: "No spectators" });
    panel.update(null);
    function nativeRowActive() {
      return settings.avatarRow && nativeHooked && !nativeFailed && nativeLib !== null;
    }
    function avatarBadgesActive() {
      return settings.avatarRow && (nativeRowActive() || avatarPatch !== null);
    }
    function nativeWanted() {
      return settings.avatarRow && NATIVE_LIBRARY_URL !== "" && NATIVE_LIBRARY_SHA256 !== "";
    }
    function ensureNative() {
      if (false) return;
      if (nativeLib !== null || nativeFailed || nativeLoading) return;
      const native = phoenix.native;
      if (!native || typeof native.load !== "function" || phoenix.platform !== "windows") {
        nativeFailed = true;
        return;
      }
      nativeLoading = true;
      let pending;
      try {
        pending = native.load(NATIVE_LIBRARY_URL, NATIVE_LIBRARY_SHA256);
      } catch (err) {
        nativeLoading = false;
        nativeFailed = true;
        phoenix.log.warn(`avatar row: native library not loaded (${String(err)}); drawing SVG badges`);
        return;
      }
      void pending.then(
        (lib) => {
          nativeLoading = false;
          nativeLib = lib;
          nativeLastPayload = "";
          phoenix.log.info("avatar row: native library loaded");
          refreshUi();
        },
        (err) => {
          nativeLoading = false;
          nativeFailed = true;
          phoenix.log.warn(`avatar row: native library not loaded (${String(err)}); drawing SVG badges`);
          refreshUi();
        }
      );
    }
    function parseNativeStatus(raw) {
      if (typeof raw !== "string") return { ok: false, hooked: false, pending: false, error: "no reply" };
      try {
        const value = JSON.parse(raw);
        return {
          ok: value.ok === true,
          hooked: value.hooked === true,
          pending: value.pending === true,
          error: typeof value.error === "string" ? value.error : null
        };
      } catch (err) {
        return { ok: false, hooked: false, pending: false, error: `unreadable reply (${String(err)})` };
      }
    }
    function pushNativeViewers(stream) {
      if (false) return;
      if (nativeLib === null || nativeFailed) return;
      const native = phoenix.native;
      if (!native || typeof native.call !== "function") return;
      const show = stream !== null && stream.viewerIds.length > 0 && settings.showPanel && settings.avatarRow;
      const payload = [];
      if (show && stream) {
        for (const id of stream.viewerIds.slice(0, NATIVE_VIEWER_LIMIT)) {
          const profile = freshProfile(id);
          const url = profile && !profile.failed && profile.avatar ? profile.avatar : defaultAvatarUrl(id);
          if (url) payload.push({ id, url });
        }
      }
      const json = JSON.stringify(payload);
      if (nativeHooked && json === nativeLastPayload) return;
      let status;
      try {
        status = parseNativeStatus(native.call(nativeLib, "ww_set_viewers", json));
      } catch (err) {
        status = { ok: false, hooked: false, pending: false, error: String(err) };
      }
      if (!status.ok) {
        nativeFailed = true;
        nativeHooked = false;
        nativeLastPayload = "";
        phoenix.log.warn(`avatar row: native library could not hook this build (${status.error ?? "unknown error"}); drawing SVG badges`);
        return;
      }
      nativeLastPayload = json;
      if (status.hooked && !nativeHooked) {
        nativeHooked = true;
        phoenix.log.info("avatar row: native library hooked the panel view; drawing real avatars");
      }
      if (!status.hooked && status.pending && payload.length > 0 && nativePolls < NATIVE_MAX_POLLS) {
        nativePolls += 1;
        void phoenix.sleep(NATIVE_POLL_MS).then(() => {
          if (nativeLib === null || nativeFailed || nativeHooked) return;
          refreshUi();
        }, () => {
        });
      }
    }
    function badgeColor(id) {
      let hash = 2166136261;
      for (let i = 0; i < id.length; i += 1) {
        hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
      }
      const hue = (hash >>> 0) % 360;
      const c = (1 - Math.abs(2 * 0.56 - 1)) * 0.62;
      const x = c * (1 - Math.abs(hue / 60 % 2 - 1));
      const m = 0.56 - c / 2;
      let r = 0;
      let g = 0;
      let b = 0;
      if (hue < 60) {
        r = c;
        g = x;
      } else if (hue < 120) {
        r = x;
        g = c;
      } else if (hue < 180) {
        g = c;
        b = x;
      } else if (hue < 240) {
        g = x;
        b = c;
      } else if (hue < 300) {
        r = x;
        b = c;
      } else {
        r = c;
        b = x;
      }
      const channel = (v) => Math.max(0, Math.min(255, Math.round((v + m) * 255)));
      return (255 << 24 | channel(r) << 16 | channel(g) << 8 | channel(b)) >>> 0;
    }
    function ensureAvatarPatch() {
      if (avatarPatch) return avatarPatch;
      if (avatarPatchFailed) return null;
      const patchView = phoenix.ui.patchView;
      if (typeof patchView !== "function") {
        avatarPatchFailed = true;
        return null;
      }
      let lastError = null;
      for (const name of PANEL_VIEW_NAMES) {
        try {
          avatarPatch = patchView.call(phoenix.ui, name, {});
          phoenix.log.info(`avatar row: hooked ${name}`);
          return avatarPatch;
        } catch (err) {
          lastError = err;
        }
      }
      avatarPatchFailed = true;
      phoenix.log.warn(
        `avatar row: no hookable panel view on this build (${String(lastError)}); listing names in the panel instead`
      );
      return null;
    }
    function refreshAvatarRow(stream) {
      if (nativeWanted() && nativeLib === null && !nativeFailed) ensureNative();
      if (nativeLib !== null && !nativeFailed) {
        pushNativeViewers(stream);
        if (nativeRowActive()) {
          if (avatarPatch) {
            try {
              avatarPatch.update({});
            } catch (err) {
              phoenix.log.debug(`avatar row: ${String(err)}`);
            }
          }
          return;
        }
      }
      if (!stream || stream.viewerIds.length === 0 || !settings.showPanel || !settings.avatarRow) {
        if (avatarPatch) {
          try {
            avatarPatch.update({});
          } catch (err) {
            phoenix.log.debug(`avatar row: ${String(err)}`);
          }
        }
        return;
      }
      const patch = ensureAvatarPatch();
      if (!patch) return;
      try {
        const icons = stream.viewerIds.slice(0, MAX_AVATAR_ICONS).map((id) => ({ svg: AVATAR_BADGE_SVG, color: badgeColor(id) }));
        patch.update({ after: { text: "", icons } });
      } catch (err) {
        phoenix.log.debug(`avatar row: ${String(err)}`);
      }
    }
    function refreshUi() {
      const stream = displayStream();
      refreshAvatarRow(stream);
      refreshPanel(stream);
      refreshHeaderButton(stream);
    }
    function refreshHeaderButton(stream) {
      if (typeof headerButton.update !== "function") return;
      const count = stream ? stream.viewerIds.length : 0;
      try {
        headerButton.update({ label: count > 0 ? `Spectators (${count})` : "Spectators" });
      } catch (err) {
        phoenix.log.debug(`header button: ${String(err)}`);
      }
    }
    function refreshPanel(stream) {
      try {
        if (!stream || !settings.showPanel) {
          panel.update(null);
          return;
        }
        const count = stream.viewerIds.length;
        if (count === 0) {
          panel.update({ title: "Spectators · 0", subtitle: "No spectators" });
          return;
        }
        if (avatarBadgesActive()) {
          panel.update({ title: `Spectators · ${count}` });
          return;
        }
        const { names, loading, unavailable } = summarize(stream);
        const listed = names.slice(0, PANEL_MAX_NAMES);
        const hidden = unavailable + (names.length - listed.length);
        const parts = listed.slice();
        if (hidden > 0) parts.push(`+${hidden} more`);
        let subtitle;
        if (parts.length > 0) subtitle = parts.join(", ");
        else if (loading > 0) subtitle = "Loading…";
        else subtitle = "Names unavailable";
        const avatar = newestAvatar(stream);
        panel.update({
          title: `Spectators · ${count}`,
          subtitle,
          ...avatar ? { image: avatar } : {}
        });
      } catch (err) {
        phoenix.log.error(`panel: ${String(err)}`);
      }
    }
    function showSheet(title, text) {
      try {
        return Promise.resolve(phoenix.ui.showSheet({ title, text })).then(
          () => true,
          (err) => {
            phoenix.log.debug(`sheet: ${String(err)}`);
            return false;
          }
        );
      } catch (err) {
        phoenix.log.debug(`sheet: ${String(err)}`);
        return Promise.resolve(false);
      }
    }
    function openSpectatorsSheet(fallback) {
      const stream = displayStream();
      withProfiles(stream, 1500, () => displayStream()).then((current) => showSheet(sheetTitle(current), sheetText(current)).then((opened) => {
        if (!opened && fallback) fallback(replyText(current));
      })).catch((err) => {
        phoenix.log.error(`sheet: ${String(err)}`);
        if (fallback) fallback(replyText(displayStream()));
      });
    }
    function replyLocally(ctx, text) {
      try {
        ctx.reply(text);
      } catch (err) {
        phoenix.ui.toast(text.split("\n")[0]);
      }
    }
    function announce(stream, viewerId, wait) {
      if (!settings.notifyOnWatch || viewerId === stream.ownerId) return;
      const ready = wait ?? Promise.resolve();
      void ready.then(() => {
        if (!settings.notifyOnWatch || !streams.has(stream.key)) return;
        if (stream.viewerIds.indexOf(viewerId) === -1) return;
        const profile = freshProfile(viewerId);
        const name = profile && !profile.failed && profile.name ? profile.name : "Someone";
        const options = {
          title: name,
          body: "is now watching your screenshare",
          accent: 4283983346,
          durationMs: NOTIFY_MS,
          onPress() {
            openSpectatorsSheet();
          }
        };
        if (profile && !profile.failed && profile.avatar) {
          options.image = profile.avatar;
          options.imageShape = "circle";
        }
        try {
          phoenix.ui.notify(options);
        } catch (err) {
          phoenix.log.debug(`notify: ${String(err)}`);
        }
      });
    }
    phoenix.commands.register({
      name: "spectators",
      description: "Show who is watching your screenshare",
      execute(_args, ctx) {
        if (!displayStream()) {
          replyLocally(ctx, NOT_STREAMING);
          return;
        }
        openSpectatorsSheet((text) => replyLocally(ctx, text));
      }
    });
    refreshUi();
  })();
})();
