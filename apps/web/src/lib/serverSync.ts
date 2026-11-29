// Client-side bridge between localStorage and /api/settings.
//
// We deliberately kept the existing `usePersisted` hook and userKey()
// namespacing — every page that reads/writes settings still talks to
// localStorage, so the UI code didn't change. This module makes that
// localStorage trail mirror to the server:
//
//   - syncDown()  — after login, fetch the server blob and write each
//                   key into localStorage. Used to populate a fresh
//                   device with the user's existing settings.
//   - scheduleUp(key) — call after writing a key to localStorage. We
//                   coalesce repeated calls within DEBOUNCE_MS and ship
//                   the whole synced-keys snapshot as one PUT.
//
// SYNCED_KEYS is the allowlist of localStorage names (un-namespaced)
// that follow the user across devices. Anything outside the list stays
// local — e.g., temporary scroll positions, ephemeral cache markers.

'use client';

import { userKey } from './session';
import { META, planDown } from './settingsMerge';

// Keys (without the ns:<tenant>: prefix that userKey() adds) that ride
// the sync. Adding a new entry is the only step needed to make a new
// preference page sync — no API change.
export const SYNCED_KEYS: readonly string[] = [
  'sources.live',           // M3U source list
  'vod.progress',           // movie / episode resume positions (lib/vodProgress)
  'vod.favorites',          // My list for movies / series (lib/vodFavorites)
  'favorites',              // live channel My list (lib/favorites)
  'epg.reminders',          // guide reminders (lib/reminders)
  'search.history',         // recent searches (lib/searchHistory)
  'channels.groups',        // custom channel groups (lib/channelGroups)
  'sources.epg',            // XMLTV source URL list
  'prefs.prefetchNeighbours', // neighbour-prefetch toggle
  'prefs.parental',         // parental-controls config (legacy)
  'prefs.appearance',       // appearance / subtitle styling
  'prefs.notifications',    // notification toggles
  'prefs.streamMode',       // 'proxy' (default) or 'direct' — see streamProxy.ts
  'prefs.audioLang',        // preferred hls.js audio track
  'prefs.subtitleLang',     // preferred hls.js subtitle track ('off' disables)
  'prefs.maxQuality',       // auto | 1080 | 720 | ... | audio
  'prefs.spoilerProtection',// hide live scores in EPG / rail
  'prefs.autoHideDead',     // auto-hide channels that repeatedly fail to play
  'prefs.ratingCap',        // parental rating cap (parental page)
  'parental.profiles',      // household profile list
  'parental.blocked',       // channel block list
  'history',                // watch history
  'continueWatching',       // continue-watching shelf entries
  'recordings',             // scheduled recordings (InfoBar + /tv/catchup write this key)
  'subs.preset',            // subtitle look-and-feel preset (SubtitleControls)
];

const DEBOUNCE_MS = 1_500;

let upTimer: ReturnType<typeof setTimeout> | null = null;
let upInFlight = false;
let upPending = false;

// Snapshot localStorage into a JSON blob the server can store.
//
// We send the RAW localStorage strings rather than parsing them first.
// The old implementation called JSON.parse() per key and stored the
// parsed value on the server — that round-trip silently broke any
// reader that expected to see what its writer produced:
//
//   * usePersisted writes JSON.stringify(value), so 'direct' → '"direct"'.
//     The old snapshot parsed that to 'direct' (no quotes) and stored a
//     plain string on the server. On download we wrote 'direct' back
//     into localStorage, and usePersisted's JSON.parse('direct') threw —
//     the setting silently reverted to its default.
//
//   * Toggle writes raw '1' / '0'. JSON.parse('1') = 1, stored as a
//     number; download stringified it back to '1'. That happened to
//     round-trip but only because Toggle compares the raw character.
//
// Storing the raw string keeps both writers and both readers honest:
// the server has bytes identical to localStorage, applyToLocalStorage
// puts those bytes back, and every consumer reads exactly what its
// own writer would have produced.
function snapshot(): Record<string, unknown> {
  if (typeof window === 'undefined') return {};
  const out: Record<string, unknown> = {};
  const meta = readMeta();
  for (const key of SYNCED_KEYS) {
    try {
      const raw = localStorage.getItem(userKey(key));
      if (raw != null) out[key] = raw;
      else if (meta[key]) out[key] = null;          // deleted here → tombstone
    } catch { /* storage locked */ }
  }
  out[META] = Object.fromEntries(SYNCED_KEYS.filter((k) => meta[k]).map((k) => [k, meta[k]]));
  return out;
}

// ---- Per-key change timestamps ------------------------------------
//
// Every write to a synced key on this device records when it happened
// (sync.meta, NOT synced itself). The server keeps the same timestamps
// and both sides keep whichever change is newer — see settingsMerge.

const META_KEY = 'sync.meta';
let applying = false;            // our own writes from syncDown don't count as changes

function readMeta(): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(userKey(META_KEY)) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function hasMeta(): boolean {
  try { return localStorage.getItem(userKey(META_KEY)) !== null; } catch { return false; }
}
function writeMeta(m: Record<string, number>) {
  applying = true;
  try { localStorage.setItem(userKey(META_KEY), JSON.stringify(m)); } catch { /* ignore */ }
  finally { applying = false; }
}

/** The un-namespaced synced key a storage key refers to, if any. */
function syncedKeyOf(storageKey: string): string | null {
  const prefix = userKey('');
  if (!storageKey.startsWith(prefix)) return null;
  const k = storageKey.slice(prefix.length);
  return SYNCED_KEYS.includes(k) ? k : null;
}

let installed = false;
/**
 * Watches every localStorage write, so all screens that store a synced
 * setting are timestamped and uploaded — not only the ones that remember
 * to call scheduleUp(). Also uploads pending changes when the app goes
 * to the background or closes, and re-syncs when it comes back.
 */
export function installSyncWatcher() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  try {
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const origSet = proto.setItem;
    const origRemove = proto.removeItem;
    const touched = (storage: Storage, key: string) => {
      if (applying || storage !== window.localStorage) return;
      const k = syncedKeyOf(String(key));
      if (!k) return;
      const m = readMeta();
      m[k] = Math.max(Date.now(), (m[k] ?? 0) + 1);
      writeMeta(m);
      scheduleUp();
    };
    proto.setItem = function (this: Storage, key: string, value: string) {
      const before = this === window.localStorage ? this.getItem(key) : null;
      origSet.call(this, key, value);
      if (before !== String(value)) touched(this, key);
    };
    proto.removeItem = function (this: Storage, key: string) {
      const had = this === window.localStorage && this.getItem(key) !== null;
      origRemove.call(this, key);
      if (had) touched(this, key);
    };
  } catch { /* storage unavailable — sync stays best-effort */ }

  const flush = () => {
    if (upTimer || upPending) {
      if (upTimer) { clearTimeout(upTimer); upTimer = null; }
      upPending = false;
      void pushNow(true);
    }
  };
  window.addEventListener('pagehide', flush);
  let lastDown = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
    else if (Date.now() - lastDown > 60_000) {
      lastDown = Date.now();
      void syncDown();
    }
  });
}

// Write a settings blob back into localStorage. Reads strings verbatim
// (new format); falls back to JSON.stringify for non-strings to soak
// up legacy server data written before the snapshot-direction fix
// above. Without this fallback, a user who had synced under the old
// code would download e.g. an array as `[object Object]`.
function applyToLocalStorage(blob: Record<string, unknown>): number {
  if (typeof window === 'undefined') return 0;
  const firstRun = !hasMeta();
  const local = readMeta();
  const { apply, localNewer } = planDown(blob, local, SYNCED_KEYS, firstRun);
  const serverMeta = (blob[META] && typeof blob[META] === 'object') ? blob[META] as Record<string, number> : {};
  applying = true;
  try {
    for (const [key, value] of Object.entries(apply)) {
      try {
        if (value === null) localStorage.removeItem(userKey(key));
        else localStorage.setItem(userKey(key), value);
      } catch { /* quota / locked */ }
      if (typeof serverMeta[key] === 'number') local[key] = serverMeta[key];
    }
  } finally { applying = false; }
  writeMeta(local);                      // also marks this device as migrated
  if (localNewer || firstRun) scheduleUp();
  return Object.keys(apply).length;
}

// Gate that resolves when the boot-time syncDown finishes. Anything
// that mutates localStorage settings on mount (the M3U auto-EPG sync
// is the textbook case) awaits this — otherwise the outbound PUT can
// race the inbound GET and the GET wins, silently undoing the
// mutation. Resolves even when syncDown fails, because the consumer
// would otherwise wait forever for an anonymous / offline user.
let _initialDone = false;
let _initialResolvers: Array<() => void> = [];
export function awaitInitialSyncDown(): Promise<void> {
  if (_initialDone) return Promise.resolve();
  return new Promise<void>((resolve) => { _initialResolvers.push(resolve); });
}
function markInitialDone() {
  if (_initialDone) return;
  _initialDone = true;
  for (const r of _initialResolvers) r();
  _initialResolvers = [];
}

export async function syncDown(): Promise<{ ok: boolean; applied: number }> {
  if (typeof window === 'undefined') return { ok: false, applied: 0 };
  try {
    const r = await fetch('/api/settings', { credentials: 'include' });
    if (!r.ok) return { ok: false, applied: 0 };
    const body = await r.json() as { settings?: Record<string, unknown> };
    const blob = body.settings || {};
    const applied = applyToLocalStorage(blob);
    // Tell usePersisted hooks to re-read from localStorage. The
    // 'storage' event normally only fires cross-tab; we dispatch a
    // synthetic one so this tab's hooks also rehydrate.
    window.dispatchEvent(new Event('ns-settings-synced'));
    return { ok: true, applied };
  } catch { return { ok: false, applied: 0 }; }
  finally { markInitialDone(); }
}

// Flush the current localStorage snapshot to the server immediately,
// bypassing the debounce. Callers that imperatively rewrite
// localStorage and then navigate / reload need this — otherwise the
// debounced write loses the race against the post-reload syncDown()
// and the server overwrites the new value back to the old one.
export async function syncUpNow(): Promise<void> {
  if (upTimer) { clearTimeout(upTimer); upTimer = null; }
  await pushNow();
}

async function pushNow(keepalive = false): Promise<void> {
  if (typeof window === 'undefined') return;
  upInFlight = true;
  try {
    const body = JSON.stringify(snapshot());
    await fetch('/api/settings', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body,
      // Lets the upload finish while the page is closing (bodies up to 64 KB).
      keepalive: keepalive && body.length < 60_000,
    });
  } catch { /* ignore — the timestamps keep the local change winning; next change retries */ }
  upInFlight = false;
  if (upPending) {
    upPending = false;
    scheduleUp();
  }
}

// Mark settings dirty; the actual PUT happens after DEBOUNCE_MS of
// idle. The (rare) call to this fn during an in-flight PUT queues a
// follow-up so the user never ends with a "lost write".
export function scheduleUp() {
  if (typeof window === 'undefined') return;
  if (upInFlight) { upPending = true; return; }
  if (upTimer) clearTimeout(upTimer);
  upTimer = setTimeout(() => { upTimer = null; pushNow(); }, DEBOUNCE_MS);
}

// True when a given un-namespaced key should be mirrored to the
// server. Used by usePersisted to avoid syncing non-listed keys.
export function isSyncedKey(key: string): boolean {
  return SYNCED_KEYS.includes(key);
}
