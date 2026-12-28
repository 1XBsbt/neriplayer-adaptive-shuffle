/**
 * Adaptive shuffle ordering and real-time next-track selection.
 * Uses temperature-controlled Softmax sampling + artist spacing + smooth
 * mood transitions so playlists feel genuinely randomized yet cohesive.
 */

import { buildArtistFeatureIndex, parseArtists, resolveSongFeature, songKey } from './features.js'
import { buildTargetVector } from './profile.js'
import { buildRecencyIndex, scoreCandidate, transitionSmoothness } from './scorer.js'

const HEAD_WINDOW = 40
const TOP_POOL_SIZE = 32
const clamp = (val, min, max) => Math.max(min, Math.min(max, val))

/**
 * Map user's exploration slider [0, 1] to Softmax temperature T.
 * Lower exploration -> sharper focus on top-matching tracks;
 * Higher exploration -> broader, more surprising shuffle.
 */
export function temperatureFor(exploration = 0.25) {
  const e = clamp(exploration, 0, 1)
  return 0.22 + e * 0.95
}

/**
 * Sample one index from an array of scored items using numerically stable Softmax.
 * @param {Array<{ score: number }>} items
 * @param {number} temperature
 * @param {() => number} rng
 */
export function softmaxPickIndex(items, temperature, rng = Math.random) {
  if (items.length <= 1) return 0
  const invT = 1 / Math.max(0.05, temperature)
  let maxLogit = -Infinity
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].score > maxLogit) maxLogit = items[i].score
  }

  const weights = new Array(items.length)
  let sum = 0
  for (let i = 0; i < items.length; i += 1) {
    const w = Math.exp(clamp((items[i].score - maxLogit) * invT, -30, 0))
    weights[i] = w
    sum += w
  }

  let r = rng() * sum
  for (let i = 0; i < weights.length; i += 1) {
    r -= weights[i]
    if (r <= 0) return i
  }
  return weights.length - 1
}

/**
 * Sample a Gumbel(0, 1) noise variate for fast O(N log N) Gumbel-Top-k tail ordering.
 */
function sampleGumbel(rng) {
  const u = clamp(rng(), 1e-7, 1 - 1e-7)
  return -Math.log(-Math.log(u))
}

/**
 * Rearrange a full playlist queue for adaptive shuffle (used by `queue.transform`).
 * Keeps `songs[index]` first so currently playing audio is never interrupted.
 *
 * @param {{
 *   songs: Neri.Song[],
 *   index: number,
 *   state: any,
 *   historyMap?: Map<string, any>,
 *   settings: { sessionBalance: number, exploration: number, smoothness: number, artistGap: number, useTimeBucket: boolean },
 *   now?: number,
 *   rng?: () => number,
 * }} params
 */
export function arrangeShuffleQueue(params) {
  const { songs, index, state, historyMap, settings, now = Date.now(), rng = Math.random } = params
  if (!Array.isArray(songs) || songs.length <= 1) return songs

  const safeIndex = index >= 0 && index < songs.length ? index : 0
  const currentSong = songs[safeIndex]
  const currentKey = songKey(currentSong)

  const artistIndex = buildArtistFeatureIndex(state)
  const recencyIndex = buildRecencyIndex(state.recent)
  const target = buildTargetVector(state, {
    sessionBalance: settings.sessionBalance,
    useTimeBucket: settings.useTimeBucket,
    now,
    artistIndex,
  })

  const currentFeat = resolveSongFeature(state, currentSong, artistIndex).feature
  const temperature = temperatureFor(settings.exploration)
  const artistGap = Math.max(0, Math.round(settings.artistGap ?? 3))
  const smoothScale = clamp(settings.smoothness ?? 0.35, 0, 1) * 0.55

  // Score all remaining songs once in O(N).
  const pool = []
  for (let i = 0; i < songs.length; i += 1) {
    if (i === safeIndex) continue
    const song = songs[i]
    const key = songKey(song)
    if (key && key === currentKey) continue

    const { primary } = parseArtists(song.artist)
    const scored = scoreCandidate({
      song,
      state,
      target,
      currentFeature: currentFeat,
      artistIndex,
      recencyIndex,
      historyPlays: historyMap?.get(key) ?? null,
      settings,
      now,
    })
    pool.push({ song, primary, baseScore: scored.total, feature: scored.feature })
  }

  // Sort pool descending by base score so head sequential sampling inspects top candidates fast.
  pool.sort((a, b) => b.baseScore - a.baseScore)

  const ordered = [currentSong]
  const recentArtists = []
  const currentPrimary = parseArtists(currentSong.artist).primary
  if (currentPrimary) recentArtists.push(currentPrimary)
  let prevFeature = currentFeat

  // Phase 1: Sequential adaptive selection for the first HEAD_WINDOW tracks
  // (enforces artist spacing + smooth track-to-track transitions + Softmax variety).
  const headCount = Math.min(HEAD_WINDOW, pool.length)
  for (let step = 0; step < headCount; step += 1) {
    const windowSize = Math.min(pool.length, Math.max(TOP_POOL_SIZE, artistGap * 4 + 8))
    const candidates = []
    for (let i = 0; i < windowSize; i += 1) {
      const item = pool[i]
      let score = item.baseScore
      if (artistGap > 0 && item.primary && recentArtists.includes(item.primary)) {
        const lastPos = recentArtists.lastIndexOf(item.primary)
        const dist = recentArtists.length - lastPos
        score -= 1.6 * (1 - (dist - 1) / Math.max(1, artistGap))
      }
      if (prevFeature && item.feature && smoothScale > 0) {
        score += smoothScale * transitionSmoothness(prevFeature, item.feature)
      }
      candidates.push({ poolIndex: i, score })
    }

    const pickedLocal = softmaxPickIndex(candidates, temperature, rng)
    const picked = pool.splice(candidates[pickedLocal].poolIndex, 1)[0]
    ordered.push(picked.song)
    if (picked.feature) prevFeature = picked.feature
    if (picked.primary) {
      recentArtists.push(picked.primary)
      if (recentArtists.length > artistGap) recentArtists.shift()
    }
  }

  // Phase 2: Fast Gumbel-Top-k shuffle for the remaining tail tracks.
  if (pool.length > 0) {
    const tail = pool
      .map((item) => ({
        item,
        key: item.baseScore / Math.max(0.1, temperature) + sampleGumbel(rng),
      }))
      .sort((a, b) => b.key - a.key)
      .map(({ item }) => item.song)
    ordered.push(...tail)
  }

  return ordered
}

/**
 * Pick the best adaptive next track from the remaining queue (used by `player.beforeNext`).
 * Reacts immediately to mid-session skips, favorites, or newly toggled shuffle mode.
 *
 * @param {{
 *   currentSong: Neri.Song,
 *   queueItems: Neri.Song[],
 *   currentIndex: number,
 *   state: any,
 *   historyMap?: Map<string, any>,
 *   settings: { sessionBalance: number, exploration: number, smoothness: number, artistGap: number, useTimeBucket: boolean },
 *   now?: number,
 *   rng?: () => number,
 * }} params
 * @returns {Neri.Song | null}
 */
export function pickAdaptiveNext(params) {
  const { currentSong, queueItems, currentIndex, state, historyMap, settings, now = Date.now(), rng = Math.random } = params
  if (!currentSong || !Array.isArray(queueItems) || queueItems.length <= 1) return null

  const currentKey = songKey(currentSong)
  const currentPrimary = parseArtists(currentSong.artist).primary

  // Prefer unplayed tracks after currentIndex; fall back to full queue when at the end.
  let rawCandidates = currentIndex >= 0 && currentIndex + 1 < queueItems.length
    ? queueItems.slice(currentIndex + 1)
    : queueItems

  rawCandidates = rawCandidates.filter((song) => songKey(song) !== currentKey)
  if (rawCandidates.length === 0) {
    rawCandidates = queueItems.filter((song) => songKey(song) !== currentKey)
  }
  if (rawCandidates.length === 0) return null

  const artistIndex = buildArtistFeatureIndex(state)
  const recencyIndex = buildRecencyIndex(state.recent)
  const target = buildTargetVector(state, {
    sessionBalance: settings.sessionBalance,
    useTimeBucket: settings.useTimeBucket,
    now,
    artistIndex,
  })
  const currentFeat = resolveSongFeature(state, currentSong, artistIndex).feature
  const artistGap = Math.max(0, Math.round(settings.artistGap ?? 3))
  const temperature = temperatureFor(settings.exploration)

  const recentArtists = state.recent
    .slice(-artistGap)
    .map((evt) => evt.a)
    .filter(Boolean)
  if (currentPrimary) recentArtists.push(currentPrimary)

  const scored = rawCandidates.map((song) => {
    const key = songKey(song)
    const { primary } = parseArtists(song.artist)
    const result = scoreCandidate({
      song,
      state,
      target,
      currentFeature: currentFeat,
      artistIndex,
      recencyIndex,
      historyPlays: historyMap?.get(key) ?? null,
      settings,
      now,
    })
    let score = result.total
    if (artistGap > 0 && primary && recentArtists.includes(primary)) {
      score -= 1.35
    }
    return { song, score }
  })

  scored.sort((a, b) => b.score - a.score)
  const topPool = scored.slice(0, Math.min(TOP_POOL_SIZE, scored.length))
  const picked = softmaxPickIndex(topPool, temperature, rng)
  return topPool[picked].song
}
