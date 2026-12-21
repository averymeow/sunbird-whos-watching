// @description See who is watching your screenshare: a live Spectators panel on desktop, a notification when someone starts watching, a header button and /spectators
// @version 1.0.0
// @author Freecode (port of Equicord's WhosWatching by Fres and thororen)
// @permissions gateway discord-read
"use strict";
(() => {
  // src/whos-watching.ts
  (() => {
    "use strict";
    let SNOWFLAKE = /^\d{1,25}$/, PANEL_VIEW_NAMES = [
      "discord_desktop_user_panel_view::view::UserPanelView",
      "user_panel_view::PanelView",
      "discord_desktop::ui::user_panel_view::PanelView"
    ], AVATAR_BADGE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill-rule="evenodd" d="M8 0a8 8 0 1 0 0 16A8 8 0 0 0 8 0ZM8 3.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2ZM3.4 13.6a4.6 4.6 0 0 1 9.2 0Z"/></svg>', SIMULATED_VIEWERS = [
      { id: "25165825", name: "Spectator 1" },
      // (id >> 22) % 6 === 0
      { id: "29360129", name: "Spectator 2" },
      // (id >> 22) % 6 === 1
      { id: "33554433", name: "Spectator 3" }
      // (id >> 22) % 6 === 2
    ], streams = /* @__PURE__ */ new Map(), profiles = /* @__PURE__ */ new Map(), lookups = /* @__PURE__ */ new Map(), meId = null, avatarPatch = null, avatarPatchFailed = !1, nativeLib = null, nativeFailed = !1, nativeLoading = !1, nativeHooked = !1, nativePolls = 0, nativeLastPayload = "", settings = phoenix.settings.define({
      showPanel: {
        type: "switch",
        title: "Spectators panel",
        description: "On Desktop Phoenix, keep a live Spectators panel above your account row while you share your screen.",
        default: !0,
        onChange() {
          refreshUi();
        }
      },
      notifyOnWatch: {
        type: "switch",
        title: "Notify when someone starts watching",
        description: "Show a notification when a new spectator joins a screenshare that is yours.",
        default: !0
      },
      avatarRow: {
        type: "switch",
        title: "Round avatar row under the panel",
        description: "On Desktop Phoenix (x86-64), hook the account-row panel view and draw one small round avatar badge per spectator under the panel instead of listing names. The sheet and /spectators still list names.",
        default: !0,
        onChange() {
          refreshUi();
        }
      },
      simulateViewers: {
        type: "switch",
        title: "Developer: simulate 3 spectators",
        description: "Preview the spectators panel, button and /spectators as if three people were watching, without sharing your screen. They have generic names and Discord's default avatars.",
        default: !1,
        onChange() {
          refreshUi();
        }
      }
    });
    function parseStreamKey(key) {
      if (typeof key != "string") return null;
      let parts = key.split(":");
      if (parts.length !== 3 && parts.length !== 4) return null;
      let ownerId = parts[parts.length - 1];
      return SNOWFLAKE.test(ownerId) ? parts.length === 4 ? {
        ownerId,
        guildId: SNOWFLAKE.test(parts[1]) ? parts[1] : null,
        channelId: SNOWFLAKE.test(parts[2]) ? parts[2] : null
      } : { ownerId, guildId: null, channelId: SNOWFLAKE.test(parts[1]) ? parts[1] : null } : null;
    }
    function viewerIdsOf(data) {
      let raw = data.viewer_ids;
      if (!Array.isArray(raw)) return null;
      let out = [];
      for (let id of raw)
        typeof id == "string" && SNOWFLAKE.test(id) && out.indexOf(id) === -1 && out.push(id);
      return out;
    }
    function applyStream(payload, created) {
      if (!payload || typeof payload != "object" || Array.isArray(payload)) return null;
      let data = payload, location = parseStreamKey(data.stream_key);
      if (!location) return null;
      let key = data.stream_key, existing = streams.get(key), isNew = !existing, stream = existing ?? {
        key,
        ownerId: location.ownerId,
        guildId: location.guildId,
        channelId: location.channelId,
        viewerIds: [],
        paused: !1
      };
      stream.ownerId = location.ownerId, location.guildId && (stream.guildId = location.guildId), location.channelId && (stream.channelId = location.channelId), typeof data.paused == "boolean" && (stream.paused = data.paused);
      let viewers = viewerIdsOf(data), added = [];
      if (viewers) {
        if (!created && !isNew)
          for (let id of viewers)
            stream.viewerIds.indexOf(id) === -1 && added.push(id);
        stream.viewerIds = viewers;
      }
      return streams.set(key, stream), { stream, added, isNew };
    }
    function currentUserId() {
      if (meId) return meId;
      try {
        let here = typeof phoenix.here == "function" ? phoenix.here() : void 0;
        if (here && typeof here.userId == "string" && here.userId)
          return meId = here.userId, meId;
      } catch {
      }
      return null;
    }
    function isMine(stream) {
      let me = currentUserId();
      return me !== null && stream.ownerId === me;
    }
    function selfStream() {
      let me = currentUserId();
      if (me === null) return null;
      let found = null;
      for (let stream of streams.values())
        stream.ownerId === me && (found = stream);
      return found;
    }
    function simulatedStream() {
      return {
        key: "simulated:me",
        ownerId: currentUserId() ?? "0",
        guildId: null,
        channelId: null,
        viewerIds: SIMULATED_VIEWERS.map((viewer) => viewer.id),
        paused: !1
      };
    }
    function displayStream() {
      let mine = selfStream();
      return mine || (settings.simulateViewers ? simulatedStream() : null);
    }
    function onReady(payload) {
      let user = payload && typeof payload == "object" ? payload.user : void 0;
      user && typeof user.id == "string" && SNOWFLAKE.test(user.id) && (meId = user.id), streams.size > 0 && (streams.clear(), refreshUi());
    }
    function onStreamCreate(payload) {
      let applied = applyStream(payload, !0);
      applied && isMine(applied.stream) && refreshUi();
    }
    function onStreamUpdate(payload) {
      let applied = applyStream(payload, !1);
      if (!applied || !isMine(applied.stream)) return;
      let { stream, added } = applied;
      for (let id of added) {
        let wait = ensureProfile(id, stream.guildId);
        announce(stream, id, wait);
      }
      refreshUi();
    }
    function onStreamDelete(payload) {
      if (!payload || typeof payload != "object") return;
      let key = payload.stream_key;
      if (typeof key != "string") return;
      let stream = streams.get(key);
      stream && (streams.delete(key), isMine(stream) && refreshUi());
    }
    let gateway = phoenix.gateway, streamEvents = 0;
    gateway.ready && phoenix.on(gateway.ready, onReady), gateway.streamCreate && (phoenix.on(gateway.streamCreate, onStreamCreate), streamEvents += 1), gateway.streamUpdate && (phoenix.on(gateway.streamUpdate, onStreamUpdate), streamEvents += 1), gateway.streamDelete && (phoenix.on(gateway.streamDelete, onStreamDelete), streamEvents += 1), streamEvents === 0 ? phoenix.log.warn("this Discord build exposes no STREAM_* gateway events; the plugin cannot see spectators") : phoenix.gateway.streamUpdate || phoenix.log.warn("this Discord build exposes no STREAM_UPDATE event; spectators are only counted as they were when a stream started"), phoenix.onAccountSwitch((userId) => {
      typeof userId == "string" && userId && (meId = userId, refreshUi());
    });
    function defaultAvatarUrl(id) {
      try {
        return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(id) >> 22n) % 6n)}.png`;
      } catch {
        return null;
      }
    }
    function simulatedProfile(id) {
      for (let viewer of SIMULATED_VIEWERS)
        if (viewer.id === id)
          return { name: viewer.name, avatar: defaultAvatarUrl(id), fetchedAt: 0, failed: !1 };
    }
    function freshProfile(id) {
      let simulated = simulatedProfile(id);
      if (simulated) return simulated;
      let profile = profiles.get(id);
      if (!profile) return;
      let ttl = profile.failed ? 3e5 : 36e5;
      return Date.now() - profile.fetchedAt < ttl ? profile : void 0;
    }
    function storeProfile(id, name, avatar, failed) {
      profiles.set(id, { name, avatar, fetchedAt: Date.now(), failed });
    }
    function pickName(...candidates) {
      for (let candidate of candidates)
        if (typeof candidate == "string" && candidate.trim()) return candidate.trim();
      return "";
    }
    function avatarUrl(user, id) {
      if (typeof user.avatar == "string" && /^[a-zA-Z0-9_]+$/.test(user.avatar)) {
        let extension = user.avatar.indexOf("a_") === 0 ? "gif" : "png";
        return `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.${extension}?size=80`;
      }
      return defaultAvatarUrl(id);
    }
    function getJson(path) {
      return phoenix.discord.get(path).then(
        (res) => {
          if (!res.ok) return null;
          try {
            return res.json();
          } catch {
            return null;
          }
        },
        (err) => (phoenix.log.debug(`GET ${path} failed: ${String(err)}`), null)
      );
    }
    async function fetchProfile(id, guildId) {
      if (!SNOWFLAKE.test(id)) {
        storeProfile(id, "", null, !0);
        return;
      }
      if (guildId && SNOWFLAKE.test(guildId)) {
        let member = await getJson(`/guilds/${guildId}/members/${id}`);
        if (member && member.user) {
          let name = pickName(member.nick, member.user.global_name, member.user.username);
          if (name) {
            storeProfile(id, name, avatarUrl(member.user, id), !1);
            return;
          }
        }
      }
      let user = await getJson(`/users/${id}`);
      if (user) {
        let name = pickName(user.global_name, user.username);
        if (name) {
          storeProfile(id, name, avatarUrl(user, id), !1);
          return;
        }
      }
      storeProfile(id, "", null, !0);
    }
    function ensureProfile(id, guildId) {
      if (freshProfile(id)) return null;
      let running = lookups.get(id);
      if (running) return running;
      let task = fetchProfile(id, guildId).catch((err) => {
        phoenix.log.debug(`profile ${id}: ${String(err)}`), storeProfile(id, "", null, !0);
      }).then(() => {
        lookups.delete(id), refreshUi();
      });
      return lookups.set(id, task), task;
    }
    function summarize(stream) {
      let names = [], loading = 0, unavailable = 0;
      for (let id of stream.viewerIds) {
        let profile = freshProfile(id);
        profile && !profile.failed ? names.push(profile.name) : lookups.has(id) ? loading += 1 : profile ? unavailable += 1 : (ensureProfile(id, stream.guildId), loading += 1);
      }
      return { names, loading, unavailable };
    }
    function newestAvatar(stream) {
      for (let i = stream.viewerIds.length - 1; i >= 0; i -= 1) {
        let profile = freshProfile(stream.viewerIds[i]);
        if (profile && !profile.failed && profile.avatar) return profile.avatar;
      }
      return null;
    }
    async function withProfiles(stream, timeoutMs, render) {
      if (stream && stream.viewerIds.length > 0) {
        let waits = [];
        for (let id of stream.viewerIds) {
          let wait = ensureProfile(id, stream.guildId);
          wait && waits.push(wait);
        }
        waits.length > 0 && await Promise.race([
          Promise.all(waits.map((wait) => wait.catch(() => {
          }))),
          phoenix.sleep(timeoutMs)
        ]);
      }
      return render();
    }
    let NOT_STREAMING = "You are not sharing your screen, so nobody is watching.";
    function bulletList(names, limit) {
      let lines = names.slice(0, limit).map((name) => `• ${name}`);
      return names.length > limit && lines.push(`+${names.length - limit} more`), lines;
    }
    function replyText(stream) {
      if (!stream) return NOT_STREAMING;
      let count = stream.viewerIds.length;
      if (count === 0) return `Spectators: 0
No spectators`;
      let { names, loading, unavailable } = summarize(stream), lines = [`Spectators: ${count}`];
      for (let line of bulletList(names, 50)) lines.push(line);
      return loading > 0 && lines.push(`+${loading} still loading`), unavailable > 0 && lines.push(`+${unavailable} more (names unavailable)`), lines.join(`
`);
    }
    function sheetText(stream) {
      if (!stream) return NOT_STREAMING;
      if (stream.viewerIds.length === 0) return "No spectators";
      let { names, loading, unavailable } = summarize(stream), lines = [];
      for (let line of bulletList(names, 100)) lines.push(line);
      return loading > 0 && lines.push(`+${loading} still loading`), unavailable > 0 && lines.push(`+${unavailable} more (names unavailable)`), lines.join(`
`);
    }
    function sheetTitle(stream) {
      return stream ? `Spectators (${stream.viewerIds.length})` : "Spectators";
    }
    let headerButton = phoenix.ui.addHeaderButton({
      icon: "res://ic_mana_chat_eye",
      label: "Spectators",
      onPress() {
        openSpectatorsSheet();
      }
    }), panel = phoenix.ui.addUserPanel({ title: "Spectators", subtitle: "No spectators" });
    panel.update(null);
    function nativeRowActive() {
      return settings.avatarRow && nativeHooked && !nativeFailed && nativeLib !== null;
    }
    function avatarBadgesActive() {
      return settings.avatarRow && (nativeRowActive() || avatarPatch !== null);
    }
    function nativeWanted() {
      return !1;
    }
    function ensureNative() {
    }
    function parseNativeStatus(raw) {
      if (typeof raw != "string") return { ok: !1, hooked: !1, pending: !1, error: "no reply" };
      try {
        let value = JSON.parse(raw);
        return {
          ok: value.ok === !0,
          hooked: value.hooked === !0,
          pending: value.pending === !0,
          error: typeof value.error == "string" ? value.error : null
        };
      } catch (err) {
        return { ok: !1, hooked: !1, pending: !1, error: `unreadable reply (${String(err)})` };
      }
    }
    function pushNativeViewers(stream) {
    }
    function badgeColor(id) {
      let hash = 2166136261;
      for (let i = 0; i < id.length; i += 1)
        hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
      let hue = (hash >>> 0) % 360, c = (1 - Math.abs(2 * 0.56 - 1)) * 0.62, x = c * (1 - Math.abs(hue / 60 % 2 - 1)), m = 0.56 - c / 2, r = 0, g = 0, b = 0;
      hue < 60 ? (r = c, g = x) : hue < 120 ? (r = x, g = c) : hue < 180 ? (g = c, b = x) : hue < 240 ? (g = x, b = c) : hue < 300 ? (r = x, b = c) : (r = c, b = x);
      let channel = (v) => Math.max(0, Math.min(255, Math.round((v + m) * 255)));
      return (255 << 24 | channel(r) << 16 | channel(g) << 8 | channel(b)) >>> 0;
    }
    function ensureAvatarPatch() {
      if (avatarPatch) return avatarPatch;
      if (avatarPatchFailed) return null;
      let patchView = phoenix.ui.patchView;
      if (typeof patchView != "function")
        return avatarPatchFailed = !0, null;
      let lastError = null;
      for (let name of PANEL_VIEW_NAMES)
        try {
          return avatarPatch = patchView.call(phoenix.ui, name, {}), phoenix.log.info(`avatar row: hooked ${name}`), avatarPatch;
        } catch (err) {
          lastError = err;
        }
      return avatarPatchFailed = !0, phoenix.log.warn(
        `avatar row: no hookable panel view on this build (${String(lastError)}); listing names in the panel instead`
      ), null;
    }
    function refreshAvatarRow(stream) {
      if (nativeWanted() && nativeLib === null && !nativeFailed && void 0, nativeLib !== null && !nativeFailed && nativeRowActive()) {
        if (avatarPatch)
          try {
            avatarPatch.update({});
          } catch (err) {
            phoenix.log.debug(`avatar row: ${String(err)}`);
          }
        return;
      }
      if (!stream || stream.viewerIds.length === 0 || !settings.showPanel || !settings.avatarRow) {
        if (avatarPatch)
          try {
            avatarPatch.update({});
          } catch (err) {
            phoenix.log.debug(`avatar row: ${String(err)}`);
          }
        return;
      }
      let patch = ensureAvatarPatch();
      if (patch)
        try {
          let icons = stream.viewerIds.slice(0, 8).map((id) => ({ svg: AVATAR_BADGE_SVG, color: badgeColor(id) }));
          patch.update({ after: { text: "", icons } });
        } catch (err) {
          phoenix.log.debug(`avatar row: ${String(err)}`);
        }
    }
    function refreshUi() {
      let stream = displayStream();
      refreshAvatarRow(stream), refreshPanel(stream), refreshHeaderButton(stream);
    }
    function refreshHeaderButton(stream) {
      if (typeof headerButton.update != "function") return;
      let count = stream ? stream.viewerIds.length : 0;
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
        let count = stream.viewerIds.length;
        if (count === 0) {
          panel.update({ title: "Spectators · 0", subtitle: "No spectators" });
          return;
        }
        if (avatarBadgesActive()) {
          panel.update({ title: `Spectators · ${count}` });
          return;
        }
        let { names, loading, unavailable } = summarize(stream), listed = names.slice(0, 6), hidden = unavailable + (names.length - listed.length), parts = listed.slice();
        hidden > 0 && parts.push(`+${hidden} more`);
        let subtitle;
        parts.length > 0 ? subtitle = parts.join(", ") : loading > 0 ? subtitle = "Loading…" : subtitle = "Names unavailable";
        let avatar = newestAvatar(stream);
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
          () => !0,
          (err) => (phoenix.log.debug(`sheet: ${String(err)}`), !1)
        );
      } catch (err) {
        return phoenix.log.debug(`sheet: ${String(err)}`), Promise.resolve(!1);
      }
    }
    function openSpectatorsSheet(fallback) {
      let stream = displayStream();
      withProfiles(stream, 1500, () => displayStream()).then((current) => showSheet(sheetTitle(current), sheetText(current)).then((opened) => {
        !opened && fallback && fallback(replyText(current));
      })).catch((err) => {
        phoenix.log.error(`sheet: ${String(err)}`), fallback && fallback(replyText(displayStream()));
      });
    }
    function replyLocally(ctx, text) {
      try {
        ctx.reply(text);
      } catch {
        phoenix.ui.toast(text.split(`
`)[0]);
      }
    }
    function announce(stream, viewerId, wait) {
      if (!settings.notifyOnWatch || viewerId === stream.ownerId) return;
      (wait ?? Promise.resolve()).then(() => {
        if (!settings.notifyOnWatch || !streams.has(stream.key) || stream.viewerIds.indexOf(viewerId) === -1) return;
        let profile = freshProfile(viewerId), options = {
          title: profile && !profile.failed && profile.name ? profile.name : "Someone",
          body: "is now watching your screenshare",
          accent: 4283983346,
          durationMs: 6e3,
          onPress() {
            openSpectatorsSheet();
          }
        };
        profile && !profile.failed && profile.avatar && (options.image = profile.avatar, options.imageShape = "circle");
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
    }), refreshUi();
  })();
})();
