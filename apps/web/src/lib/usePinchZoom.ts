'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

/*
 * Touch gestures for the fullscreen player.
 *
 *   - pinch out          STRETCH: the picture is stretched to every edge
 *                        of the screen (object-fit: fill — no zoom, no
 *                        crop, no black bars)
 *   - pinch in           back to the whole picture (object-fit: contain);
 *                        pinching in again closes the player
 *   - double-tap         toggle whole picture <-> stretch
 *   - vertical swipe     left half = brightness, right half = volume —
 *                        reported via onLevel
 *   - ctrl + wheel       trackpad pinch on laptops
 *
 * The stretch choice is remembered on the device and re-applied when
 * the <video> remounts (channel change) or reports its size.
 *
 * Listeners are attached natively with { passive: false } — React's
 * synthetic touchmove is passive, so preventDefault there cannot stop
 * the browser / WebView from starting its own page zoom mid-gesture.
 */

const DOUBLE_TAP_MS = 300;
const TAP_SLOP_PX = 12;
/** Finger-distance ratio that switches mode during a pinch. */
const STRETCH_RATIO = 1.12;
const FIT_RATIO = 0.9;
/** Pinching in this far while already showing the whole picture closes the player. */
const CLOSE_RATIO = 0.72;
/** Swipe distance (fraction of the screen height) for a 0 → 100 % change. */
const LEVEL_SPAN = 0.7;
/** Swipes that start this close to the top / bottom belong to the system (notification shade, home bar). */
const EDGE_GUARD = 0.07;
const STRETCH_KEY = 'ns.player.stretch';

export interface LevelEvent { side: 'left' | 'right'; phase: 'start' | 'move' | 'end'; delta: number }

interface Options {
  /** Gestures are only live while this is true (i.e. in fullscreen). */
  enabled: boolean;
  /** The <video>. Resolved lazily — it can remount. */
  getTarget: () => HTMLElement | null;
  /** Called when the user pinches in while the whole picture is shown. */
  onPinchClose?: () => void;
  /** Changing this value (e.g. the channel id) re-applies the mode to the new element. */
  resetKey?: unknown;
  /** Vertical one-finger swipe; `delta` = change since the start as a fraction of the screen height (up = +). */
  onLevel?: (e: LevelEvent) => void;
}

function readPref(): boolean {
  try { return localStorage.getItem(STRETCH_KEY) === '1'; } catch { return false; }
}
function writePref(on: boolean) {
  try { localStorage.setItem(STRETCH_KEY, on ? '1' : '0'); } catch { /* storage unavailable */ }
}

/** Touches that begin on a control must stay taps / drags for it. */
function onControl(target: EventTarget | null): boolean {
  return !!(target as Element | null)?.closest?.(
    'button, a, input, select, textarea, [role="slider"], [data-no-zoom]',
  );
}

export function usePinchZoom(
  containerRef: RefObject<HTMLElement | null>,
  { enabled, getTarget, onPinchClose, resetKey, onLevel }: Options,
): { stretched: boolean; reset: () => void } {
  const stretch = useRef(false);
  const [stretched, setStretched] = useState(false);
  const getTargetRef = useRef(getTarget);
  const closeRef = useRef(onPinchClose);
  const levelRef = useRef(onLevel);
  getTargetRef.current = getTarget;
  closeRef.current = onPinchClose;
  levelRef.current = onLevel;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => { stretch.current = readPref(); }, []);

  // Write the mode onto the element (no React render per change).
  const paint = useCallback(() => {
    const el = getTargetRef.current();
    if (el) {
      el.style.objectFit = stretch.current && enabledRef.current ? 'fill' : 'contain';
      el.style.transform = '';
    }
    const on = stretch.current && enabledRef.current;
    setStretched((p) => (p === on ? p : on));
  }, []);

  const setMode = useCallback((on: boolean) => {
    stretch.current = on;
    writePref(on);
    paint();
  }, [paint]);

  const reset = useCallback(() => setMode(false), [setMode]);

  // New channel / entering or leaving fullscreen.
  useEffect(() => { paint(); }, [resetKey, enabled, paint]);

  useEffect(() => {
    const box = containerRef.current;
    if (!enabled || !box) return;

    type Gesture =
      | { kind: 'pinch'; dist: number; startStretch: boolean; ratio: number }
      | { kind: 'drag'; x: number; y: number; moved: boolean }
      | { kind: 'level'; side: 'left' | 'right'; y: number; h: number }
      | null;
    let g: Gesture = null;
    let lastTap = { t: 0, x: 0, y: 0 };
    // The first tap of a double-tap still reaches the player as a click
    // and toggles play / pause. Remember the state from before it so
    // the double-tap can put playback back the way it was.
    let pausedBeforeTap: boolean | null = null;
    const video = () => {
      const el = getTargetRef.current();
      return el instanceof HTMLVideoElement ? el : null;
    };
    const dist = (e: TouchEvent) => {
      const a = e.touches[0], b = e.touches[1];
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
    };
    const endLevel = () => {
      if (g?.kind === 'level') levelRef.current?.({ side: g.side, phase: 'end', delta: 0 });
    };

    const onStart = (e: TouchEvent) => {
      endLevel();
      if (e.touches.length === 2) {
        g = { kind: 'pinch', dist: dist(e), startStretch: stretch.current, ratio: 1 };
        e.preventDefault();
      } else if (e.touches.length === 1 && !onControl(e.target)) {
        const t = e.touches[0];
        g = { kind: 'drag', x: t.clientX, y: t.clientY, moved: false };
      } else {
        g = null;
      }
    };

    const onMove = (e: TouchEvent) => {
      if (!g) return;
      if (g.kind === 'pinch' && e.touches.length === 2) {
        e.preventDefault();
        g.ratio = dist(e) / g.dist;
        // Switch as soon as the fingers have clearly opened / closed.
        if (g.ratio > STRETCH_RATIO && !stretch.current) setMode(true);
        else if (g.ratio < FIT_RATIO && stretch.current) setMode(false);
      } else if (g.kind === 'level' && e.touches.length === 1) {
        e.preventDefault();
        levelRef.current?.({ side: g.side, phase: 'move', delta: (g.y - e.touches[0].clientY) / (g.h * LEVEL_SPAN) });
      } else if (g.kind === 'drag' && e.touches.length === 1) {
        const t = e.touches[0];
        const dx = t.clientX - g.x, dy = t.clientY - g.y;
        if (!g.moved && Math.hypot(dx, dy) > TAP_SLOP_PX) {
          g.moved = true;
          const r = box.getBoundingClientRect();
          const fromTop = (g.y - r.top) / r.height;
          if (levelRef.current && Math.abs(dy) > Math.abs(dx) * 1.3
              && fromTop > EDGE_GUARD && fromTop < 1 - EDGE_GUARD) {
            const side = g.x - r.left < r.width / 2 ? 'left' : 'right';
            g = { kind: 'level', side, y: g.y, h: r.height };
            e.preventDefault();
            levelRef.current({ side, phase: 'start', delta: 0 });
            levelRef.current({ side, phase: 'move', delta: (g.y - t.clientY) / (g.h * LEVEL_SPAN) });
          }
        }
      }
    };

    const onEnd = (e: TouchEvent) => {
      const done = g;
      if (!done) return;
      if (done.kind === 'level') {
        if (e.touches.length > 0) return;
        g = null;
        e.preventDefault();                       // a swipe is not a tap
        lastTap = { t: 0, x: 0, y: 0 };
        levelRef.current?.({ side: done.side, phase: 'end', delta: 0 });
        return;
      }
      if (done.kind === 'pinch') {
        g = null;
        if (!done.startStretch && done.ratio < CLOSE_RATIO) closeRef.current?.();
        e.preventDefault();                       // no synthetic click after a pinch
        lastTap = { t: 0, x: 0, y: 0 };
        return;
      }
      if (e.touches.length > 0) return;
      g = null;
      if (done.moved) { lastTap = { t: 0, x: 0, y: 0 }; return; }
      // A clean tap — is it the second of a double-tap?
      const t = e.changedTouches[0];
      const now = Date.now();
      const isDouble =
        now - lastTap.t < DOUBLE_TAP_MS &&
        Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 40;
      if (isDouble) {
        e.preventDefault();
        lastTap = { t: 0, x: 0, y: 0 };
        const v = video();
        if (v && pausedBeforeTap !== null && v.paused !== pausedBeforeTap) {
          if (pausedBeforeTap) v.pause();
          else v.play().catch(() => { /* autoplay policy — leave paused */ });
        }
        setMode(!stretch.current);
      } else {
        lastTap = { t: now, x: t.clientX, y: t.clientY };
        pausedBeforeTap = video()?.paused ?? null;
      }
    };

    const onCancel = () => { endLevel(); g = null; };

    // Trackpad pinch arrives as ctrl+wheel; also swallows the browser's
    // own page zoom while the pointer is over the player.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (e.deltaY < -2 && !stretch.current) setMode(true);
      else if (e.deltaY > 2 && stretch.current) setMode(false);
    };

    // A remounted / resized <video> gets the current mode again. Media
    // events don't bubble, so listen in the capture phase.
    const onMedia = (e: Event) => { if (e.target instanceof HTMLVideoElement) paint(); };

    box.addEventListener('touchstart', onStart, { passive: false });
    box.addEventListener('touchmove', onMove, { passive: false });
    box.addEventListener('touchend', onEnd, { passive: false });
    box.addEventListener('touchcancel', onCancel);
    box.addEventListener('wheel', onWheel, { passive: false });
    box.addEventListener('loadedmetadata', onMedia, true);
    box.addEventListener('loadstart', onMedia, true);
    return () => {
      box.removeEventListener('touchstart', onStart);
      box.removeEventListener('touchmove', onMove);
      box.removeEventListener('touchend', onEnd);
      box.removeEventListener('touchcancel', onCancel);
      box.removeEventListener('wheel', onWheel);
      box.removeEventListener('loadedmetadata', onMedia, true);
      box.removeEventListener('loadstart', onMedia, true);
    };
  }, [enabled, containerRef, setMode, paint]);

  return { stretched, reset };
}
