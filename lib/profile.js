/**
 * Dual-layer taste learning engine:
 * 1. Long-term EMA profile (+ optional time-of-day buckets)
 * 2. Short-term rolling session context that reacts immediately to skips & completes
 * 3. One-time cold-start bootstrap from NeriPlayer listening history & favorites
 */

import {
  FEEDBACK,
  MAX_RECENT_PLAYED,
  MOOD_KEYS,
  SESSION_TTL_MS,
  SESSION_WINDOW,
  timeBucketOf,
} from './constants.js'
import {
  buildArtistFeatureIndex,
  decodeEntryFeature,
  parseArtists,
  resolveSongFeature,
  songKey,
} from './features.js'
import { createEmptyProfile } from './storage.js'

const clamp = (val, min, max) => Math.max(min, Math.min(max, val))

/**
 * Classify a player.finished event into a signed feedback signal.
 * @param {{ song?: Neri.Song, playedMs?: number, completed?: boolean }} event
 * @returns {{ signal: number, kind: 'complete' | 'partial' | 'skip' | 'ignore' }}
 */
export function classifyFinishedFeedback(event) {
  if (!event || !event.song) return { signal: 0, kind: 'ignore' }
  const playedMs = Math.max(0, Number(event.playedMs) || 0)
  const durationMs = Math.max(0, Number(event.song.durationMs) || 0)

  if (event.completed) {
    return { signal: FEEDBACK.COMPLETE, kind: 'complete' }
  }

  const ratio = durationMs > 0 ? playedMs / durationMs : null
  if (ratio !== null && ratio >= FEEDBACK.COMPLETE_RATIO) {
    return { signal: FEEDBACK.COMPLETE, kind: 'complete' }
  }

  if (
    playedMs >= FEEDBACK.MIN_QUICK_SKIP_MS &&
    (playedMs < FEEDBACK.MAX_QUICK_SKIP_MS || (ratio !== null && ratio < FEEDBACK.QUICK_SKIP_RATIO))
  ) {
    return { signal: FEEDBACK.QUICK_SKIP, kind: 'skip' }
  }

  if ((ratio !== null && ratio >= FEEDBACK.PARTIAL_RATIO) || (ratio === null && playedMs >= 45000)) {
    return { signal: FEEDBACK.PARTIAL, kind: 'partial' }
  }

  return { signal: 0, kind: 'ignore' }
}

/**
 * Apply a single signed feedback signal to a long-term EMA profile.
 * @param {ReturnType<typeof createEmptyProfile>} profile
 * @param {NonNullable<ReturnType<typeof decodeEntryFeature>>} feature
 * @param {number} signal
 * @param {number} [baseRate]
 */
export function applyFeatureToProfile(profile, feature, signal, baseRate = 0.14) {
  if (!feature || !Number.isFinite(signal) || signal === 0) return

  const conf = feature.confidence ?? 1.0
  const step = baseRate * conf
  const decay = Math.min(0.06, Math.abs(signal) * step * 0.28)

  if (feature.hasMoods) {
    for (let i = 0; i < MOOD_KEYS.length; i += 1) {
      const decayed = profile.moods[i] * (1 - decay)
      profile.moods[i] = clamp(decayed + signal * step * feature.moodVec[i], -2.0, 2.0)
    }
  }

  if (feature.tagWeights.size > 0) {
    for (const tag of Object.keys(profile.tags)) {
      profile.tags[tag] *= 1 - decay
      if (Math.abs(profile.tags[tag]) < 0.005) delete profile.tags[tag]
    }
    for (const [tag, weight] of feature.tagWeights.entries()) {
      const prev = profile.tags[tag] ?? 0
      profile.tags[tag] = clamp(prev + signal * step * weight, -2.0, 2.0)
    }
  }

  if (feature.energy !== null && feature.brightness !== null) {
    if (signal > 0) {
      const alpha = Math.min(0.28, signal * step)
      if (profile.coordWeight === 0) {
        profile.energy = feature.energy
        profile.brightness = feature.brightness
      } else {
        profile.energy = clamp(profile.energy + alpha * (feature.energy - profile.energy), 0.05, 0.95)
        profile.brightness = clamp(profile.brightness + alpha * (feature.brightness - profile.brightness), 0.05, 0.95)
      }
      profile.coordWeight += signal * conf
    } else if (profile.coordWeight > 0) {
      const repel = Math.min(0.14, Math.abs(signal) * step * 0.5)
      profile.energy = clamp(profile.energy - repel * (feature.energy - profile.energy), 0.05, 0.95)
      profile.brightness = clamp(profile.brightness - repel * (feature.brightness - profile.brightness), 0.05, 0.95)
    }
  }

  if (feature.bpm !== null && signal > 0) {
    const alpha = Math.min(0.25, signal * step)
    profile.bpm = profile.bpmWeight === 0 ? feature.bpm : profile.bpm + alpha * (feature.bpm - profile.bpm)
    profile.bpmWeight += signal * conf
  }

  profile.weight += Math.abs(signal) * conf
}

/**
 * Record a feedback event (play finish, favorite toggle, or manual thumbs up/down)
 * into song stats, artist affinity, recent history, session window, and long-term profile.
 *
 * @param {any} state
 * @param {{ song: Neri.Song, signal: number, kind?: string, now?: number, recordRecent?: boolean }} params
 */
export function recordFeedback(state, { song, signal, kind = 'manual', now = Date.now(), recordRecent = true }) {
  const key = songKey(song)
  if (!key || !Number.isFinite(signal) || signal === 0) return

  const { primary, all } = parseArtists(song.artist)
  const entry = state.songs[key] ? { ...state.songs[key] } : { ts: now }
  if (primary && !entry.a) entry.a = primary

  entry.p = clamp((entry.p ?? 0) * 0.9 + signal * 0.45, -3.0, 3.0)
  if (kind === 'complete') entry.cp = (entry.cp ?? 0) + 1
  if (kind === 'skip') entry.sk = (entry.sk ?? 0) + 1
  entry.ts = now
  state.songs[key] = entry

  for (const artist of all) {
    const prev = state.artists[artist] ?? { s: 0, n: 0, ts: now }
    state.artists[artist] = {
      s: clamp(prev.s * 0.92 + signal * 0.25, -3.0, 3.0),
      n: prev.n + 1,
      ts: now,
    }
  }

  if (recordRecent) {
    state.recent.push({ k: key, a: primary, s: Number(signal.toFixed(2)), t: now })
    if (state.recent.length > MAX_RECENT_PLAYED) {
      state.recent = state.recent.slice(-MAX_RECENT_PLAYED)
    }
  }

  // Reset expired session window before appending.
  if (state.session.updatedAt > 0 && now - state.session.updatedAt > SESSION_TTL_MS) {
    state.session.events = []
  }
  state.session.events.push({ k: key, a: primary, s: Number(signal.toFixed(2)), t: now })
  if (state.session.events.length > SESSION_WINDOW) {
    state.session.events = state.session.events.slice(-SESSION_WINDOW)
  }
  state.session.updatedAt = now

  // Update long-term & time-of-day profile using exact feature or artist fallback.
  const exact = decodeEntryFeature(state, entry)
  const feature = exact ?? resolveSongFeature(state, song, buildArtistFeatureIndex(state)).feature
  if (feature) {
    applyFeatureToProfile(state.profile, feature, signal, 0.14)
    const bucket = timeBucketOf(now)
    if (!state.buckets[bucket]) state.buckets[bucket] = createEmptyProfile()
    applyFeatureToProfile(state.buckets[bucket], feature, signal, 0.18)
  }
}

/**
 * Apply late-arriving audio.analysis to the profile if the song was already
 * played/favorited recently before its insight arrived.
 *
 * @param {any} state
 * @param {string} key
 * @param {number} [now]
 */
export function backfillRecentAnalysis(state, key, now = Date.now()) {
  const entry = state.songs[key]
  const feature = decodeEntryFeature(state, entry)
  if (!feature) return

  // Look for the most recent session event for this song within 10 minutes.
  const recentEvt = [...state.session.events]
    .reverse()
    .find((evt) => evt.k === key && now - evt.t <= 10 * 60 * 1000)
  if (!recentEvt || recentEvt.backfilled) return

  recentEvt.backfilled = 1
  applyFeatureToProfile(state.profile, feature, recentEvt.s * 0.7, 0.14)
  const bucket = timeBucketOf(now)
  if (!state.buckets[bucket]) state.buckets[bucket] = createEmptyProfile()
  applyFeatureToProfile(state.buckets[bucket], feature, recentEvt.s * 0.7, 0.18)
}

/**
 * Record a favorite / unfavorite toggle.
 * @param {any} state
 * @param {{ song: Neri.Song, favorite: boolean, now?: number }} params
 */
export function recordFavorite(state, { song, favorite, now = Date.now() }) {
  const key = songKey(song)
  if (!key) return
  const entry = state.songs[key] ? { ...state.songs[key] } : { ts: now }
  if (favorite) entry.fav = 1
  else delete entry.fav
  entry.ts = now
  state.songs[key] = entry

  recordFeedback(state, {
    song,
    signal: favorite ? FEEDBACK.FAVORITE_ADD : FEEDBACK.FAVORITE_REMOVE,
    kind: favorite ? 'favorite' : 'unfavorite',
    now,
    recordRecent: false,
  })
}

/**
 * Bootstrap initial artist, song, and favorite priors from existing NeriPlayer
 * listening history & local library so the mod works meaningfully on day 1.
 *
 * @param {any} state
 * @param {{ artists?: Function, songs?: Function } | null} historyApi
 * @param {{ playlists?: Function, songs?: Function } | null} libraryApi
 * @param {number} [now]
 */
export async function bootstrapFromHistory(state, historyApi, libraryApi, now = Date.now()) {
  if (state.bootstrapped) return false
  let touched = false

  if (historyApi && typeof historyApi.artists === 'function') {
    try {
      const { items } = await historyApi.artists({ days: 90, sort: 'time', limit: 80 })
      for (const item of items ?? []) {
        const { all } = parseArtists(item.name)
        const minutes = (Number(item.listenMs) || 0) / 60000
        const prior = clamp(Math.log1p(minutes) * 0.22, 0.15, 1.2)
        for (const artist of all) {
          const prev = state.artists[artist]
          if (!prev) {
            state.artists[artist] = { s: Number(prior.toFixed(3)), n: Math.max(1, item.plays ?? 1), ts: now }
            touched = true
          }
        }
      }
    } catch {
      // Permission might be denied or history unavailable; degrade gracefully.
    }
  }

  if (historyApi && typeof historyApi.songs === 'function') {
    try {
      const { items } = await historyApi.songs({ days: 90, sort: 'time', limit: 150 })
      for (const item of items ?? []) {
        const key = songKey(item.song)
        if (!key) continue
        const plays = Math.max(1, Number(item.plays) || 1)
        const prior = clamp(Math.log1p(plays) * 0.35, 0.15, 1.3)
        const prev = state.songs[key] ?? { ts: now }
        const { primary } = parseArtists(item.song?.artist)
        if (primary && !prev.a) prev.a = primary
        if (prev.p === undefined) prev.p = Number(prior.toFixed(3))
        prev.ts = Math.max(prev.ts ?? 0, item.lastAt ?? now)
        state.songs[key] = prev
        touched = true
      }
    } catch {
      // Ignore gracefully.
    }
  }

  if (libraryApi && typeof libraryApi.playlists === 'function' && typeof libraryApi.songs === 'function') {
    try {
      const playlists = await libraryApi.playlists()
      const favList = (playlists ?? []).find((pl) => pl.favorites)
      if (favList) {
        const favSongs = await libraryApi.songs(favList.id)
        for (const song of (favSongs ?? []).slice(0, 300)) {
          const key = songKey(song)
          if (!key) continue
          const prev = state.songs[key] ?? { ts: now }
          const { primary } = parseArtists(song.artist)
          if (primary && !prev.a) prev.a = primary
          prev.fav = 1
          if (prev.p === undefined) prev.p = 0.6
          state.songs[key] = prev
          touched = true
        }
      }
    } catch {
      // Ignore gracefully.
    }
  }

  state.bootstrapped = true
  return touched
}

/**
 * Blend long-term (+ time bucket) profile with the rolling short-term session window
 * into a single target taste vector for scoring candidate songs.
 *
 * @param {any} state
 * @param {{ sessionBalance?: number, useTimeBucket?: boolean, now?: number, artistIndex?: Map<string, any> }} [options]
 */
export function buildTargetVector(state, options = {}) {
  const now = options.now ?? Date.now()
  const sessionBalance = clamp(options.sessionBalance ?? 0.55, 0, 1)
  const useTimeBucket = options.useTimeBucket !== false
  const artistIndex = options.artistIndex ?? buildArtistFeatureIndex(state)

  // 1. Long-term base (+ optional circadian time bucket)
  const longMoods = [...state.profile.moods]
  const longTags = new Map(Object.entries(state.profile.tags))
  let longEnergy = state.profile.energy
  let longBright = state.profile.brightness
  let longBpm = state.profile.bpm
  let longHasCoords = state.profile.coordWeight > 0
  let longHasBpm = state.profile.bpmWeight > 0

  if (useTimeBucket) {
    const bucket = state.buckets[timeBucketOf(now)]
    if (bucket && bucket.weight >= 1.5) {
      const bw = 0.28
      for (let i = 0; i < MOOD_KEYS.length; i += 1) {
        longMoods[i] = longMoods[i] * (1 - bw) + bucket.moods[i] * bw
      }
      for (const [tag, val] of Object.entries(bucket.tags)) {
        longTags.set(tag, (longTags.get(tag) ?? 0) * (1 - bw) + val * bw)
      }
      if (bucket.coordWeight > 0) {
        longEnergy = longHasCoords ? longEnergy * (1 - bw) + bucket.energy * bw : bucket.energy
        longBright = longHasCoords ? longBright * (1 - bw) + bucket.brightness * bw : bucket.brightness
        longHasCoords = true
      }
      if (bucket.bpmWeight > 0) {
        longBpm = longHasBpm ? longBpm * (1 - bw) + bucket.bpm * bw : bucket.bpm
        longHasBpm = true
      }
    }
  }

  // 2. Short-term session context (active within SESSION_TTL_MS)
  const sessionMoods = new Array(MOOD_KEYS.length).fill(0)
  const sessionTags = new Map()
  const skippedKeys = new Set()
  const skippedArtists = new Set()

  let sessionEnergyPos = 0
  let sessionBrightPos = 0
  let sessionPosWeight = 0
  let sessionEnergyNeg = 0
  let sessionBrightNeg = 0
  let sessionNegWeight = 0
  let sessionBpmSum = 0
  let sessionBpmWeight = 0
  let sessionSignalWeight = 0

  const isSessionAlive = state.session.updatedAt > 0 && now - state.session.updatedAt <= SESSION_TTL_MS
  const events = isSessionAlive ? state.session.events : []

  for (let i = 0; i < events.length; i += 1) {
    const evt = events[events.length - 1 - i] // newest first
    const recency = Math.pow(0.76, i)
    if (evt.s < 0) {
      skippedKeys.add(evt.k)
      if (evt.a) skippedArtists.add(evt.a)
    }

    const entry = state.songs[evt.k]
    const feat = decodeEntryFeature(state, entry) ?? (evt.a ? artistIndex.get(evt.a) : null)
    if (!feat) continue

    const w = evt.s * recency * (feat.confidence ?? 1.0)
    sessionSignalWeight += Math.abs(w)

    if (feat.hasMoods) {
      for (let m = 0; m < MOOD_KEYS.length; m += 1) {
        sessionMoods[m] += w * feat.moodVec[m]
      }
    }
    for (const [tag, tw] of feat.tagWeights.entries()) {
      sessionTags.set(tag, (sessionTags.get(tag) ?? 0) + w * tw)
    }
    if (feat.energy !== null && feat.brightness !== null) {
      if (w > 0) {
        sessionEnergyPos += feat.energy * w
        sessionBrightPos += feat.brightness * w
        sessionPosWeight += w
      } else if (w < 0) {
        const aw = Math.abs(w)
        sessionEnergyNeg += feat.energy * aw
        sessionBrightNeg += feat.brightness * aw
        sessionNegWeight += aw
      }
    }
    if (feat.bpm !== null && w > 0) {
      sessionBpmSum += feat.bpm * w
      sessionBpmWeight += w
    }
  }

  // 3. Blend session and long-term target vectors
  const sessionStrength = Math.min(1, sessionSignalWeight / 1.4)
  const hasLongSignal = state.profile.weight > 0.2
  const alpha = sessionStrength > 0 ? (hasLongSignal ? sessionBalance * sessionStrength : 1) : 0
  const beta = 1 - alpha

  const moods = new Array(MOOD_KEYS.length).fill(0)
  let moodNormSq = 0
  for (let i = 0; i < MOOD_KEYS.length; i += 1) {
    moods[i] = alpha * sessionMoods[i] + beta * longMoods[i]
    moodNormSq += moods[i] * moods[i]
  }

  const tags = new Map()
  const allTagKeys = new Set([...longTags.keys(), ...sessionTags.keys()])
  for (const tag of allTagKeys) {
    const val = alpha * (sessionTags.get(tag) ?? 0) + beta * (longTags.get(tag) ?? 0)
    if (Math.abs(val) > 0.005) tags.set(tag, val)
  }

  let energy = longHasCoords ? longEnergy : null
  let brightness = longHasCoords ? longBright : null
  if (sessionPosWeight > 0) {
    const se = sessionEnergyPos / sessionPosWeight
    const sb = sessionBrightPos / sessionPosWeight
    energy = energy === null ? se : alpha * se + beta * energy
    brightness = brightness === null ? sb : alpha * sb + beta * brightness
  }
  if (sessionNegWeight > 0) {
    const ne = sessionEnergyNeg / sessionNegWeight
    const nb = sessionBrightNeg / sessionNegWeight
    const baseE = energy ?? 0.5
    const baseB = brightness ?? 0.5
    const repel = Math.min(0.45, sessionNegWeight * 0.2)
    energy = clamp(baseE - repel * (ne - baseE), 0.05, 0.95)
    brightness = clamp(baseB - repel * (nb - baseB), 0.05, 0.95)
  }

  let bpm = longHasBpm ? longBpm : null
  if (sessionBpmWeight > 0) {
    const sBpm = sessionBpmSum / sessionBpmWeight
    bpm = bpm === null ? sBpm : alpha * sBpm + beta * bpm
  }

  return {
    moods,
    tags,
    energy,
    brightness,
    bpm,
    hasMoodSignal: moodNormSq > 1e-6,
    hasTagSignal: tags.size > 0,
    sessionActive: sessionStrength > 0,
    skippedKeys,
    skippedArtists,
  }
}
