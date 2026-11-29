'use client';

// Screen brightness and volume for the swipe gestures in the player.
//
// In the Android app the native NovaDevice plugin (apps/android) sets the
// real window brightness and the system media volume. In a browser — or
// an older APK without the plugin — brightness is simulated by dimming
// the picture and volume is the <video> element's own volume.

interface NovaDevice {
  getLevels(): Promise<{ brightness: number; volume: number }>;
  setBrightness(o: { value: number }): Promise<void>;
  setVolume(o: { value: number }): Promise<void>;
}

function nativeDevice(): NovaDevice | null {
  if (typeof window === 'undefined') return null;
  const cap = (window as unknown as {
    Capacitor?: { isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, unknown> };
  }).Capacitor;
  if (!cap?.isPluginAvailable?.('NovaDevice')) return null;
  return (cap.Plugins?.NovaDevice as NovaDevice) ?? null;
}

export const isNativeLevels = () => !!nativeDevice();

const clamp = (v: number) => Math.min(1, Math.max(0, v));

/** Current levels (0..1). Brightness 1 = normal in the browser fallback. */
export async function readLevels(video: HTMLVideoElement | null, dim: number): Promise<{ brightness: number; volume: number }> {
  const n = nativeDevice();
  if (n) {
    try {
      const l = await n.getLevels();
      return { brightness: clamp(l.brightness), volume: clamp(l.volume) };
    } catch { /* fall through */ }
  }
  return { brightness: clamp(1 - dim), volume: video ? (video.muted ? 0 : clamp(video.volume)) : 1 };
}

// Native calls are coalesced to one per animation frame.
let pending: { b?: number; v?: number } = {};
let scheduled = false;
function flush() {
  scheduled = false;
  const n = nativeDevice();
  const p = pending; pending = {};
  if (!n) return;
  if (p.b !== undefined) void n.setBrightness({ value: p.b }).catch(() => {});
  if (p.v !== undefined) void n.setVolume({ value: p.v }).catch(() => {});
}
function queue(p: { b?: number; v?: number }) {
  pending = { ...pending, ...p };
  if (!scheduled) { scheduled = true; requestAnimationFrame(flush); }
}

/** Returns the dim amount for the browser fallback (0 when native). */
export function setBrightness(value: number): number {
  const v = clamp(value);
  if (nativeDevice()) { queue({ b: Math.max(0.02, v) }); return 0; }
  return (1 - v) * 0.85;          // never fully black
}

export function setVolume(value: number, video: HTMLVideoElement | null) {
  const v = clamp(value);
  if (nativeDevice()) {
    queue({ v });
    if (video && v > 0 && video.muted) video.muted = false;
    return;
  }
  if (!video) return;
  video.volume = v;
  video.muted = v === 0;
}

/** Hand brightness back to the system (leaving the player). */
export function resetBrightness() {
  const n = nativeDevice();
  if (n) void n.setBrightness({ value: -1 }).catch(() => {});
}
