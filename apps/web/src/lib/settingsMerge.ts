// Per-key "newest change wins" merge for the synced settings blob.
//
// Blob shape: { [key]: rawLocalStorageString, __meta: { [key]: epochMs } }.
// A key whose meta exists but whose value is missing (or null) was
// deleted at that time (tombstone).
//
// Why: the blob used to be replaced wholesale on every PUT and applied
// wholesale on every boot. A device with an old copy (a TV left open,
// an upload that never happened because the app closed, a refused PUT)
// would put the old playlist back on every other device. With
// timestamps per key, an older change can never replace a newer one.

export const META = '__meta';

export type Blob = Record<string, unknown> & { [META]?: Record<string, number> };

export function metaOf(b: Blob | null | undefined): Record<string, number> {
  const m = b?.[META];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(m)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
}

/**
 * Server side: fold an uploaded blob into the stored one.
 * Uploads without __meta come from clients older than this change; they
 * may only fill keys the server has no timestamp for, so a stale app
 * still running somewhere cannot undo newer changes.
 */
export function mergeIncoming(stored: Blob | null, incoming: Blob): Blob {
  const out: Blob = { ...(stored || {}) };
  const sMeta = metaOf(stored);
  const iMeta = metaOf(incoming);
  const legacy = !incoming[META];
  const meta: Record<string, number> = { ...sMeta };
  const keys = new Set([...Object.keys(incoming), ...Object.keys(iMeta)]);
  keys.delete(META);
  for (const k of keys) {
    if (legacy) {
      if (sMeta[k]) continue;
      if (k in incoming) out[k] = incoming[k];
      continue;
    }
    const inTs = iMeta[k] ?? 0;
    const curTs = sMeta[k] ?? 0;
    if (inTs < curTs) continue;
    if (inTs === curTs && curTs !== 0) continue;           // same change already stored
    const v = incoming[k];
    if (v === null || v === undefined) delete out[k]; else out[k] = v;
    if (inTs) meta[k] = inTs;
  }
  out[META] = meta;
  return out;
}

/**
 * Client side: decide, per key, whether the server copy or the local
 * copy is newer. Returns the keys to write locally (value null = remove)
 * and whether the device holds newer changes that must be uploaded.
 * A device that has never recorded timestamps (first run of this code)
 * takes the server copy, as before.
 */
export function planDown(
  server: Blob,
  localMeta: Record<string, number>,
  allowed: readonly string[],
  firstRun: boolean,
): { apply: Record<string, string | null>; localNewer: boolean } {
  const sMeta = metaOf(server);
  const apply: Record<string, string | null> = {};
  let localNewer = false;
  for (const k of allowed) {
    const sTs = sMeta[k] ?? 0;
    const lTs = localMeta[k] ?? 0;
    const has = k in server && server[k] !== null && server[k] !== undefined;
    if (!has && !sTs) { if (lTs) localNewer = true; continue; }   // server knows nothing about it
    if (firstRun || sTs > lTs) {
      if (has) {
        const v = server[k];
        apply[k] = typeof v === 'string' ? v : JSON.stringify(v);
      } else apply[k] = null;                                     // deleted elsewhere
    } else if (lTs > sTs) localNewer = true;
  }
  return { apply, localNewer };
}
