/**
 * Persistent state lifecycle: schema versioning, LRU pruning, 1 MB budget guard,
 * and debounced writes to neri.storage (surviving QuickJS 10-min idle shutdowns).
 */

import {
  MAX_ARTIST_PROFILES,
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
 * Create a clean v1 state object.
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
 * Validate and migrate persisted JSON state.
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

  return state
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
    if (!state || !dirty) return
    dirty = false
    state.updatedAt = Date.now()
    pruneState(state)
    await storageApi.set(key, state)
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

  return { load, flush, markDirty, reset, get current() { return state } }
}
