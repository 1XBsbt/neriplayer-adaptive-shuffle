/**
 * Persistent state lifecycle: schema versioning (v1 -> v2 migration), LRU pruning,
 * 1 MB budget guard, and debounced writes to neri.storage.
 */

import {
  MAX_ARTIST_PROFILES,
  MAX_BLOCKED_ENTRIES,
  MAX_CACHED_SONGS,
  MAX_PROFILE_TAGS,
  MAX_RECENT_PLAYED,
  MAX_STORAGE_BYTES,
  MOOD_KEYS,
  SCHEMA_VERSION,
  SESSION_WINDOW,
  STORAGE_KEY,
} from './constants.js'

/**
 * Create a clean v2 state object.
 * @param {number} [now]
 */
export function createEmptyState(now = Date.now()) {
  return {
    v: SCHEMA_VERSION,
    bootstrapped: false,
    updatedAt: now,
    tagDict: [],
    songs: {},
    artists: {},
    profile: createEmptyProfile(),
    buckets: {},
    session: {
      events: [],
      updatedAt: 0,
    },
    recent: [],
    moodLock: null,
    moodLockClearedAt: 0,
    blocked: {
      tags: {},
      artists: {},
    },
  }
}

export function createEmptyProfile() {
  return {
    moods: new Array(MOOD_KEYS.length).fill(0),
    tags: {},
    energy: 0.5,
    brightness: 0.5,
    coordWeight: 0,
    bpm: 0,
    bpmWeight: 0,
    weight: 0,
  }
}

/**
 * Validate and migrate persisted JSON state (supports v1 -> v2 seamlessly).
 * Falls back cleanly to an empty state if absent or malformed.
 *
 * @param {any} raw
 * @param {number} [now]
 */
export function migrateState(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return createEmptyState(now)

  const state = createEmptyState(now)
  state.bootstrapped = Boolean(raw.bootstrapped)
  state.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : now

  if (Array.isArray(raw.tagDict)) {
    state.tagDict = raw.tagDict.map((t) => String(t ?? '').trim())
  }
  if (raw.songs && typeof raw.songs === 'object' && !Array.isArray(raw.songs)) {
    state.songs = { ...raw.songs }
  }
  if (raw.artists && typeof raw.artists === 'object' && !Array.isArray(raw.artists)) {
    state.artists = { ...raw.artists }
  }
  if (raw.profile && typeof raw.profile === 'object') {
    state.profile = sanitizeProfile(raw.profile)
  }
  if (raw.buckets && typeof raw.buckets === 'object' && !Array.isArray(raw.buckets)) {
    for (const [bucket, prof] of Object.entries(raw.buckets)) {
      if (prof && typeof prof === 'object') state.buckets[bucket] = sanitizeProfile(prof)
    }
  }
  if (raw.session && typeof raw.session === 'object') {
    state.session = {
      events: Array.isArray(raw.session.events) ? raw.session.events.slice(-SESSION_WINDOW) : [],
      updatedAt: Number.isFinite(raw.session.updatedAt) ? raw.session.updatedAt : 0,
    }
  }
  if (Array.isArray(raw.recent)) {
    state.recent = raw.recent.slice(-MAX_RECENT_PLAYED)
  }

  // v2 fields: moodLock (+ clear tombstone) & CRDT-style LWW blocked tags/artists
  if (raw.moodLock && typeof raw.moodLock === 'object') {
    state.moodLock = sanitizeMoodLock(raw.moodLock)
  }
  if (Number.isFinite(raw.moodLockClearedAt) && raw.moodLockClearedAt > 0) {
    state.moodLockClearedAt = raw.moodLockClearedAt
  }
  if (state.moodLock && state.moodLockClearedAt >= (state.moodLock.updatedAt ?? 0)) {
    state.moodLock = null
  }
  if (raw.blocked && typeof raw.blocked === 'object') {
    state.blocked = {
      tags: sanitizeBlockMap(raw.blocked.tags),
      artists: sanitizeBlockMap(raw.blocked.artists),
    }
  }

  state.v = SCHEMA_VERSION
  return state
}

function sanitizeMoodLock(raw) {
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  if (raw.kind === 'preset' && typeof raw.presetId === 'string' && raw.presetId !== 'auto') {
    return { kind: 'preset', presetId: raw.presetId, updatedAt }
  }
  if (raw.kind === 'song' && typeof raw.key === 'string' && raw.key) {
    return {
      kind: 'song',
      key: raw.key,
      title: String(raw.title ?? ''),
      artist: String(raw.artist ?? ''),
      energy: Number.isFinite(raw.energy) ? raw.energy : null,
      brightness: Number.isFinite(raw.brightness) ? raw.brightness : null,
      bpm: Number.isFinite(raw.bpm) ? raw.bpm : null,
      moods: Array.isArray(raw.moods) && raw.moods.length === MOOD_KEYS.length
        ? raw.moods.map((n) => (Number.isFinite(n) ? n : 0))
        : new Array(MOOD_KEYS.length).fill(0),
      tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t ?? '').trim()).filter(Boolean) : [],
      updatedAt,
    }
  }
  return null
}

function sanitizeBlockMap(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [name, entry] of Object.entries(raw)) {
    const clean = String(name ?? '').trim()
    if (!clean || !entry || typeof entry !== 'object') continue
    const on = entry.on ? 1 : 0
    const ts = Number.isFinite(entry.ts) ? entry.ts : 0
    out[clean] = { on, ts }
  }
  return out
}

function sanitizeProfile(raw) {
  const base = createEmptyProfile()
  if (Array.isArray(raw.moods) && raw.moods.length === MOOD_KEYS.length) {
    base.moods = raw.moods.map((n) => (Number.isFinite(n) ? n : 0))
  }
  if (raw.tags && typeof raw.tags === 'object' && !Array.isArray(raw.tags)) {
    for (const [tag, val] of Object.entries(raw.tags)) {
      if (Number.isFinite(val) && Math.abs(val) > 1e-4) base.tags[tag] = val
    }
  }
  if (Number.isFinite(raw.energy)) base.energy = raw.energy
  if (Number.isFinite(raw.brightness)) base.brightness = raw.brightness
  if (Number.isFinite(raw.coordWeight)) base.coordWeight = raw.coordWeight
  if (Number.isFinite(raw.bpm)) base.bpm = raw.bpm
  if (Number.isFinite(raw.bpmWeight)) base.bpmWeight = raw.bpmWeight
  if (Number.isFinite(raw.weight)) base.weight = raw.weight
  return base
}

/**
 * Trim long-tail tags inside a profile to keep JSON compact.
 * @param {ReturnType<typeof createEmptyProfile>} profile
 * @param {number} maxTags
 */
function pruneProfileTags(profile, maxTags = MAX_PROFILE_TAGS) {
  const entries = Object.entries(profile.tags)
  if (entries.length <= maxTags) return
  entries.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
  profile.tags = Object.fromEntries(entries.slice(0, maxTags))
}

/**
 * Evict oldest entries by LRU timestamp and enforce NeriPlayer's 1 MB storage cap.
 * @param {ReturnType<typeof createEmptyState>} state
 * @param {number} [maxBytes]
 */
export function pruneState(state, maxBytes = MAX_STORAGE_BYTES) {
  if (state.recent.length > MAX_RECENT_PLAYED) {
    state.recent = state.recent.slice(-MAX_RECENT_PLAYED)
  }
  if (state.session.events.length > SESSION_WINDOW) {
    state.session.events = state.session.events.slice(-SESSION_WINDOW)
  }

  pruneProfileTags(state.profile, MAX_PROFILE_TAGS)
  for (const prof of Object.values(state.buckets)) {
    pruneProfileTags(prof, Math.floor(MAX_PROFILE_TAGS / 2))
  }

  trimRecordByScore(state.blocked.tags, MAX_BLOCKED_ENTRIES, (entry) => (entry.on ? 1e15 : 0) + (entry.ts ?? 0))
  trimRecordByScore(state.blocked.artists, MAX_BLOCKED_ENTRIES, (entry) => (entry.on ? 1e15 : 0) + (entry.ts ?? 0))
  trimRecordByScore(state.artists, MAX_ARTIST_PROFILES, (entry) => entry.ts ?? 0)
  trimRecordByScore(state.songs, MAX_CACHED_SONGS, (entry) => (entry.ts ?? 0) + (entry.fav ? 86400000 * 30 : 0))

  // Hard byte-size safety guard: progressively drop oldest songs if near limit.
  let serialized = JSON.stringify(state)
  while (serialized.length > maxBytes) {
    const keys = Object.keys(state.songs)
    if (keys.length <= 100) break
    const target = Math.floor(keys.length * 0.8)
    trimRecordByScore(state.songs, target, (entry) => (entry.ts ?? 0) + (entry.fav ? 86400000 * 30 : 0))
    serialized = JSON.stringify(state)
  }

  return state
}

/**
 * Keep top-N keys in a dictionary according to priorityFn.
 * @param {Record<string, any>} record
 * @param {number} limit
 * @param {(value: any) => number} priorityFn
 */
function trimRecordByScore(record, limit, priorityFn) {
  const entries = Object.entries(record)
  if (entries.length <= limit) return
  entries.sort((a, b) => priorityFn(b[1]) - priorityFn(a[1]))
  const keep = new Set(entries.slice(0, limit).map(([k]) => k))
  for (const key of Object.keys(record)) {
    if (!keep.has(key)) delete record[key]
  }
}

/**
 * Create a debounced store around neri.storage (or a mock storage in tests).
 * @param {{ get(k: string): Promise<any>, set(k: string, v: any): Promise<void>, remove(k: string): Promise<void> }} storageApi
 * @param {{ debounceMs?: number, storageKey?: string }} [options]
 */
export function createStore(storageApi, options = {}) {
  const debounceMs = options.debounceMs ?? 1500
  const key = options.storageKey ?? STORAGE_KEY

  let state = null
  let loadPromise = null
  let dirty = false
  let timer = null
  let inFlightFlush = null

  async function load() {
    if (state) return state
    if (!loadPromise) {
      loadPromise = Promise.resolve()
        .then(() => storageApi.get(key))
        .then((raw) => {
          state = migrateState(raw)
          return state
        })
        .catch(() => {
          state = createEmptyState()
          return state
        })
    }
    return loadPromise
  }

  async function flush() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (inFlightFlush) {
      await inFlightFlush
      if (!dirty) return
    }
    if (!state || !dirty) return

    const run = (async () => {
      while (state && dirty) {
        dirty = false
        state.updatedAt = Date.now()
        pruneState(state)
        await storageApi.set(key, state)
      }
    })()

    inFlightFlush = run
    try {
      await run
    } finally {
      if (inFlightFlush === run) inFlightFlush = null
    }
  }

  function replace(nextState) {
    state = migrateState(nextState)
    dirty = true
    return state
  }

  function markDirty({ immediate = false } = {}) {
    dirty = true
    if (immediate) {
      void flush()
      return
    }
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, debounceMs)
  }

  async function reset() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    state = createEmptyState()
    dirty = false
    await storageApi.remove(key)
    return state
  }

  return { load, flush, replace, markDirty, reset, get current() { return state } }
}
