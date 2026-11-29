'use client';

/*
 * Live TV — the channel-list-first IPTV experience.
 *
 * Two viewing modes:
 *   - "browsing" (default) — rail on the left, a small preview tile on
 *      the right showing what would play.
 *   - "watching"           — player goes full-screen, rail dismissed.
 *      Esc / Back / click-on-edge returns to browsing.
 *
 * Clicking a channel ("OK" on the remote) tunes + enters watching mode
 * + starts playback. Up arrow from inside the player brings the rail
 * back so the user can keep zapping.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import TvNav from '@/components/tv/TvNav';
import { TvFocusProvider } from '@/components/tv/TvFocus';
import ChannelRail from '@/components/tv/live/ChannelRail';
import PlayerSurface from '@/components/tv/live/PlayerSurface';
import InfoBar from '@/components/tv/live/InfoBar';
import NumberZap from '@/components/tv/live/NumberZap';
import LiveScrubber from '@/components/tv/live/LiveScrubber';
import type { Channel } from '@/components/tv/live/types';
import { userKey } from '@/lib/session';
import { recordWatch } from '@/lib/watchHistory';
import { getCachedChannels, getUserSourceUrl, loadChannelsResult } from '@/lib/channelCache';
import { loadEpgIndex, hydrateChannels, getUserEpgUrl } from '@/lib/epgCache';
import { proxiedStreamUrl } from '@/lib/streamProxy';
import { buildCatchupUrl } from '@/lib/catchup';
import { maskSourceUrl } from '@/lib/maskUrl';
import { hiddenIds, onHealthChange, probeHidden, restoreAll, sweepNextBatch, scannedCount, MAX_HIDDEN_FRACTION, hideAnywayEnabled, setHideAnyway } from '@/lib/channelHealth';
import { useT } from '@/lib/i18n';
import { usePinchZoom, type LevelEvent } from '@/lib/usePinchZoom';
import { readLevels, resetBrightness, setBrightness as applyBrightness, setVolume as applyVolume } from '@/lib/playerLevels';
import './live.css';

// Fullscreen API helpers. Spec-name in modern browsers, webkit-
// prefixed on Safari (iPadOS, macOS Safari) — we try both so a
// single click works everywhere instead of failing silently on iOS.
interface FsCapableElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}
interface FsCapableDocument extends Document {
  webkitExitFullscreen?:    () => Promise<void> | void;
  webkitFullscreenElement?: Element | null;
}
function requestFullscreen(el: HTMLElement): Promise<void> {
  const node = el as FsCapableElement;
  const fn = node.requestFullscreen || node.webkitRequestFullscreen;
  if (!fn) return Promise.reject(new Error('Fullscreen API unavailable'));
  return Promise.resolve(fn.call(node));
}
function exitFullscreen(): Promise<void> {
  const doc = document as FsCapableDocument;
  const fn = doc.exitFullscreen || doc.webkitExitFullscreen;
  if (!fn) return Promise.resolve();
  return Promise.resolve(fn.call(doc));
}
function currentFullscreenElement(): Element | null {
  const doc = document as FsCapableDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

// How often the rolling playlist sweep fires. Each tick covers ~108
// channels across nine small batch requests, so a 1,500-channel
// playlist completes a pass in about fourteen minutes and a dead
// channel drops out after two.
const SWEEP_INTERVAL_MS = 60_000;

type LoadState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; count: number; sourceTitle: string }
  | { kind: 'mock' }
  | { kind: 'error'; message: string; url: string };

// Defensive: callers should send `?start=` in milliseconds, but a
// historical bug used to ship the value in seconds. Anything that looks
// like a unix-second timestamp (year 2001 – year 2099 worth of seconds,
// 10-digit range) gets multiplied by 1000 so the downstream catch-up
// builder doesn't divide twice and land in 1970. Real ms values are at
// least 13 digits (~1e12) and stay untouched.
function normaliseEpoch(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // 1_000_000_000 sec = 2001-09-09, 4_000_000_000 sec = 2096. Outside
  // that range we assume it's already milliseconds (or junk we leave
  // for the date constructor to reject).
  if (raw >= 1_000_000_000 && raw < 10_000_000_000) return raw * 1000;
  return raw;
}

export default function LivePage() {
  // All state starts in the server-rendered "empty" shape so hydration
  // matches the prerendered HTML byte-for-byte (reading the session
  // cache / URL inside useState initializers caused React #418 on every
  // warm-cache visit — React then re-renders the whole page from
  // scratch, which is SLOWER than hydrating cleanly). A useLayoutEffect
  // below swaps in the cached playlist + deep-link params before the
  // first paint, so the user never sees the empty state flash.
  // `allChannels` is the playlist as parsed. `channels` is what the UI
  // works with: the same list minus channels the dead-channel detector
  // has hidden. Every index in this page (activeIdx, tune(), the rail's
  // keyboard navigation, the ?ch= deeplink lookup) addresses the
  // FILTERED list, so deriving it here keeps all of that consistent
  // without touching the index arithmetic.
  const [allChannels, setChannels] = useState<Channel[]>([]);
  const [hiddenHealth, setHiddenHealth] = useState<Set<string>>(() => new Set());
  // Starts false so nothing can be hidden in the frame before the
  // stored preference is read.
  const [autoHideDead, setAutoHideDead] = useState(false);
  const [hideAnyway, setHideAnywayState] = useState(false);
  useEffect(() => {
    try {
      // Default OFF. It shipped on and did not earn that: it hid
      // channels that broadcast, and its own faults were hard to tell
      // apart from a failing playlist. It stays available for anyone who
      // switches it on deliberately, and only an explicit '1' does that.
      // With it off the background sweep does not run at all, so there
      // is no probe traffic to the provider either.
      setAutoHideDead(localStorage.getItem(userKey('prefs.autoHideDead')) === '1');
    } catch { /* ignore */ }
    setHiddenHealth(hiddenIds());
    return onHealthChange(() => setHiddenHealth(hiddenIds()));
  }, []);
  const channels = useMemo(() => {
    if (!autoHideDead || hiddenHealth.size === 0) return allChannels;
    // Circuit breaker. If the verdicts want to hide most of the
    // playlist, the likelier explanation is a fault on our side than a
    // subscription that stopped working, so none of them are applied.
    if (!hideAnyway && hiddenHealth.size > allChannels.length * MAX_HIDDEN_FRACTION) return allChannels;
    return allChannels.filter((c) => !hiddenHealth.has(c.id));
  }, [allChannels, hiddenHealth, autoHideDead, hideAnyway]);
  const breakerTripped =
    autoHideDead && !hideAnyway && allChannels.length > 0 &&
    hiddenHealth.size > allChannels.length * MAX_HIDDEN_FRACTION;
  const hiddenCount = allChannels.length - channels.length;
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [scanned, setScanned] = useState(0);
  useEffect(() => {
    setScanned(scannedCount());
    setHideAnywayState(hideAnywayEnabled());
  }, []);

  const probeTargets = useMemo(
    () => allChannels.map((c) => ({
      id: c.id,
      streamUrl: c.streamUrl || '',
      httpUserAgent: c.httpUserAgent,
      httpReferrer: c.httpReferrer,
    })),
    [allChannels],
  );

  // Re-probe hidden channels in the background so ones that recover
  // come back on their own. Cooldown-gated inside probeHidden, and it
  // only ever touches channels that are already hidden.
  useEffect(() => {
    if (!autoHideDead || probeTargets.length === 0) return;
    let cancelled = false;
    (async () => {
      const r = await probeHidden(probeTargets);
      if (!cancelled && r.restored > 0) setHiddenHealth(hiddenIds());
    })();
    return () => { cancelled = true; };
  }, [probeTargets, autoHideDead]);

  // Rolling proactive sweep: verify the next slice of the playlist every
  // minute so dead channels are found without the user opening them
  // first. A slice rather than the whole list, because each request is
  // bounded by the platform's subrequest budget — see sweepNextBatch.
  const sweepBusyRef = useRef(false);
  useEffect(() => {
    if (!autoHideDead || probeTargets.length === 0) return;
    let cancelled = false;

    async function runSweep() {
      if (cancelled || sweepBusyRef.current) return;
      // Background tabs get their timers throttled anyway, and there is
      // no reason to spend a phone's data on a screen nobody is looking
      // at.
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      // While watching, keep going but at a third of the rate. Stopping
      // outright meant that anyone who left a channel playing — which is
      // the normal way to use this — got no scanning at all, which is
      // most of why it looked like nothing happened on its own. These
      // are short manifest and range requests at concurrency four, not
      // sustained streams, so a reduced rate stays clear of the
      // connection caps IPTV panels enforce.
      const rounds = watchingRef.current ? 1 : undefined;
      sweepBusyRef.current = true;
      try {
        const r = await sweepNextBatch(probeTargets, rounds ? { rounds } : undefined);
        if (!cancelled) {
          setHiddenHealth(hiddenIds());
          setScanned(scannedCount());
          if (r.discarded && r.checked === 0) {
            console.warn('[sweep] tick recorded nothing — every batch was discarded');
          }
        }
      } finally {
        sweepBusyRef.current = false;
      }
    }

    const iv = setInterval(runSweep, SWEEP_INTERVAL_MS);
    // Give the playlist a moment to settle before the first batch so the
    // sweep never competes with the initial channel + EPG load.
    const kickoff = setTimeout(runSweep, 4_000);
    return () => { cancelled = true; clearInterval(iv); clearTimeout(kickoff); };
  }, [probeTargets, autoHideDead]);
  const [activeIdx, setActiveIdx] = useState(0);

  // A channel disappearing (it just crossed the failure threshold, or
  // the user re-enabled hiding) can leave activeIdx past the end of the
  // shorter list. Pull it back so `active` never goes undefined under a
  // playing session.
  useEffect(() => {
    if (channels.length > 0 && activeIdx >= channels.length) {
      setActiveIdx(channels.length - 1);
    }
  }, [channels.length, activeIdx]);

  const [infoVisible, setInfoVisible] = useState(true);
  const [watching, setWatching] = useState(false);
  // Tracks whether the layout effect found a warm cache — the network
  // refresh effect uses it to decide between "background refresh" and
  // "first load with a visible loading state".
  const hydratedFromCacheRef = useRef(false);
  // Ref to the player overlay so we can put it into OS-level
  // fullscreen via the Fullscreen API. The overlay always covers
  // the viewport via CSS too; requesting fullscreen on top lets the
  // user use their actual screen real estate (no browser chrome).
  const overlayRef = useRef<HTMLDivElement | null>(null);
  // Which candidate timeshift URL the player is currently attached to.
  // Surfaces in the catch-up diagnostic panel so users can copy the
  // exact URL into a browser when their panel doesn't honour the
  // first format we tried.
  const [activeCatchupUrl, setActiveCatchupUrl] = useState<
    { idx: number; total: number; url: string } | null
  >(null);
  // Catch-up mode. When set, the active channel plays from this past
  // timestamp instead of the live edge. Cleared when the user clicks
  // "Return to live" or picks a different channel from the rail.
  const [catchupMs, setCatchupMs] = useState<number>(0);
  // Optimistic preview of the pending seek target during a ← / → skip
  // burst. The actual catchupMs only updates after the LiveScrubber
  // debounce; this preview keeps the InfoBar's progress slider tracking
  // every keystroke immediately. Null when no scrub is in progress.
  const [previewMs, setPreviewMs] = useState<number | null>(null);
  // Duration hint passed in the deeplink (?dur=X minutes). The live
  // page can't know past-programme durations from active.now (which
  // only covers the current live programme), so the catchup page bakes
  // the real EPG duration into the URL. Used as the Flussonic segment
  // length when the programme lookup below doesn't match.
  const [catchupDurMin, setCatchupDurMin] = useState(0);
  const [catchupError, setCatchupError] = useState<string | null>(null);
  const [load, setLoad] = useState<LoadState>({ kind: 'idle' });
  // EPG state: idle | loading (banner says "loading guide") | ready | none
  // (user hasn't configured an XMLTV source). Drives the small status
  // text shown below the now/next line in the preview meta strip.
  const [epgState, setEpgState] = useState<'idle' | 'loading' | 'ready' | 'none'>('none');

  // Pre-paint hydration: pull the cached playlist + URL deep-link
  // params into state BEFORE the first client paint. Layout effects run
  // after hydration completes but before the browser paints, so this is
  // both hydration-safe (server HTML matched the empty initial state)
  // and flash-free (the user never sees the empty state).
  useLayoutEffect(() => {
    const cached = getCachedChannels();
    const params = new URLSearchParams(window.location.search);
    const want    = params.get('ch');
    const startMs = normaliseEpoch(Number(params.get('start')) || 0);
    const durMin  = Number(params.get('dur')) || 0;
    // ?preview=1 means "tune this channel but stay in the small
    // preview" — Search uses this so a click on a result doesn't
    // hijack the user into fullscreen.
    const preview = params.get('preview') === '1';

    if (startMs > 0) setCatchupMs(startMs);
    if (durMin  > 0) setCatchupDurMin(durMin);
    if (getUserEpgUrl()) setEpgState('idle');

    if (cached && cached.length > 0) {
      hydratedFromCacheRef.current = true;
      setChannels(cached);
      setLoad({ kind: 'ready', count: cached.length, sourceTitle: getUserSourceUrl()?.title || 'My playlist' });
      if (want) {
        // activeIdx addresses the FILTERED list, so resolve the
        // deeplink against the same filtering the render applies.
        const hid = hiddenIds();
        const idx = cached.filter((c) => !hid.has(c.id))
                          .findIndex((c) => String(c.number) === want);
        if (idx >= 0) {
          setActiveIdx(idx);
          if (!preview) setWatching(true);
        }
      }
    }
  }, []);

  const active = channels[activeIdx];

  // Pinch-to-zoom on the fullscreen picture: pinch to zoom up to 5x,
  // drag to pan, double-tap to toggle, and pinch-in at 1x to leave
  // fullscreen. See lib/usePinchZoom for the gesture details.
  // Swipe up / down: left half = brightness, right half = volume.
  const [level, setLevel] = useState<{ kind: 'brightness' | 'volume'; value: number } | null>(null);
  const [dim, setDim] = useState(0);              // browser fallback for brightness
  const dimRef = useRef(0);
  const levelBase = useRef(0);
  const levelHide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playerVideo = () => overlayRef.current?.querySelector<HTMLVideoElement>('.player-surface video') ?? null;
  const onLevel = useCallback((e: LevelEvent) => {
    const kind = e.side === 'left' ? 'brightness' : 'volume';
    if (e.phase === 'start') {
      if (levelHide.current) { clearTimeout(levelHide.current); levelHide.current = null; }
      // Synchronous best guess first; the native value refines it.
      const v = playerVideo();
      levelBase.current = kind === 'brightness' ? 1 - dimRef.current / 0.85 : (v ? (v.muted ? 0 : v.volume) : 1);
      setLevel({ kind, value: levelBase.current });
      void readLevels(v, dimRef.current / 0.85).then((l) => {
        levelBase.current = kind === 'brightness' ? l.brightness : l.volume;
      });
      return;
    }
    if (e.phase === 'move') {
      const value = Math.min(1, Math.max(0, levelBase.current + e.delta));
      if (kind === 'brightness') { const d = applyBrightness(value); dimRef.current = d; setDim(d); }
      else applyVolume(value, playerVideo());
      setLevel({ kind, value });
      return;
    }
    levelHide.current = setTimeout(() => setLevel(null), 700);
  }, []);
  // Leaving the player hands brightness back to the system.
  useEffect(() => {
    if (watching) return;
    resetBrightness();
    dimRef.current = 0; setDim(0); setLevel(null);
  }, [watching]);

  const zoom = usePinchZoom(overlayRef, {
    enabled: watching,
    getTarget: () => overlayRef.current?.querySelector<HTMLElement>('.player-surface video') ?? null,
    onPinchClose: () => setWatching(false),
    resetKey: `${active?.id ?? ''}|${catchupMs}`,
    onLevel,
  });

  // Derive the channel object the player actually plays. When we're
  // in catch-up mode AND the channel's playlist entry declares
  // catchup-source / catchup="...", we swap its live URL for the
  // expanded catch-up URL. If the channel doesn't support it, we
  // surface a friendly explanation in the meta strip and just play
  // the live edge.
  // The build attempt is kept separate from `playable` so its `reason`
  // survives. buildCatchupUrl writes a specific explanation for every
  // failure ("playlist doesn't declare a catch-up archive", "unknown
  // catch-up kind: …") and that string used to be dropped on the floor
  // here, leaving a past-programme deeplink to silently play the live
  // edge with nothing on screen to say why.
  const catchupAttempt = useMemo(() => {
    if (!active || !catchupMs) return null;
    const programme = active.now && active.now.start.getTime() <= catchupMs && active.now.stop.getTime() > catchupMs
      ? active.now
      : active.next1 && active.next1.start.getTime() <= catchupMs && active.next1.stop.getTime() > catchupMs
      ? active.next1
      : undefined;
    // For past programmes active.now never matches, so fall back to the
    // duration baked into the deeplink URL (?dur=). Default 60 min is
    // the last resort for scrubber seeks where no URL hint is available.
    const durationMin = programme
      ? Math.max(1, Math.round((programme.stop.getTime() - programme.start.getTime()) / 60_000))
      : (catchupDurMin > 0 ? catchupDurMin : 60);
    const built = buildCatchupUrl({
      channel: {
        id: active.id, number: active.number, name: active.name,
        logoUrl: active.logoUrl, category: active.category,
        streamUrl: active.streamUrl || '',
        tvgId: active.tvgId,
        catchupKind: active.catchupKind,
        catchupSource: active.catchupSource,
        catchupDays: active.catchupDays,
        catchupCorrection: active.catchupCorrection,
      },
      startMs: catchupMs,
      durationMin,
      catchupId: programme?.catchupId,
    });
    return built;
  }, [active, catchupMs, catchupDurMin]);

  const playable: Channel | undefined = useMemo(() => {
    if (!active) return undefined;
    // No archive URL → fall through to the live edge; the banner
    // below explains why.
    if (!catchupAttempt?.url) return active;
    return { ...active, streamUrl: catchupAttempt.url, streamUrlAlts: catchupAttempt.fallbacks };
  }, [active, catchupAttempt]);

  // When the catchup builder can't produce a real archive URL (no
  // catchup attributes, unrecognised provider shape) we silently fall
  // back to live instead of staring at an error modal. The user
  // experience is "the past programme didn't open — we're showing
  // live now" rather than a wall of red.
  useEffect(() => {
    if (!active || !catchupMs) return;
    if (catchupAttempt?.url) {
      setCatchupError(null);          // a real catchup URL was built
      return;
    }
    // No archive URL → drop the catch-up request so the player binds
    // to the live edge, but keep the reason so the banner can say what
    // happened instead of silently switching to live.
    setCatchupError(
      catchupAttempt?.reason
        ?? "Catch-up isn't available for this channel — playing live instead.",
    );
    setCatchupMs(0);
  }, [active, catchupMs, catchupAttempt]);

  // A new channel (or an explicit return-to-live) clears the notice.
  useEffect(() => { setCatchupError(null); }, [activeIdx]);

  useEffect(() => {
    let cancelled = false;
    async function run() {
      const src = getUserSourceUrl();
      if (!src) { if (!cancelled) setLoad({ kind: 'mock' }); return; }

      // If we already hydrated from cache we still kick a background
      // refresh, but we don't show a loading state — the user keeps
      // seeing their channels the whole time.
      const wasHydrated = hydratedFromCacheRef.current;
      if (!wasHydrated) setLoad({ kind: 'loading' });

      const result = await loadChannelsResult();
      if (cancelled) return;
      if (result.error || result.channels.length === 0) {
        // If we had a cached snapshot, keep showing it — only surface
        // the error to users who had nothing.
        if (!wasHydrated) {
          setLoad({
            kind: 'error',
            message: result.error || 'No channels found in playlist.',
            url: src.url,
          });
        }
        return;
      }
      setChannels(result.channels);

      // Deep-link from /tv/search or Continue Watching. Search opts
      // into preview-only mode via &preview=1; every other caller
      // jumps straight into fullscreen because they came from a
      // "play this now" affordance (Continue Watching, catch-up
      // programme card, recordings).
      const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
      const want        = params?.get('ch') ?? null;
      const preview     = params?.get('preview') === '1';
      const startMsUrl  = Number(params?.get('start')) || 0;
      const durMinUrl   = Number(params?.get('dur'))   || 0;
      if (want) {
        const hid = hiddenIds();
        const idx = result.channels.filter((c) => !hid.has(c.id))
                                   .findIndex((c) => String(c.number) === want);
        if (idx >= 0) {
          setActiveIdx(idx);
          // Belt-and-suspenders: also set catchupMs/durMin here in case
          // the useEffect above ran before hydration completed (SSR path).
          if (startMsUrl > 0) setCatchupMs(startMsUrl);
          if (durMinUrl  > 0) setCatchupDurMin(durMinUrl);
          if (!preview) setWatching(true);
        }
      }
      setLoad({ kind: 'ready', count: result.channels.length, sourceTitle: src.title });

      // Now that channels are on screen, kick off EPG hydration in
      // the background. Channels appear instantly; programme titles
      // pop in a few seconds later (or never, if no EPG source is
      // configured). We deliberately don't block the rail on this.
      if (getUserEpgUrl()) {
        setEpgState('loading');
        const idx = await loadEpgIndex();
        if (cancelled) return;
        if (idx && idx.byId.size > 0) {
          setChannels((cur) => hydrateChannels(cur, idx));
          setEpgState('ready');
        } else {
          setEpgState('none');
        }
      }
    }
    run();
    return () => { cancelled = true; };
    // hydratedFromCacheRef is set by the layout effect, which runs first.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mirror the watching state to the browser's Fullscreen API so that
  // "⛶ Fullscreen" actually fills the user's display (no tabs, no
  // dock, no menu bar) instead of just covering the viewport. We have
  // to do this in a useEffect rather than the click handler because
  // the overlay isn't in the DOM until React renders it — modern
  // browsers still grant the request because the user-activation
  // token from the click survives a tick or two of microtask work.
  useEffect(() => {
    const el = overlayRef.current;
    if (watching && el) {
      if (currentFullscreenElement() !== el) {
        requestFullscreen(el).catch(() => { /* user / policy denial */ });
      }
    } else if (!watching && currentFullscreenElement()) {
      exitFullscreen().catch(() => { /* already exiting */ });
    }
  }, [watching]);

  // Flag <html> while the fullscreen player is up so page chrome that
  // lives outside this route (the phone tab bar, z-index 100) can get
  // out of the way. The Fullscreen API normally hides it for us, but
  // the request is denied on a deep link (no user gesture) and iPhone
  // Safari has no element fullscreen at all — in both cases the tab
  // bar used to sit on top of the info bar's buttons.
  useEffect(() => {
    if (!watching) return;
    document.documentElement.classList.add('ns-player-open');
    return () => document.documentElement.classList.remove('ns-player-open');
  }, [watching]);

  // The browser's Esc-to-leave-fullscreen path bypasses React, so we
  // listen for the change event and bring our own state back in
  // sync. Without this, pressing Esc once would shrink the player
  // out of fullscreen but leave watching=true, and the next click
  // would jam — we'd be requesting fullscreen again from a stale
  // overlay state.
  useEffect(() => {
    function onFsChange() {
      if (!currentFullscreenElement() && watching) setWatching(false);
    }
    document.addEventListener('fullscreenchange',       onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange',       onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, [watching]);

  // Rotation on phones (YouTube-style):
  //   * Turning the phone sideways opens the player ONLY for a channel the
  //     user chose — a search result opened in the preview, or the channel
  //     they were watching when they turned back to portrait. Rotating on
  //     the channel list with nothing chosen does nothing (it used to start
  //     whatever channel happened to be highlighted, usually the first).
  //   * If the player was opened by rotating, turning back to portrait
  //     returns to the channel list. A player opened by a tap stays open
  //     in portrait (closing it on portrait is what made a tapped channel
  //     slam shut); the user leaves with ×.
  // Listeners attach once and read live values through refs.
  const watchingRef = useRef(watching);
  const hasChannelRef = useRef(!!active);
  const chosenRef = useRef(false);          // may rotation open the player?
  const byRotationRef = useRef(false);      // current player opened by rotating
  const exitingByRotationRef = useRef(false);
  useEffect(() => { hasChannelRef.current = !!active; }, [active]);
  useEffect(() => {
    if (!watching && watchingRef.current) {
      // Left the player: by rotating back → rotating again may reopen it;
      // with × / back / pinch → the choice is over.
      chosenRef.current = exitingByRotationRef.current;
      exitingByRotationRef.current = false;
      byRotationRef.current = false;
    }
    watchingRef.current = watching;
  }, [watching]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    // A deep link to the preview (Search → result) is a choice.
    if (new URLSearchParams(window.location.search).get('preview') === '1') chosenRef.current = true;
    // Phone = small SHORT side, whichever way the phone was held at load.
    if (Math.min(window.screen.width, window.screen.height) > 819) return;

    const isLandscape = () =>
      screen.orientation?.type ? screen.orientation.type.startsWith('landscape') : window.innerWidth > window.innerHeight;
    let last = isLandscape();
    function onRotate() {
      const land = isLandscape();
      if (land === last) return;            // both events fire for one turn
      last = land;
      if (land) {
        if (!watchingRef.current && hasChannelRef.current && chosenRef.current) {
          byRotationRef.current = true;
          setWatching(true);
        }
      } else if (watchingRef.current && byRotationRef.current) {
        exitingByRotationRef.current = true;
        setWatching(false);
      }
    }

    const screenOrient = screen.orientation as ScreenOrientation | undefined;
    screenOrient?.addEventListener?.('change', onRotate);
    window.addEventListener('orientationchange', onRotate);
    return () => {
      screenOrient?.removeEventListener?.('change', onRotate);
      window.removeEventListener('orientationchange', onRotate);
    };
  }, []);

  // The 5-second auto-hide window is re-armed imperatively on every
  // activity tick (mouse move, click, key press inside the player
  // overlay). We used to drive this via a useEffect with `activityTick`
  // in the deps, but on the SECOND showing the cleanup+effect cycle
  // could lose the timer when the mousemove batched with the previous
  // hide — the bar then stayed visible forever. Managing the timer
  // through a ref sidesteps all of that.
  const lastActivityRef = useRef(0);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armHide = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => setInfoVisible(false), 5000);
  }, []);
  const wakeInfoBar = useCallback(() => {
    const now = Date.now();
    // Throttle to once every 250 ms so a moving mouse doesn't churn.
    if (now - lastActivityRef.current < 250) return;
    lastActivityRef.current = now;
    setInfoVisible(true);
    armHide();
  }, [armHide]);

  // Pinch-to-fullscreen gesture. While in the preview tile, spreading
  // two fingers apart (pinch-out) jumps the player into fullscreen;
  // pinching them together inside the fullscreen overlay drops back to
  // browsing. This is the gesture users expect from Twitch / YouTube /
  // native iOS video, and gives us a parallel to the rotate-into-
  // fullscreen behaviour for users who don't want to rotate.
  //
  // We compute the touch-pair distance on touchstart, compare it to the
  // running distance on touchmove, and trigger when it crosses a 60 px
  // threshold. The ref pattern (no state) keeps the handler cheap and
  // re-render-free.
  const pinchRef = useRef<{ start: number; fired: boolean }>({ start: 0, fired: false });
  const pinchDist = (touches: React.TouchList): number => {
    const a = touches[0], b = touches[1];
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  };
  const onPinchStart = useCallback((e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      pinchRef.current = { start: pinchDist(e.touches), fired: false };
    }
  }, []);
  const onPinchMove = useCallback((e: React.TouchEvent) => {
    if (e.touches.length !== 2 || pinchRef.current.start === 0 || pinchRef.current.fired) return;
    const delta = pinchDist(e.touches) - pinchRef.current.start;
    const THRESHOLD = 60; // pixels of separation change
    if (delta > THRESHOLD && !watching) {
      // Pinch-out in preview → fullscreen. (Inside fullscreen the
      // pinch is owned by usePinchZoom instead.)
      pinchRef.current.fired = true;
      setWatching(true);
      e.preventDefault();
    }
  }, [watching]);
  const onPinchEnd = useCallback(() => {
    pinchRef.current = { start: 0, fired: false };
  }, []);

  // Arm the hide on first mount (bar starts visible) and on every
  // channel change (tune() sets visible=true and we want a fresh 5 s).
  useEffect(() => {
    if (!infoVisible) {
      if (hideTimerRef.current) { clearTimeout(hideTimerRef.current); hideTimerRef.current = null; }
      return;
    }
    armHide();
    return () => {
      if (hideTimerRef.current) { clearTimeout(hideTimerRef.current); hideTimerRef.current = null; }
    };
  }, [infoVisible, activeIdx, armHide]);

  // Channel prefetch — warm the HLS manifest of the channels above and
  // below the current one so the next zap is closer to instant. Opt-in
  // via /tv/account/preferences (defaults on).
  useEffect(() => {
    let prefetchOn = true;
    try {
      const raw = localStorage.getItem(userKey('prefs.prefetchNeighbours'));
      if (raw === '0') prefetchOn = false;
    } catch { /* ignore */ }
    if (!prefetchOn) return;

    // Map over the channels, not bare URLs, so the prefetch warms the
    // SAME request the player will make — including the playlist's
    // declared User-Agent. (Passing proxiedStreamUrl to .map directly
    // also handed it the array index as its options argument.)
    const neighbours = [activeIdx - 1, activeIdx + 1]
      .filter((i) => i >= 0 && i < channels.length)
      .map((i) => channels[i])
      .filter((c): c is Channel => !!c && typeof c.streamUrl === 'string' && /\.m3u8(\?|$)/i.test(c.streamUrl))
      .map((c) => proxiedStreamUrl(c.streamUrl ?? '', {
        userAgent: c.httpUserAgent,
        referrer:  c.httpReferrer,
      }));

    const controllers = neighbours.map((url) => {
      const ac = new AbortController();
      // We fire-and-forget — the goal is for the browser to hold the
      // DNS + TLS + first segments warm. We deliberately don't await
      // the response.
      fetch(url, { signal: ac.signal, mode: 'no-cors', cache: 'force-cache' as RequestCache }).catch(() => {});
      return ac;
    });
    return () => { controllers.forEach((c) => c.abort()); };
  }, [activeIdx, channels]);

  // Record the active channel into watch history. We count "watched"
  // only after a 4-second dwell so the user doesn't churn history by
  // zapping through the rail.
  useEffect(() => {
    const ch = channels[activeIdx];
    if (!ch || !watching) return;
    const started = Date.now();
    const dwell = setTimeout(() => {
      recordWatch({ id: ch.id, number: ch.number, name: ch.name, logoUrl: ch.logoUrl }, 0);
    }, 4000);
    return () => {
      clearTimeout(dwell);
      // On unmount / channel change after dwell crossed, add elapsed
      // duration to the existing entry.
      const elapsed = Date.now() - started;
      if (elapsed > 4000) recordWatch({ id: ch.id, number: ch.number, name: ch.name, logoUrl: ch.logoUrl }, elapsed);
    };
  }, [activeIdx, watching, channels]);

  // Tuning behaviour. Clicking / pressing OK on a channel selects it AND
  // enters watching mode so the player goes full-screen and starts
  // playback. Pressing Up while watching brings the rail back so the
  // user can switch channels without losing what they're on (player keeps
  // playing in the background).
  const tune = useCallback(
    (idx: number, opts?: { enterWatching?: boolean; keepCatchup?: boolean }) => {
      if (idx < 0 || idx >= channels.length) return;
      setActiveIdx(idx);
      setInfoVisible(true);
      // Switching channel exits catch-up mode — the previous timestamp
      // doesn't make sense on a different schedule.
      if (!opts?.keepCatchup) setCatchupMs(0);
      if (opts?.enterWatching) setWatching(true);
    },
    [channels.length],
  );

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'PageUp')   tune(activeIdx - 1, { enterWatching: watching });
      if (e.key === 'PageDown') tune(activeIdx + 1, { enterWatching: watching });
      if (e.key === 'i' || e.key === 'Info') setInfoVisible((v) => !v);
      if ((e.key === 'Escape' || e.key === 'GoBack') && watching) {
        setWatching(false);
      }
      // ArrowUp used to exit watching mode, but that fought the
      // scrubber: a remote user pressing ↑ to nudge volume was
      // bouncing back to the channel list. Esc / Back is the
      // explicit way out now.
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeIdx, tune, watching]);

  const tuneByNumber = useCallback(
    (num: number) => {
      const i = channels.findIndex((c) => c.number === num);
      if (i >= 0) tune(i, { enterWatching: true });
    },
    [channels, tune],
  );

  const { t } = useT();
  const layout = useMemo(() => 'live-layout' + (watching ? ' watching' : ''), [watching]);
  return (
    <TvFocusProvider>
      <div className={layout}>
        {!watching && <TvNav />}

        {!watching && load.kind === 'loading' && (
          <div className="live-status">{t('live.loadingPlaylist')}</div>
        )}
        {!watching && load.kind === 'ready' && (
          <div className="live-status live-status-ok">
            {load.sourceTitle} · {t('live.channelsLoaded').replace('{count}', String(load.count))}
          </div>
        )}
        {!watching && load.kind === 'mock' && (
          <div className="live-empty">
            <div className="live-empty-card">
              <div className="live-empty-icon">📺</div>
              <h2 className="live-empty-title">{t('live.empty.title')}</h2>
              <p className="live-empty-sub">{t('live.empty.sub')}</p>
              <div className="live-empty-actions">
                <Link href="/tv/account/sources" className="tv-btn tv-btn-primary">
                  {t('live.empty.cta')}
                </Link>
                <Link href="/tv/account/help" className="tv-btn">
                  {t('live.empty.help')}
                </Link>
              </div>
            </div>
          </div>
        )}
        {!watching && load.kind === 'error' && (
          <PlaylistErrorBanner
            message={load.message}
            url={load.url}
            onRetry={async () => {
              setLoad({ kind: 'loading' });
              const fresh = await loadChannelsResult();
              if (fresh.error || fresh.channels.length === 0) {
                setLoad({
                  kind: 'error',
                  message: fresh.error || 'No channels found in playlist.',
                  url: load.url,
                });
              } else {
                setChannels(fresh.channels);
                setLoad({
                  kind: 'ready',
                  count: fresh.channels.length,
                  sourceTitle: getUserSourceUrl()?.title || 'My playlist',
                });
              }
            }}
          />
        )}

        {(hiddenCount > 0 || breakerTripped || (autoHideDead && allChannels.length > 0)) && (
          <div className="live-hidden-note" role="status">
              <span>
                {breakerTripped
                  ? `Almost nothing in this playlist responded (${hiddenHealth.size.toLocaleString()} of ${allChannels.length.toLocaleString()} failed), so nothing is being hidden — that pattern usually means the fault is ours or the whole source is down, not that every channel died.`
                  : hiddenCount > 0
                    ? (hiddenCount === 1
                        ? '1 channel hidden — it could not play.'
                        : `${hiddenCount} channels hidden — they could not play.`)
                    : 'Checking channels in the background.'}
                {/* Always shown while scanning is on, including at zero.
                    Hiding the counter until it moved made a scan that
                    was not running look identical to one that was. */}
                {autoHideDead && allChannels.length > 0 && (
                  <span style={{ opacity: 0.65 }}>
                    {scanned >= allChannels.length
                      ? ` Checked all ${allChannels.length.toLocaleString()}.`
                      : ` Checked ${Math.min(scanned, allChannels.length).toLocaleString()} of ${allChannels.length.toLocaleString()}.`}
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={async () => {
                  setRecheckBusy(true);
                  await probeHidden(probeTargets, { force: true });
                  setHiddenHealth(hiddenIds());
                  setRecheckBusy(false);
                }}
                disabled={recheckBusy}
              >
                {recheckBusy ? 'Checking…' : 'Recheck now'}
              </button>
              {breakerTripped && (
                <button
                  type="button"
                  onClick={() => { setHideAnyway(true); setHideAnywayState(true); }}
                  title="You can see your own list; hide them despite the warning."
                >
                  Hide them anyway
                </button>
              )}
              {hideAnyway && (
                <button
                  type="button"
                  onClick={() => { setHideAnyway(false); setHideAnywayState(false); }}
                >
                  Stop hiding
                </button>
              )}
              <button
                type="button"
                onClick={() => { restoreAll(); setHiddenHealth(new Set()); }}
              >
                Show all
              </button>
            </div>
          )}
        <div className="live-body" style={channels.length === 0 ? { display: 'none' } : undefined}>
          <ChannelRail
            channels={channels}
            activeIdx={activeIdx}
            // Arrow keys / remote: just browse — preview updates, no
            // fullscreen. Click on a card: enter watching mode straight
            // away. On phones the preview tile sits below the grid
            // (off-screen), so a click without entering watching looks
            // like nothing happened.
            onTune={(i) => tune(i)}
            onPlay={(i) => tune(i, { enterWatching: true })}
          />
          {!watching && (
            <div className="live-preview">
              <div
                className="live-preview-player"
                onTouchStart={onPinchStart}
                onTouchMove={onPinchMove}
                onTouchEnd={onPinchEnd}
                onTouchCancel={onPinchEnd}
              >
                {playable ? (
                  <PlayerSurface
                    channel={playable}
                    autoPlay
                    healthChannelId={catchupMs ? undefined : active?.id}
                    onCandidateChange={(info) => setActiveCatchupUrl(info)}
                  />
                ) : (
                  <div className="live-preview-empty">
                    <div style={{ fontSize: 32 }}>📺</div>
                    <div>Pick a channel from the list to start watching.</div>
                  </div>
                )}
                {(catchupMs > 0 || catchupError) && (
                  <CatchupBanner
                    startMs={catchupMs}
                    error={catchupError}
                    onReturnLive={() => { setCatchupMs(0); setCatchupError(null); }}
                    diagnostic={activeCatchupUrl}
                  />
                )}
              </div>
              {active && (
                <div className="live-preview-meta">
                  {active.logoUrl && (
                    <div className="live-preview-meta-logo">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={active.logoUrl} alt="" />
                    </div>
                  )}
                  <div className="live-preview-meta-text">
                    <div className="live-preview-meta-name">
                      #{active.number} · {active.name}
                    </div>
                    <div className="live-preview-meta-schedule">
                      {active.now ? (
                        <div className="live-preview-meta-row">
                          <span className="live-preview-meta-eyebrow">{t('live.now')}</span>
                          <span className="live-preview-meta-title">{active.now.title}</span>
                          <span className="live-preview-meta-time">
                            {fmtHM(active.now.start)}–{fmtHM(active.now.stop)}
                          </span>
                        </div>
                      ) : (
                        <div className="live-preview-meta-row">
                          <span className="live-preview-meta-eyebrow">{t('live.now')}</span>
                          {epgState === 'loading' ? (
                            <span className="live-preview-meta-empty">{t('live.loadingGuide')}</span>
                          ) : epgState === 'none' ? (
                            <Link
                              href="/tv/account/sources?tab=epg"
                              className="live-preview-meta-empty live-preview-meta-link"
                            >
                              {t('live.addGuide')}
                            </Link>
                          ) : (
                            <span className="live-preview-meta-empty">{t('live.noProgramme')}</span>
                          )}
                        </div>
                      )}
                      {active.next1 && (
                        <div className="live-preview-meta-row">
                          <span className="live-preview-meta-eyebrow next">{t('live.next')}</span>
                          <span className="live-preview-meta-title">{active.next1.title}</span>
                          <span className="live-preview-meta-time">{fmtHM(active.next1.start)}</span>
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    className="live-preview-fs"
                    onClick={() => setWatching(true)}
                    title={t('live.fullscreen')}
                  >
                    ⛶  {t('live.fullscreen')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {watching && (
          <div
            ref={overlayRef}
            className="live-player-overlay"
            onMouseMove={wakeInfoBar}
            onClick={wakeInfoBar}
            onKeyDown={wakeInfoBar}
          >
            <PlayerSurface
              channel={playable}
              autoPlay
              startUnmuted
              healthChannelId={catchupMs ? undefined : active?.id}
              onCandidateChange={(info) => setActiveCatchupUrl(info)}
            />
            {(catchupMs > 0 || catchupError) && (
              <CatchupBanner
                startMs={catchupMs}
                error={catchupError}
                onReturnLive={() => { setCatchupMs(0); setCatchupError(null); }}
                fullscreen
                diagnostic={activeCatchupUrl}
              />
            )}
            {active && !catchupError && (
              <LiveScrubber
                catchupMs={catchupMs}
                maxRewindDays={active.catchupDays ?? 7}
                onSeek={(ms) => { setCatchupMs(ms); setPreviewMs(null); }}
                onReturnLive={() => { setCatchupMs(0); setPreviewMs(null); }}
                onPreview={(ms) => setPreviewMs(ms)}
                active={watching}
                infoBarVisible={infoVisible}
              />
            )}
            {dim > 0 && <div className="live-dim" style={{ opacity: dim }} aria-hidden="true" />}
            {level && (
              <div className={`live-level live-level-${level.kind}`} role="status" aria-label={`${t(level.kind === 'brightness' ? 'live.brightness' : 'live.volume')} ${Math.round(level.value * 100)}%`}>
                <span className="live-level-icon" aria-hidden="true">
                  {level.kind === 'brightness' ? (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
                  ) : level.value === 0 ? (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6M17 9l6 6"/></svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>
                  )}
                </span>
                <span className="live-level-track"><span className="live-level-fill" style={{ height: `${Math.round(level.value * 100)}%` }} /></span>
                <span className="live-level-pct">{Math.round(level.value * 100)}</span>
              </div>
            )}
            <button
              className="live-close"
              onClick={() => setWatching(false)}
              title="Back to channel list (Esc)"
              aria-label="Close player"
            >×</button>
            <InfoBar
              channel={active}
              visible={infoVisible}
              onDismiss={() => setInfoVisible(false)}
              onTune={(i) => tune(i, { enterWatching: true })}
              activeIdx={activeIdx}
              channels={channels}
              inCatchup={catchupMs > 0}
              playheadMs={previewMs ?? (catchupMs > 0 ? catchupMs : Date.now())}
              onReturnLive={() => setCatchupMs(0)}
              onRestartProgramme={() => {
                if (active?.now) setCatchupMs(active.now.start.getTime());
              }}
            />
          </div>
        )}

        <NumberZap onCommit={tuneByNumber} />
      </div>
    </TvFocusProvider>
  );
}

// Floating banner shown over the player when we're in catch-up mode.
// Two distinct UIs:
//   - error    → big, centred, blocking-looking card that explains
//                exactly why the past programme isn't playing and
//                lays out the options. We commit to making this
//                unmissable because falling through to the live edge
//                silently is what tripped users up before.
//   - success  → small pill at the top showing the replay timestamp
//                and a one-tap Return-to-live shortcut.
function CatchupBanner({
  startMs,
  error,
  onReturnLive,
  fullscreen,
  diagnostic,
}: {
  startMs: number;
  error: string | null;
  onReturnLive: () => void;
  fullscreen?: boolean;
  diagnostic?: { idx: number; total: number; url: string } | null;
}) {
  const when = new Date(startMs);
  const label =
    `${String(when.getDate()).padStart(2, '0')}/${String(when.getMonth() + 1).padStart(2, '0')} ` +
    `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;


  return (
    <>
      <div
        role="status"
        style={{
          position: 'absolute',
          top: fullscreen ? 16 : 10,
          left:  fullscreen ? '50%' : 10,
          right: fullscreen ? 'auto' : 10,
          transform: fullscreen ? 'translateX(-50%)' : undefined,
          zIndex: 4,
          display: 'flex', alignItems: 'center', gap: 12,
          padding: '8px 14px',
          background: 'rgba(0, 0, 0, 0.65)',
          border: '1px solid rgba(255,255,255,0.15)',
          borderRadius: 999,
          color: '#fff',
          fontSize: 13,
          backdropFilter: 'blur(8px)',
        }}
      >
        {/* Two modes. With an error we are NOT replaying — the archive
            URL couldn't be built and playback fell back to the live
            edge — so showing "Replaying from …" would be a lie. The
            `error` prop used to be accepted here and never rendered,
            which is why buildCatchupUrl's explanations never reached
            anyone. */}
        <span style={{ fontWeight: 700 }}>{error ? '⚠' : '⏪'}</span>
        <span style={{ maxWidth: 480, lineHeight: 1.35 }}>
          {error ?? `Replaying from ${label}`}
        </span>
        <button
          onClick={onReturnLive}
          style={{
            background: 'var(--ns-accent, #FF3B6E)', color: 'var(--ns-accent-text-on, #fff)',
            border: 0, borderRadius: 999,
            padding: '6px 14px', fontWeight: 700, fontSize: 12,
            cursor: 'pointer',
          }}
        >
          {/* In error mode playback already fell back to live, so
              "Return to live" would offer something that has already
              happened. The button just dismisses the notice. */}
          {error ? 'Dismiss' : '▶ Return to live'}
        </button>
      </div>
      {/* Diagnostic panel: shows the exact timeshift URL the player is
          currently attached to. Lets users copy + paste the URL into
          a browser to verify what their panel responds with — the
          fastest path to understanding "why does this jump to live?"
          when the URL format isn't right for their provider. */}
      {diagnostic && (
        <div
          style={{
            position: 'absolute',
            top: fullscreen ? 72 : 60,
            left:  fullscreen ? '50%' : 10,
            right: fullscreen ? 'auto' : 10,
            transform: fullscreen ? 'translateX(-50%)' : undefined,
            maxWidth: fullscreen ? 720 : 'unset',
            zIndex: 4,
            padding: '8px 12px',
            background: 'rgba(0, 0, 0, 0.7)',
            border: '1px solid rgba(255,255,255,0.1)',
            borderRadius: 10,
            color: '#E9EBF1',
            fontSize: 11,
            lineHeight: 1.4,
            backdropFilter: 'blur(8px)',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
            <span style={{
              padding: '2px 6px', borderRadius: 4,
              background: 'rgba(255, 59, 110, 0.2)', color: '#FF6B7B',
              fontWeight: 700, fontSize: 10, letterSpacing: 0.5,
            }}>
              Format {diagnostic.idx + 1} of {diagnostic.total}
            </span>
            <button
              type="button"
              onClick={() => { navigator.clipboard?.writeText(diagnostic.url).catch(() => {}); }}
              style={{
                padding: '2px 8px', borderRadius: 4,
                background: 'rgba(255,255,255,0.08)', color: '#E9EBF1',
                border: '1px solid rgba(255,255,255,0.12)',
                fontSize: 10, fontWeight: 600, cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >Copy URL</button>
          </div>
          <div style={{ wordBreak: 'break-all', color: '#B7BEC9' }}>{maskSourceUrl(diagnostic.url)}</div>
        </div>
      )}
    </>
  );
}

// Inline error card shown above the channel rail when /api/m3u failed.
//
// Designed to be unmissable AND debuggable:
//   - the technical message wraps on multiple lines so long error
//     strings don't get truncated by viewport width
//   - the URL we tried is rendered as a monospace code block so the
//     user can spot a typo at a glance
//   - "Try again" runs the fetch in place without a navigation, which
//     is the right call when the upstream is intermittent
//   - "Copy details" puts everything (URL + message) on the clipboard
//     for the user to send us in a support ticket or paste back here
//   - a small build-id chip lets us tell, just from a screenshot,
//     whether the user is on the current deploy or a stale CDN copy
function PlaylistErrorBanner({
  message,
  url,
  onRetry,
}: {
  message: string;
  url: string;
  onRetry: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [busy,   setBusy]   = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(`URL: ${url}\nError: ${message}\nBuild: ${BUILD_ID}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* clipboard blocked / unsupported */ }
  }

  async function retry() {
    setBusy(true);
    try { await onRetry(); } finally { setBusy(false); }
  }

  return (
    <div
      role="alert"
      style={{
        margin: '10px 14px',
        padding: '14px 16px',
        borderRadius: 12,
        background: 'rgba(255,107,123,0.08)',
        border: '1px solid rgba(255,107,123,0.30)',
        color: 'var(--ns-danger, #FF6B7B)',
        fontSize: 13,
        lineHeight: 1.55,
      }}
    >
      <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 6 }}>
        We couldn&apos;t load your playlist.
      </div>
      <div style={{ color: 'var(--ns-text, #E6E8EE)', marginBottom: 8 }}>
        {message}
      </div>
      <div style={{ marginBottom: 12 }}>
        <span style={{ color: 'var(--ns-text-faint, #8B92A3)' }}>URL attempted:</span>{' '}
        <code style={{
          fontFamily: 'ui-monospace, SFMono-Regular, monospace',
          fontSize: 12,
          color: 'var(--ns-text-muted, #B7BEC9)',
          background: 'rgba(255,255,255,0.04)',
          padding: '2px 6px',
          borderRadius: 4,
          wordBreak: 'break-all',
        }}>{url || '(none)'}</code>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          onClick={retry}
          disabled={busy}
          className="ac-btn ac-btn-sm"
          style={{ opacity: busy ? 0.7 : 1 }}
        >
          {busy ? 'Retrying…' : 'Try again'}
        </button>
        <Link href="/tv/account/sources" className="ac-btn ac-btn-sm">
          Edit URL
        </Link>
        <button onClick={copy} className="ac-btn ac-btn-sm">
          {copied ? 'Copied ✓' : 'Copy details'}
        </button>
        <span style={{
          marginInlineStart: 'auto',
          fontSize: 10,
          color: 'var(--ns-text-faint, #8B92A3)',
          fontFamily: 'ui-monospace, SFMono-Regular, monospace',
        }}>build {BUILD_ID}</span>
      </div>
    </div>
  );
}

// Short build identifier baked at compile time. Used in the error card
// so a screenshot tells us whether the user is on the latest deploy or
// hitting a stale CDN copy.
const BUILD_ID = (process.env.NEXT_PUBLIC_BUILD_ID || process.env.CF_PAGES_COMMIT_SHA || 'dev').slice(0, 7);

function fmtHM(d: Date) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
