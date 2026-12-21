// @description See who is watching your screenshare: a live Spectators panel on desktop, a notification when someone starts watching, a header button and /spectators
// @version 1.0.0
// @author Freecode (port of Equicord's WhosWatching by Fres and thororen)
// @permissions gateway discord-read native

/**
 * Replaced at build time by scripts/build.mjs: `true` for whos-watching.js, which
 * declares the `native` permission and can load the avatar-row library, and `false`
 * for whos-watching-no-native.js, where the native-library loader is left out.
 */
declare const __WW_NATIVE__: boolean;

/*
 * WhosWatching for Discord Phoenix, as a Sunbird plugin.
 *
 * The Equicord plugin reads Discord's ApplicationStreamingStore, which a Sunbird
 * plugin cannot reach. The same facts are on the gateway: STREAM_CREATE, STREAM_UPDATE
 * and STREAM_DELETE carry the stream key and its viewer_ids. This plugin tracks the
 * streams those events describe and shows the spectators of the signed-in user's own
 * stream. Names and avatars come from the Discord API (`discord-read`), because the
 * stream events only carry ids.
 */

(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------

  const AVATAR_SIZE = 80;
  /** Names and avatars are refetched after an hour. */
  const PROFILE_TTL_MS = 60 * 60 * 1000;
  /** A failed lookup is retried after five minutes, not on every refresh. */
  const FAILURE_TTL_MS = 5 * 60 * 1000;
  /** How many names the account-row panel lists before it says "+N more". */
  const PANEL_MAX_NAMES = 6;
  const NOTIFY_MS = 6000;
  const SNOWFLAKE = /^\d{1,25}$/;
  /** Sunbird keeps at most 8 icons in one patched row. */
  const MAX_AVATAR_ICONS = 8;
  /**
   * The account-row panel view as Desktop Phoenix names it, newest first. Since
   * Discord Phoenix 2.0.101321/2.0.101652 the type lives in its own crate as
   * `discord_desktop_user_panel_view::view::UserPanelView`; older builds used
   * `discord_desktop::ui::user_panel_view::PanelView`. The first name that matches
   * exactly one view and can be hooked wins; the short name is last because
   * Sunbird accepts any trailing path segments when they name one type.
   */
  const PANEL_VIEW_NAMES = [
    "discord_desktop_user_panel_view::view::UserPanelView",
    "user_panel_view::PanelView",
    "discord_desktop::ui::user_panel_view::PanelView",
  ];
  /**
   * A round avatar badge: a disc with a head and shoulders cut out (even-odd).
   * GPUI fills an SVG as one shape in the icon's colour, so the cut-out shows the
   * panel behind it. Drawn at 16px, about the height of two lines of accessory text.
   */
  const AVATAR_BADGE_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill-rule="evenodd" d="M8 0a8 8 0 1 0 0 16A8 8 0 0 0 8 0ZM8 3.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2ZM3.4 13.6a4.6 4.6 0 0 1 9.2 0Z"/></svg>';

  /**
   * Native library (Windows x64) that draws the spectators' real avatars instead
   * of the SVG badges. It is built by .github/workflows/native.yml and attached
   * to the repository's GitHub releases. With the URL and hash set, the plugin
   * downloads, verifies and loads it by itself on Windows when the avatar row is
   * wanted; Sunbird still asks the user to accept this hash the first time.
   * Set both to "" to never load it (or use whos-watching-no-native.js, which
   * has no loader at all).
   */
  // Typed as `string` so setting them back to "" stays a valid runtime check.
  const NATIVE_LIBRARY_URL: string = "https://github.com/averymeow/sunbird-whos-watching/releases/download/native-v1/whos-watching-native.dll";
  const NATIVE_LIBRARY_SHA256: string = "d081ba220340dfcf12797cd7a7d267613396cd4263675865712be91a0d25ab63";
  /** The native row draws at most this many avatars. */
  const NATIVE_VIEWER_LIMIT = 8;
  /** How often to re-check while the native library is still locating the view. */
  const NATIVE_POLL_MS = 1200;
  const NATIVE_MAX_POLLS = 40;

  /**
   * Pretend spectators for the developer toggle. The ids are picked so that the
   * default-avatar rule `(id >> 22) % 6` gives 0, 1 and 2: three different avatars.
   */
  const SIMULATED_VIEWERS: ReadonlyArray<{ id: string; name: string }> = [
    { id: "25165825", name: "Spectator 1" }, // (id >> 22) % 6 === 0
    { id: "29360129", name: "Spectator 2" }, // (id >> 22) % 6 === 1
    { id: "33554433", name: "Spectator 3" }, // (id >> 22) % 6 === 2
  ];

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  interface StreamInfo {
    key: string;
    ownerId: string;
    guildId: string | null;
    channelId: string | null;
    viewerIds: string[];
    paused: boolean;
  }

  interface Profile {
    /** Display name, or "" once a lookup failed. */
    name: string;
    /** Discord CDN avatar URL, when the user has a custom avatar. */
    avatar: string | null;
    fetchedAt: number;
    failed: boolean;
  }

  interface Summary {
    /** Resolved display names, in viewer order. */
    names: string[];
    /** Viewers whose lookup is still running. */
    loading: number;
    /** Viewers whose lookup failed or is not allowed. */
    unavailable: number;
  }

  /** Live streams by stream key, as the gateway events described them. */
  const streams = new Map<string, StreamInfo>();
  /** Display names and avatars by user id. */
  const profiles = new Map<string, Profile>();
  /** Lookups in flight, so a second caller waits on the same one instead of fetching again. */
  const lookups = new Map<string, Promise<void>>();
  let meId: string | null = null;
  /** The GPUI hook on the account-row panel view, once the avatar row needed it. */
  let avatarPatch: Phoenix.ViewPatchHandle | null = null;
  let avatarPatchFailed = false;
  /** Id of the loaded native library (Windows x64), or null before it is loaded. */
  let nativeLib: number | null = null;
  /** True once loading or hooking failed; the SVG badges are used from then on. */
  let nativeFailed = false;
  let nativeLoading = false;
  /** True once the native library reports its hook on the panel view is in place. */
  let nativeHooked = false;
  let nativePolls = 0;
  /** The last viewer JSON the native library acknowledged. */
  let nativeLastPayload = "";

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  const settings = phoenix.settings.define({
    showPanel: {
      type: "switch",
      title: "Spectators panel",
      description:
        "On Desktop Phoenix, keep a live Spectators panel above your account row while you share your screen.",
      default: true,
      onChange() {
        refreshUi();
      },
    },
    notifyOnWatch: {
      type: "switch",
      title: "Notify when someone starts watching",
      description: "Show a notification when a new spectator joins a screenshare that is yours.",
      default: true,
    },
    avatarRow: {
      type: "switch",
      title: "Round avatar row under the panel",
      description:
        "On Desktop Phoenix (x86-64), hook the account-row panel view and draw one small round avatar badge per spectator under the panel instead of listing names. The sheet and /spectators still list names.",
      default: true,
      onChange() {
        refreshUi();
      },
    },
    simulateViewers: {
      type: "switch",
      title: "Developer: simulate 3 spectators",
      description:
        "Preview the spectators panel, button and /spectators as if three people were watching, without sharing your screen. They have generic names and Discord's default avatars.",
      default: false,
      onChange() {
        refreshUi();
      },
    },
  });

  // ---------------------------------------------------------------------------
  // Stream key and payload parsing
  // ---------------------------------------------------------------------------

  /**
   * A stream key is `type:channel_id:owner_id` (calls) or `type:guild_id:channel_id:owner_id`
   * (servers). Anything else is rejected rather than guessed at.
   */
  function parseStreamKey(key: unknown): { ownerId: string; guildId: string | null; channelId: string | null } | null {
    if (typeof key !== "string") return null;
    const parts = key.split(":");
    if (parts.length !== 3 && parts.length !== 4) return null;
    const ownerId = parts[parts.length - 1];
    if (!SNOWFLAKE.test(ownerId)) return null;
    if (parts.length === 4) {
      return {
        ownerId,
        guildId: SNOWFLAKE.test(parts[1]) ? parts[1] : null,
        channelId: SNOWFLAKE.test(parts[2]) ? parts[2] : null,
      };
    }
    return { ownerId, guildId: null, channelId: SNOWFLAKE.test(parts[1]) ? parts[1] : null };
  }

  /** The `viewer_ids` of a Stream object, or null when the payload has none. */
  function viewerIdsOf(data: Record<string, unknown>): string[] | null {
    const raw = data.viewer_ids;
    if (!Array.isArray(raw)) return null;
    const out: string[] = [];
    for (const id of raw) {
      if (typeof id === "string" && SNOWFLAKE.test(id) && out.indexOf(id) === -1) out.push(id);
    }
    return out;
  }

  /**
   * Applies a Stream object from STREAM_CREATE (`created`) or STREAM_UPDATE to the
   * tracked streams. Returns null when the payload is not a stream.
   */
  function applyStream(
    payload: unknown,
    created: boolean,
  ): { stream: StreamInfo; added: string[]; isNew: boolean } | null {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const data = payload as Record<string, unknown>;
    const location = parseStreamKey(data.stream_key);
    if (!location) return null;
    const key = data.stream_key as string;

    const existing = streams.get(key);
    const isNew = !existing;
    const stream: StreamInfo = existing ?? {
      key,
      ownerId: location.ownerId,
      guildId: location.guildId,
      channelId: location.channelId,
      viewerIds: [],
      paused: false,
    };
    stream.ownerId = location.ownerId;
    if (location.guildId) stream.guildId = location.guildId;
    if (location.channelId) stream.channelId = location.channelId;
    if (typeof data.paused === "boolean") stream.paused = data.paused;

    const viewers = viewerIdsOf(data);
    const added: string[] = [];
    if (viewers) {
      // A stream first seen on an update (plugin loaded mid-stream, missed create) is
      // taken as a baseline: its current viewers have been watching for a while.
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

  // ---------------------------------------------------------------------------
  // Who is "me"
  // ---------------------------------------------------------------------------

  function currentUserId(): string | null {
    if (meId) return meId;
    try {
      const here = typeof phoenix.here === "function" ? phoenix.here() : undefined;
      if (here && typeof here.userId === "string" && here.userId) {
        meId = here.userId;
        return meId;
      }
    } catch (err) {
      // `here` is absent or not ready on some runtimes; READY fills meId instead.
    }
    return null;
  }

  function isMine(stream: StreamInfo): boolean {
    const me = currentUserId();
    return me !== null && stream.ownerId === me;
  }

  /** The signed-in user's own active stream, or null. */
  function selfStream(): StreamInfo | null {
    const me = currentUserId();
    if (me === null) return null;
    let found: StreamInfo | null = null;
    for (const stream of streams.values()) {
      if (stream.ownerId === me) found = stream;
    }
    return found;
  }

  /** A made-up stream with three viewers, for the developer toggle. Never stored in `streams`. */
  function simulatedStream(): StreamInfo {
    return {
      key: "simulated:me",
      ownerId: currentUserId() ?? "0",
      guildId: null,
      channelId: null,
      viewerIds: SIMULATED_VIEWERS.map((viewer) => viewer.id),
      paused: false,
    };
  }

  /**
   * The stream the UI talks about: the user's own live stream, or the simulated
   * one while the developer toggle is on and nothing is actually being shared.
   */
  function displayStream(): StreamInfo | null {
    const mine = selfStream();
    if (mine) return mine;
    return settings.simulateViewers ? simulatedStream() : null;
  }

  // ---------------------------------------------------------------------------
  // Gateway events
  // ---------------------------------------------------------------------------

  function onReady(payload: unknown): void {
    const user = payload && typeof payload === "object" ? (payload as { user?: { id?: unknown } }).user : undefined;
    if (user && typeof user.id === "string" && SNOWFLAKE.test(user.id)) meId = user.id;
    if (streams.size > 0) {
      // A new session: Phoenix's stream state starts empty, so ours does too.
      streams.clear();
      refreshUi();
    }
  }

  function onStreamCreate(payload: unknown): void {
    const applied = applyStream(payload, true);
    if (applied && isMine(applied.stream)) refreshUi();
  }

  function onStreamUpdate(payload: unknown): void {
    const applied = applyStream(payload, false);
    if (!applied || !isMine(applied.stream)) return;
    const { stream, added } = applied;
    for (const id of added) {
      const wait = ensureProfile(id, stream.guildId);
      announce(stream, id, wait);
    }
    refreshUi();
  }

  function onStreamDelete(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const key = (payload as { stream_key?: unknown }).stream_key;
    if (typeof key !== "string") return;
    const stream = streams.get(key);
    if (!stream) return;
    streams.delete(key);
    if (isMine(stream)) refreshUi();
  }

  // Any gateway event can be missing from a given Discord build, so each one is optional.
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

  // ---------------------------------------------------------------------------
  // Names and avatars
  // ---------------------------------------------------------------------------

  interface UserLike {
    id?: string;
    username?: string;
    global_name?: string | null;
    avatar?: string | null;
  }

  interface MemberLike {
    nick?: string | null;
    user?: UserLike;
  }

  /** Default avatars follow the first bits of the snowflake: (id >> 22) % 6. */
  function defaultAvatarUrl(id: string): string | null {
    try {
      const index = Number((BigInt(id) >> 22n) % 6n);
      return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
    } catch (err) {
      return null;
    }
  }

  function simulatedProfile(id: string): Profile | undefined {
    for (const viewer of SIMULATED_VIEWERS) {
      if (viewer.id === id) {
        return { name: viewer.name, avatar: defaultAvatarUrl(id), fetchedAt: 0, failed: false };
      }
    }
    return undefined;
  }

  function freshProfile(id: string): Profile | undefined {
    // Simulated viewers resolve at once and are never looked up on the API.
    const simulated = simulatedProfile(id);
    if (simulated) return simulated;
    const profile = profiles.get(id);
    if (!profile) return undefined;
    const ttl = profile.failed ? FAILURE_TTL_MS : PROFILE_TTL_MS;
    return Date.now() - profile.fetchedAt < ttl ? profile : undefined;
  }

  function storeProfile(id: string, name: string, avatar: string | null, failed: boolean): void {
    profiles.set(id, { name, avatar, fetchedAt: Date.now(), failed });
  }

  function pickName(...candidates: Array<string | null | undefined>): string {
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
    return "";
  }

  function avatarUrl(user: UserLike, id: string): string | null {
    if (typeof user.avatar === "string" && /^[a-zA-Z0-9_]+$/.test(user.avatar)) {
      const extension = user.avatar.indexOf("a_") === 0 ? "gif" : "png";
      return `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.${extension}?size=${AVATAR_SIZE}`;
    }
    return defaultAvatarUrl(id);
  }

  function getJson<T>(path: string): Promise<T | null> {
    return phoenix.discord.get(path).then(
      (res) => {
        if (!res.ok) return null;
        try {
          return res.json() as T;
        } catch (err) {
          return null;
        }
      },
      (err) => {
        phoenix.log.debug(`GET ${path} failed: ${String(err)}`);
        return null;
      },
    );
  }

  async function fetchProfile(id: string, guildId: string | null): Promise<void> {
    if (!SNOWFLAKE.test(id)) {
      storeProfile(id, "", null, true);
      return;
    }
    // In a server stream the viewer is (or was) a member; one member fetch gives the
    // nickname and the user object. In calls there is only the user.
    if (guildId && SNOWFLAKE.test(guildId)) {
      const member = await getJson<MemberLike>(`/guilds/${guildId}/members/${id}`);
      if (member && member.user) {
        const name = pickName(member.nick, member.user.global_name, member.user.username);
        if (name) {
          storeProfile(id, name, avatarUrl(member.user, id), false);
          return;
        }
      }
    }
    const user = await getJson<UserLike>(`/users/${id}`);
    if (user) {
      const name = pickName(user.global_name, user.username);
      if (name) {
        storeProfile(id, name, avatarUrl(user, id), false);
        return;
      }
    }
    storeProfile(id, "", null, true);
  }

  /**
   * Starts a lookup for `id` unless a fresh (or recently failed) profile is cached.
   * Returns the lookup in flight, or null when nothing needs waiting for.
   */
  function ensureProfile(id: string, guildId: string | null): Promise<void> | null {
    if (freshProfile(id)) return null;
    const running = lookups.get(id);
    if (running) return running;
    const task = fetchProfile(id, guildId)
      .catch((err) => {
        phoenix.log.debug(`profile ${id}: ${String(err)}`);
        storeProfile(id, "", null, true);
      })
      .then(() => {
        lookups.delete(id);
        refreshUi();
      });
    lookups.set(id, task);
    return task;
  }

  /** Sorts a stream's viewers into named, still-loading and unavailable ones. */
  function summarize(stream: StreamInfo): Summary {
    const names: string[] = [];
    let loading = 0;
    let unavailable = 0;
    for (const id of stream.viewerIds) {
      const profile = freshProfile(id);
      if (profile && !profile.failed) {
        names.push(profile.name);
      } else if (lookups.has(id)) {
        loading += 1;
      } else if (profile) {
        unavailable += 1; // a recent lookup failed; retried when its failure expires
      } else {
        ensureProfile(id, stream.guildId);
        loading += 1;
      }
    }
    return { names, loading, unavailable };
  }

  /** The newest spectator with a custom avatar, for the panel's picture. */
  function newestAvatar(stream: StreamInfo): string | null {
    for (let i = stream.viewerIds.length - 1; i >= 0; i -= 1) {
      const profile = freshProfile(stream.viewerIds[i]);
      if (profile && !profile.failed && profile.avatar) return profile.avatar;
    }
    return null;
  }

  /** Waits up to `timeoutMs` for the stream's viewer lookups, then renders. */
  async function withProfiles<T>(stream: StreamInfo | null, timeoutMs: number, render: () => T): Promise<T> {
    if (stream && stream.viewerIds.length > 0) {
      const waits: Promise<void>[] = [];
      for (const id of stream.viewerIds) {
        const wait = ensureProfile(id, stream.guildId);
        if (wait) waits.push(wait);
      }
      if (waits.length > 0) {
        await Promise.race([
          Promise.all(waits.map((wait) => wait.catch(() => undefined))),
          phoenix.sleep(timeoutMs),
        ]);
      }
    }
    return render();
  }

  // ---------------------------------------------------------------------------
  // Text
  // ---------------------------------------------------------------------------

  const NOT_STREAMING = "You are not sharing your screen, so nobody is watching.";

  function bulletList(names: string[], limit: number): string[] {
    const lines = names.slice(0, limit).map((name) => `\u2022 ${name}`);
    if (names.length > limit) lines.push(`+${names.length - limit} more`);
    return lines;
  }

  /** The spectators of `stream` as a message for /spectators, or the not-sharing note. */
  function replyText(stream: StreamInfo | null): string {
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

  /** The same list for the header button's sheet. */
  function sheetText(stream: StreamInfo | null): string {
    if (!stream) return NOT_STREAMING;
    const count = stream.viewerIds.length;
    if (count === 0) return "No spectators";
    const { names, loading, unavailable } = summarize(stream);
    const lines: string[] = [];
    for (const line of bulletList(names, 100)) lines.push(line);
    if (loading > 0) lines.push(`+${loading} still loading`);
    if (unavailable > 0) lines.push(`+${unavailable} more (names unavailable)`);
    return lines.join("\n");
  }

  function sheetTitle(stream: StreamInfo | null): string {
    if (!stream) return "Spectators";
    return `Spectators (${stream.viewerIds.length})`;
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  const headerButton = phoenix.ui.addHeaderButton({
    icon: "res://ic_mana_chat_eye",
    label: "Spectators",
    onPress() {
      openSpectatorsSheet();
    },
  });

  const panel = phoenix.ui.addUserPanel({ title: "Spectators", subtitle: "No spectators" });
  panel.update(null);

  /** True when the native library reports that it hooked the panel view. */
  function nativeRowActive(): boolean {
    return settings.avatarRow && nativeHooked && !nativeFailed && nativeLib !== null;
  }

  /** Whether an avatar row (native, real avatars; or JS badges) is being drawn. */
  function avatarBadgesActive(): boolean {
    return settings.avatarRow && (nativeRowActive() || avatarPatch !== null);
  }

  /** Whether the native library is configured and has not failed. */
  function nativeWanted(): boolean {
    return __WW_NATIVE__ && settings.avatarRow && NATIVE_LIBRARY_URL !== "" && NATIVE_LIBRARY_SHA256 !== "";
  }

  /** Loads the native library once; its init only stores the API and starts locating. */
  function ensureNative(): void {
    if (!__WW_NATIVE__) return;
    if (nativeLib !== null || nativeFailed || nativeLoading) return;
    const native = phoenix.native;
    if (!native || typeof native.load !== "function" || phoenix.platform !== "windows") {
      nativeFailed = true;
      return;
    }
    nativeLoading = true;
    let pending: Promise<number>;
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
      (err: unknown) => {
        nativeLoading = false;
        nativeFailed = true;
        phoenix.log.warn(`avatar row: native library not loaded (${String(err)}); drawing SVG badges`);
        refreshUi();
      },
    );
  }

  interface NativeStatus {
    ok: boolean;
    hooked: boolean;
    pending: boolean;
    error: string | null;
  }

  function parseNativeStatus(raw: string | undefined): NativeStatus {
    if (typeof raw !== "string") return { ok: false, hooked: false, pending: false, error: "no reply" };
    try {
      const value = JSON.parse(raw) as Partial<NativeStatus>;
      return {
        ok: value.ok === true,
        hooked: value.hooked === true,
        pending: value.pending === true,
        error: typeof value.error === "string" ? value.error : null,
      };
    } catch (err) {
      return { ok: false, hooked: false, pending: false, error: `unreadable reply (${String(err)})` };
    }
  }

  /**
   * Sends the viewers to draw to the native library: real avatar URLs, in order,
   * at most 8. Sends an empty list when nothing should be drawn. Falls back to
   * the SVG badges when the library reports it cannot hook this build.
   */
  function pushNativeViewers(stream: StreamInfo | null): void {
    if (!__WW_NATIVE__) return;
    if (nativeLib === null || nativeFailed) return;
    const native = phoenix.native;
    if (!native || typeof native.call !== "function") return;
    const show = stream !== null && stream.viewerIds.length > 0 && settings.showPanel && settings.avatarRow;
    const payload: Array<{ id: string; url: string }> = [];
    if (show && stream) {
      for (const id of stream.viewerIds.slice(0, NATIVE_VIEWER_LIMIT)) {
        const profile = freshProfile(id);
        const url = profile && !profile.failed && profile.avatar ? profile.avatar : defaultAvatarUrl(id);
        if (url) payload.push({ id, url });
      }
    }
    const json = JSON.stringify(payload);
    if (nativeHooked && json === nativeLastPayload) return;
    let status: NativeStatus;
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
      // Locating Discord's builders takes a few seconds; check back until it is done.
      nativePolls += 1;
      void phoenix.sleep(NATIVE_POLL_MS).then(() => {
        if (nativeLib === null || nativeFailed || nativeHooked) return;
        refreshUi();
      }, () => {});
    }
  }

  /**
   * A stable colour per viewer id: hue from an FNV-1a hash of the id, fixed
   * saturation and lightness, as opaque 0xffRRGGBB.
   */
  function badgeColor(id: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < id.length; i += 1) {
      hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193);
    }
    const hue = (hash >>> 0) % 360;
    const c = (1 - Math.abs(2 * 0.56 - 1)) * 0.62;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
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
    const channel = (v: number) => Math.max(0, Math.min(255, Math.round((v + m) * 255)));
    return ((0xff << 24) | (channel(r) << 16) | (channel(g) << 8) | channel(b)) >>> 0;
  }

  /**
   * Installs Sunbird's GPUI hook (`patchView`) on the account-row panel view, once.
   * Returns null on runtimes without `patchView` (mobile, older builds) or when
   * the view cannot be located on this Discord build (non-x86-64 desktop).
   */
  function ensureAvatarPatch(): Phoenix.ViewPatchHandle | null {
    if (avatarPatch) return avatarPatch;
    if (avatarPatchFailed) return null;
    const patchView = phoenix.ui.patchView;
    if (typeof patchView !== "function") {
      avatarPatchFailed = true;
      return null;
    }
    let lastError: unknown = null;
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
      `avatar row: no hookable panel view on this build (${String(lastError)}); listing names in the panel instead`,
    );
    return null;
  }

  /**
   * Draws the row of round avatar badges under the panel, or clears it. The row is
   * the patch's `after`: `[text, icons]` pieces where icons win when the build can
   * draw SVG. Sunbird drops image URIs from patched rows, so these are SVG badges
   * coloured per viewer, not the viewers' real avatar pictures.
   */
  function refreshAvatarRow(stream: StreamInfo | null): void {
    if (nativeWanted() && nativeLib === null && !nativeFailed) ensureNative();

    // With the native library loaded it draws the row (real avatars) inside the
    // hooked panel view; the JS badge patch is then cleared.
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
      const icons: Phoenix.RenderedIcon[] = stream.viewerIds
        .slice(0, MAX_AVATAR_ICONS)
        .map((id) => ({ svg: AVATAR_BADGE_SVG, color: badgeColor(id) }));
      patch.update({ after: { text: "", icons } });
    } catch (err) {
      phoenix.log.debug(`avatar row: ${String(err)}`);
    }
  }

  function refreshUi(): void {
    const stream = displayStream();
    refreshAvatarRow(stream);
    refreshPanel(stream);
    refreshHeaderButton(stream);
  }

  function refreshHeaderButton(stream: StreamInfo | null): void {
    if (typeof headerButton.update !== "function") return;
    const count = stream ? stream.viewerIds.length : 0;
    try {
      headerButton.update({ label: count > 0 ? `Spectators (${count})` : "Spectators" });
    } catch (err) {
      phoenix.log.debug(`header button: ${String(err)}`);
    }
  }

  function refreshPanel(stream: StreamInfo | null): void {
    try {
      if (!stream || !settings.showPanel) {
        panel.update(null);
        return;
      }
      const count = stream.viewerIds.length;
      if (count === 0) {
        panel.update({ title: "Spectators \u00b7 0", subtitle: "No spectators" });
        return;
      }
      if (avatarBadgesActive()) {
        // The viewers are the round badges drawn under the panel by refreshAvatarRow.
        panel.update({ title: `Spectators \u00b7 ${count}` });
        return;
      }
      const { names, loading, unavailable } = summarize(stream);
      const listed = names.slice(0, PANEL_MAX_NAMES);
      const hidden = unavailable + (names.length - listed.length);
      const parts = listed.slice();
      if (hidden > 0) parts.push(`+${hidden} more`);
      let subtitle: string;
      if (parts.length > 0) subtitle = parts.join(", ");
      else if (loading > 0) subtitle = "Loading\u2026";
      else subtitle = "Names unavailable";
      const avatar = newestAvatar(stream);
      panel.update({
        title: `Spectators \u00b7 ${count}`,
        subtitle,
        ...(avatar ? { image: avatar } : {}),
      });
    } catch (err) {
      phoenix.log.error(`panel: ${String(err)}`);
    }
  }

  /** Opens the sheet; resolves to false when the runtime could not show it. */
  function showSheet(title: string, text: string): Promise<boolean> {
    try {
      return Promise.resolve(phoenix.ui.showSheet({ title, text })).then(
        () => true,
        (err: unknown) => {
          phoenix.log.debug(`sheet: ${String(err)}`);
          return false;
        },
      );
    } catch (err) {
      phoenix.log.debug(`sheet: ${String(err)}`);
      return Promise.resolve(false);
    }
  }

  /**
   * Shows the spectators sheet for the signed-in user's stream. `fallback`, when
   * given, receives the text to reply with if the sheet cannot be opened, and is
   * also the only output on runtimes that have no sheet. Resolution happens here
   * rather than in the caller: desktop ignores a promise returned by a command.
   */
  function openSpectatorsSheet(fallback?: (text: string) => void): void {
    const stream = displayStream();
    withProfiles(stream, 1500, () => displayStream())
      .then((current) => showSheet(sheetTitle(current), sheetText(current)).then((opened) => {
        if (!opened && fallback) fallback(replyText(current));
      }))
      .catch((err: unknown) => {
        phoenix.log.error(`sheet: ${String(err)}`);
        if (fallback) fallback(replyText(displayStream()));
      });
  }

  function replyLocally(ctx: Phoenix.UiContext, text: string): void {
    try {
      ctx.reply(text);
    } catch (err) {
      phoenix.ui.toast(text.split("\n")[0]);
    }
  }

  // ---------------------------------------------------------------------------
  // Watch notifications
  // ---------------------------------------------------------------------------

  function announce(stream: StreamInfo, viewerId: string, wait: Promise<void> | null): void {
    if (!settings.notifyOnWatch || viewerId === stream.ownerId) return;
    const ready = wait ?? Promise.resolve();
    void ready.then(() => {
      // The stream may have ended or the setting been turned off while the name loaded.
      if (!settings.notifyOnWatch || !streams.has(stream.key)) return;
      if (stream.viewerIds.indexOf(viewerId) === -1) return;
      const profile = freshProfile(viewerId);
      const name = profile && !profile.failed && profile.name ? profile.name : "Someone";
      const options: Phoenix.NotifyOptions = {
        title: name,
        body: "is now watching your screenshare",
        accent: 0xff5865f2,
        durationMs: NOTIFY_MS,
        onPress() {
          openSpectatorsSheet();
        },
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

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  phoenix.commands.register({
    name: "spectators",
    description: "Show who is watching your screenshare",
    execute(_args, ctx) {
      // Not async on purpose: desktop only reads what the call returns synchronously.
      if (!displayStream()) {
        replyLocally(ctx, NOT_STREAMING);
        return;
      }
      openSpectatorsSheet((text) => replyLocally(ctx, text));
    },
  });

  // Pick up a stream the gateway already reported before this plugin loaded, and the
  // signed-in user, if the runtime has them ready.
  refreshUi();
})();
