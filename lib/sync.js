/**
 * Cross-device synchronization:
 * 1. Idempotent lossless bidirectional state merger (CRDT LWW for blocks/locks,
 *    re-indexed tagDict, recency-weighted song/artist/profile merge)
 * 2. Zero-permission compact sync codes via neri.zlib + Base64 (`NPAS2:...`)
 * 3. Optional GitHub Gist cloud sync via `https://api.github.com/gists`
 */

import {
  MAX_RECENT_PLAYED,
  MOOD_KEYS,
  SCHEMA_VERSION,
  SYNC_CFG_KEY,
  SYNC_CODE_PREFIX,
  SYNC_GIST_FILENAME,
} from './constants.js'
import { decodeTags, internTags } from './features.js'
import { createEmptyProfile, createEmptyState, migrateState, pruneState } from './storage.js'

const GIST_API_BASE = 'https://api.github.com/gists'

/**
 * Produce a clean, credential-free snapshot of state suitable for sync export.
 * @param {any} state
 */
export function exportSyncPayload(state) {
  const clean = migrateState(state)
  pruneState(clean)
  return {
    v: SCHEMA_VERSION,
    bootstrapped: clean.bootstrapped,
    updatedAt: clean.updatedAt,
    tagDict: [...clean.tagDict],
    songs: clean.songs,
    artists: clean.artists,
    profile: clean.profile,
    buckets: clean.buckets,
    recent: clean.recent,
    moodLock: clean.moodLock,
    moodLockClearedAt: clean.moodLockClearedAt,
    blocked: clean.blocked,
  }
}

/**
 * Merge two profile vectors proportionally by weight (idempotent when identical).
 */
function mergeProfile(a, b) {
  const wa = Math.max(0, Number(a?.weight) || 0)
  const wb = Math.max(0, Number(b?.weight) || 0)
  if (wa === 0 && wb === 0) return createEmptyProfile()
  if (wa === 0) return { ...createEmptyProfile(), ...b, moods: [...b.moods], tags: { ...b.tags } }
  if (wb === 0) return { ...createEmptyProfile(), ...a, moods: [...a.moods], tags: { ...a.tags } }

  const out = createEmptyProfile()
  const totalW = wa + wb
  const ra = wa / totalW
  const rb = wb / totalW

  for (let i = 0; i < MOOD_KEYS.length; i += 1) {
    out.moods[i] = Number((a.moods[i] * ra + b.moods[i] * rb).toFixed(4))
  }

  const allTags = new Set([...Object.keys(a.tags ?? {}), ...Object.keys(b.tags ?? {})])
  for (const tag of allTags) {
    const val = (a.tags?.[tag] ?? 0) * ra + (b.tags?.[tag] ?? 0) * rb
    if (Math.abs(val) > 0.005) out.tags[tag] = Number(val.toFixed(4))
  }

  const ca = Math.max(0, Number(a.coordWeight) || 0)
  const cb = Math.max(0, Number(b.coordWeight) || 0)
  if (ca + cb > 0) {
    out.energy = Number(((a.energy * ca + b.energy * cb) / (ca + cb)).toFixed(4))
    out.brightness = Number(((a.brightness * ca + b.brightness * cb) / (ca + cb)).toFixed(4))
    out.coordWeight = Number(Math.max(ca, cb).toFixed(3))
  }

  const ba = Math.max(0, Number(a.bpmWeight) || 0)
  const bb = Math.max(0, Number(b.bpmWeight) || 0)
  if (ba + bb > 0) {
    out.bpm = Number(((a.bpm * ba + b.bpm * bb) / (ba + bb)).toFixed(2))
    out.bpmWeight = Number(Math.max(ba, bb).toFixed(3))
  }

  out.weight = Number(Math.max(wa, wb).toFixed(3))
  return out
}

function mergeBlockMap(a = {}, b = {}) {
  const out = {}
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const ea = a[key]
    const eb = b[key]
    if (!ea) out[key] = { ...eb }
    else if (!eb) out[key] = { ...ea }
    else out[key] = (eb.ts ?? 0) > (ea.ts ?? 0) ? { ...eb } : { ...ea }
  }
  return out
}

function hasAnalysis(entry) {
  return Boolean(entry && ((Array.isArray(entry.m) && entry.m.length > 0) || (Array.isArray(entry.t) && entry.t.length > 0) || entry.bpm))
}

/**
 * Lossless, idempotent bidirectional merge of local and remote states.
 *
 * @param {any} localRaw
 * @param {any} remoteRaw
 * @param {number} [now]
 */
export function mergeStates(localRaw, remoteRaw, now = Date.now()) {
  const local = migrateState(localRaw, now)
  const remote = migrateState(remoteRaw, now)
  const merged = createEmptyState(now)

  merged.bootstrapped = local.bootstrapped || remote.bootstrapped
  merged.updatedAt = Math.max(local.updatedAt ?? 0, remote.updatedAt ?? 0, now)

  // 1. Merge songs & rebuild unified tagDict
  const allSongKeys = new Set([...Object.keys(local.songs), ...Object.keys(remote.songs)])
  for (const key of allSongKeys) {
    const a = local.songs[key]
    const b = remote.songs[key]
    if (!a || !b) {
      const only = a ?? b
      const src = a ? local : remote
      const copy = { ...only }
      if (Array.isArray(only.t) && only.t.length > 0) {
        copy.t = internTags(merged, decodeTags(src, only.t))
      }
      merged.songs[key] = copy
      continue
    }

    const aTs = a.ts ?? 0
    const bTs = b.ts ?? 0
    const newer = bTs > aTs ? b : a
    const older = bTs > aTs ? a : b
    const newerState = bTs > aTs ? remote : local
    const olderState = bTs > aTs ? local : remote

    const out = { ts: Math.max(aTs, bTs) }
    out.a = newer.a || older.a

    // Prefer whichever side has audio.analysis (or newer if both do)
    const analysisSrc = hasAnalysis(newer) ? { entry: newer, state: newerState } : hasAnalysis(older) ? { entry: older, state: olderState } : null
    if (analysisSrc) {
      if (analysisSrc.entry.e !== undefined) out.e = analysisSrc.entry.e
      if (analysisSrc.entry.b !== undefined) out.b = analysisSrc.entry.b
      if (analysisSrc.entry.bpm !== undefined) out.bpm = analysisSrc.entry.bpm
      if (Array.isArray(analysisSrc.entry.m) && analysisSrc.entry.m.length > 0) out.m = [...analysisSrc.entry.m]
      // Combine tags from both sides so partial platform/local tags aren't lost
      const combinedTags = [
        ...decodeTags(newerState, newer.t),
        ...decodeTags(olderState, older.t),
      ]
      if (combinedTags.length > 0) out.t = internTags(merged, combinedTags)
    }

    if (newer.p !== undefined && older.p !== undefined) {
      out.p = Number((newer.p * 0.65 + older.p * 0.35).toFixed(4))
    } else if (newer.p !== undefined) {
      out.p = newer.p
    } else if (older.p !== undefined) {
      out.p = older.p
    }

    const cp = Math.max(a.cp ?? 0, b.cp ?? 0)
    const sk = Math.max(a.sk ?? 0, b.sk ?? 0)
    const lp = Math.max(a.lp ?? 0, b.lp ?? 0)
    if (cp > 0) out.cp = cp
    if (sk > 0) out.sk = sk
    if (lp > 0) out.lp = lp

    const aHasFav = a.fav === 1 || a.fav === 0
    const bHasFav = b.fav === 1 || b.fav === 0
    const aFavTs = Number.isFinite(a.fts) ? a.fts : (aHasFav ? (a.ts ?? 0) : -1)
    const bFavTs = Number.isFinite(b.fts) ? b.fts : (bHasFav ? (b.ts ?? 0) : -1)
    if (aHasFav || bHasFav) {
      const favWinner = bFavTs > aFavTs ? b : a
      out.fav = favWinner.fav
      const maxFts = Math.max(Number.isFinite(a.fts) ? a.fts : 0, Number.isFinite(b.fts) ? b.fts : 0)
      if (maxFts > 0) out.fts = maxFts
    }

    merged.songs[key] = out
  }

  // 2. Merge artist affinities
  const allArtists = new Set([...Object.keys(local.artists), ...Object.keys(remote.artists)])
  for (const artist of allArtists) {
    const a = local.artists[artist]
    const b = remote.artists[artist]
    if (!a) merged.artists[artist] = { ...b }
    else if (!b) merged.artists[artist] = { ...a }
    else {
      const newer = (b.ts ?? 0) > (a.ts ?? 0) ? b : a
      const older = (b.ts ?? 0) > (a.ts ?? 0) ? a : b
      merged.artists[artist] = {
        s: Number((newer.s * 0.65 + older.s * 0.35).toFixed(4)),
        n: Math.max(a.n ?? 0, b.n ?? 0),
        ts: Math.max(a.ts ?? 0, b.ts ?? 0),
      }
    }
  }

  // 3. Merge long-term profile & time-of-day buckets
  merged.profile = mergeProfile(local.profile, remote.profile)
  const allBuckets = new Set([...Object.keys(local.buckets), ...Object.keys(remote.buckets)])
  for (const bucket of allBuckets) {
    merged.buckets[bucket] = mergeProfile(local.buckets[bucket], remote.buckets[bucket])
  }

  // 4. Merge recent plays (deduplicated by songKey + timestamp)
  const recentMap = new Map()
  for (const item of [...local.recent, ...remote.recent]) {
    if (!item || !item.k) continue
    const dedupeKey = `${item.k}@${item.t}`
    if (!recentMap.has(dedupeKey)) recentMap.set(dedupeKey, { ...item })
  }
  merged.recent = [...recentMap.values()]
    .sort((x, y) => (x.t ?? 0) - (y.t ?? 0))
    .slice(-MAX_RECENT_PLAYED)

  // Keep local active session intact (sessions are device-local context)
  merged.session = {
    events: [...local.session.events],
    updatedAt: local.session.updatedAt,
  }

  // 5. Merge moodLock with clear-tombstone LWW & CRDT LWW blocked tags/artists
  const localLockTs = local.moodLock?.updatedAt ?? 0
  const localClearTs = local.moodLockClearedAt ?? 0
  const localEff = localClearTs >= localLockTs
    ? { lock: null, ts: localClearTs }
    : { lock: local.moodLock, ts: localLockTs }

  const remoteLockTs = remote.moodLock?.updatedAt ?? 0
  const remoteClearTs = remote.moodLockClearedAt ?? 0
  const remoteEff = remoteClearTs >= remoteLockTs
    ? { lock: null, ts: remoteClearTs }
    : { lock: remote.moodLock, ts: remoteLockTs }

  merged.moodLock = remoteEff.ts > localEff.ts ? remoteEff.lock : localEff.lock
  merged.moodLockClearedAt = Math.max(localClearTs, remoteClearTs)

  merged.blocked = {
    tags: mergeBlockMap(local.blocked?.tags, remote.blocked?.tags),
    artists: mergeBlockMap(local.blocked?.artists, remote.blocked?.artists),
  }

  return pruneState(merged)
}

/**
 * Encode state into a compact, clipboard-friendly `NPAS2:...` sync code.
 * @param {any} state
 * @param {{ deflate(data: Uint8Array): Uint8Array, toBase64(data: Uint8Array): string }} codec
 */
export function encodeSyncCode(state, codec) {
  const json = JSON.stringify(exportSyncPayload(state))
  const rawBytes = new TextEncoder().encode(json)
  const compressed = codec.deflate(rawBytes)
  return SYNC_CODE_PREFIX + codec.toBase64(compressed)
}

/**
 * Decode a `NPAS2:...` sync code (or raw JSON fallback) into a validated v2 state.
 * @param {string} input
 * @param {{ inflate(data: Uint8Array): Uint8Array, fromBase64(text: string): Uint8Array }} codec
 */
export function decodeSyncCode(input, codec) {
  const trimmed = String(input ?? '').trim()
  if (!trimmed) throw new Error('EMPTY_SYNC_CODE')

  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || !parsed.songs) throw new Error('INVALID_SYNC_PAYLOAD')
    return migrateState(parsed)
  }

  if (!trimmed.startsWith(SYNC_CODE_PREFIX)) {
    throw new Error('INVALID_SYNC_PREFIX')
  }

  const payloadB64 = trimmed.slice(SYNC_CODE_PREFIX.length).replace(/\s+/g, '')
  const compressed = codec.fromBase64(payloadB64)
  const rawBytes = codec.inflate(compressed)
  const json = new TextDecoder().decode(rawBytes)
  const parsed = JSON.parse(json)
  if (!parsed || typeof parsed !== 'object' || !parsed.songs) {
    throw new Error('INVALID_SYNC_PAYLOAD')
  }
  return migrateState(parsed)
}

/**
 * Default NeriPlayer runtime codec built on zero-permission neri.zlib & neri.bytes.
 */
export function createNeriCodec(zlibApi, bytesApi) {
  return {
    deflate: (u8) => zlibApi.deflate(u8),
    inflate: (u8) => zlibApi.inflate(u8),
    toBase64: (u8) => bytesApi.toString(u8, 'base64'),
    fromBase64: (str) => bytesApi.from(str, 'base64'),
  }
}

// ---- Local Sync Config (kept strictly separate from synced state) ----

export function defaultSyncConfig() {
  return {
    token: '',
    gistId: '',
    autoSync: false,
    lastSyncAt: 0,
    lastStatus: '',
  }
}

export async function loadSyncConfig(storageApi) {
  try {
    const raw = await storageApi.get(SYNC_CFG_KEY)
    if (!raw || typeof raw !== 'object') return defaultSyncConfig()
    return {
      token: String(raw.token ?? '').trim(),
      gistId: String(raw.gistId ?? '').trim(),
      autoSync: Boolean(raw.autoSync),
      lastSyncAt: Number.isFinite(raw.lastSyncAt) ? raw.lastSyncAt : 0,
      lastStatus: String(raw.lastStatus ?? ''),
    }
  } catch {
    return defaultSyncConfig()
  }
}

export async function saveSyncConfig(storageApi, cfg) {
  await storageApi.set(SYNC_CFG_KEY, {
    token: String(cfg.token ?? '').trim(),
    gistId: String(cfg.gistId ?? '').trim(),
    autoSync: Boolean(cfg.autoSync),
    lastSyncAt: Number.isFinite(cfg.lastSyncAt) ? cfg.lastSyncAt : 0,
    lastStatus: String(cfg.lastStatus ?? ''),
  })
}

// ---- Optional GitHub Gist Cloud Sync (`api.github.com` only) ----

function gistHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'NeriPlayer-Adaptive-Shuffle/0.3.1',
  }
}

/**
 * Synchronize local state bidirectionally with a private GitHub Gist.
 * Automatically discovers an existing `adaptive-shuffle-sync.json` Gist if gistId is blank.
 *
 * @param {{
 *   state: any,
 *   config: { token: string, gistId?: string },
 *   httpFetch: (url: string, opts?: any) => Promise<{ ok: boolean, status: number, json(): any }>,
 *   now?: number,
 * }} params
 */
export async function syncWithGist({ state, config, httpFetch, now = Date.now() }) {
  const token = String(config?.token ?? '').trim()
  if (!token) {
    const err = new Error('Missing GitHub token')
    err.code = 'missing-token'
    throw err
  }

  const headers = gistHeaders(token)
  let gistId = String(config?.gistId ?? '').trim()
  const songsBefore = Object.keys(state.songs ?? {}).length

  // Auto-discover existing sync Gist when setting up a second device.
  if (!gistId) {
    const listRes = await httpFetch(`${GIST_API_BASE}?per_page=30`, { method: 'GET', headers, timeout: 15000 })
    if (listRes.status === 401 || listRes.status === 403) {
      const err = new Error(`GitHub auth failed (${listRes.status})`)
      err.code = 'auth-failed'
      throw err
    }
    if (!listRes.ok) throw new Error(`GitHub Gist list failed (${listRes.status})`)
    const list = listRes.json()
    if (Array.isArray(list)) {
      const found = list.find((g) => g?.files && SYNC_GIST_FILENAME in g.files)
      if (found?.id) gistId = String(found.id)
    }
  }

  let merged = migrateState(state, now)
  let remoteSongs = 0

  if (gistId) {
    const getRes = await httpFetch(`${GIST_API_BASE}/${encodeURIComponent(gistId)}`, { method: 'GET', headers, timeout: 15000 })
    if (getRes.status === 401 || getRes.status === 403) {
      const err = new Error(`GitHub auth failed (${getRes.status})`)
      err.code = 'auth-failed'
      throw err
    }
    if (getRes.status === 404) {
      gistId = ''
    } else if (!getRes.ok) {
      throw new Error(`GitHub Gist read failed (${getRes.status})`)
    } else {
      const gist = getRes.json()
      const file = gist?.files?.[SYNC_GIST_FILENAME]
      if (file?.content) {
        try {
          const remoteParsed = JSON.parse(file.content)
          remoteSongs = Object.keys(remoteParsed?.songs ?? {}).length
          merged = mergeStates(state, remoteParsed, now)
        } catch {
          // If remote file was corrupted, overwrite with clean local state.
        }
      }
    }
  }

  const payloadText = JSON.stringify(exportSyncPayload(merged))

  if (gistId) {
    const patchRes = await httpFetch(`${GIST_API_BASE}/${encodeURIComponent(gistId)}`, {
      method: 'PATCH',
      headers,
      body: {
        description: 'NeriPlayer Adaptive Shuffle Sync',
        files: { [SYNC_GIST_FILENAME]: { content: payloadText } },
      },
      timeout: 20000,
    })
    if (patchRes.status === 401 || patchRes.status === 403) {
      const err = new Error(`GitHub auth failed (${patchRes.status})`)
      err.code = 'auth-failed'
      throw err
    }
    if (!patchRes.ok) throw new Error(`GitHub Gist update failed (${patchRes.status})`)
  } else {
    const createRes = await httpFetch(GIST_API_BASE, {
      method: 'POST',
      headers,
      body: {
        description: 'NeriPlayer Adaptive Shuffle Sync',
        public: false,
        files: { [SYNC_GIST_FILENAME]: { content: payloadText } },
      },
      timeout: 20000,
    })
    if (createRes.status === 401 || createRes.status === 403) {
      const err = new Error(`GitHub auth failed (${createRes.status})`)
      err.code = 'auth-failed'
      throw err
    }
    if (!createRes.ok) throw new Error(`GitHub Gist create failed (${createRes.status})`)
    const created = createRes.json()
    gistId = String(created?.id ?? '')
  }

  const songsAfter = Object.keys(merged.songs ?? {}).length
  return {
    gistId,
    merged,
    summary: { songsBefore, remoteSongs, songsAfter },
  }
}
