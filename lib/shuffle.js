/**
 * Adaptive shuffle ordering and real-time next-track selection (v0.2.1):
 * - Full-pool Bayesian Thompson Sampling (eliminates Top-32 cold-start starvation)
 * - Maximal Marginal Relevance (MMR) head reranking for intra-session diversity
 * - Smooth mood transition + artist/album spacing
 * - Spotify-style Dithering across the remaining tail so artists never clump
 */

import { buildArtistFeatureIndex, decodeEntryFeature, parseArtists, resolveSongFeature, songKey } from './features.js'
import { buildTargetVector } from './profile.js'
import { buildRecencyIndex, scoreCandidate, trackRedundancy, transitionSmoothness } from './scorer.js'

const HEAD_WINDOW = 40
const MMR_CANDIDATE_WINDOW = 64
const MMR_HISTORY_WINDOW = 4
const clamp = (val, min, max) => Math.max(min, Math.min(max, val))

/**
 * Map user's exploration slider [0, 1] to Softmax temperature T.
 * Because Thompson Sampling already injects calibrated Bayesian variance,
 * Softmax temperature stays crisp and controlled.
 */
export function temperatureFor(exploration = 0.25) {
  const e = clamp(exploration, 0, 1)
  return 0.16 + e * 0.55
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

function normalizeAlbum(album) {
  return String(album ?? '').trim().toLowerCase()
}

/**
 * Spotify-style Dithering for tail tracks:
 * Spreads each artist's tracks evenly across [0, 1] with random starting offset & jitter,
 * gently biased by baseScore so higher-scoring tracks still sit earlier without clumping.
 *
 * @param {Array<{ song: Neri.Song, primary: string, baseScore: number }>} pool
 * @param {() => number} rng
 * @returns {Neri.Song[]}
 */
export function ditherSpreadTracks(pool, rng = Math.random) {
  if (pool.length <= 1) return pool.map((p) => p.song)

  let minScore = Infinity
  let maxScore = -Infinity
  const byArtist = new Map()
  for (const item of pool) {
    if (item.baseScore < minScore) minScore = item.baseScore
    if (item.baseScore > maxScore) maxScore = item.baseScore
    const groupKey = item.primary || `__single_${songKey(item.song)}`
    if (!byArtist.has(groupKey)) byArtist.set(groupKey, [])
    byArtist.get(groupKey).push(item)
  }

  const scoreSpan = Math.max(1e-6, maxScore - minScore)
  const placed = []

  for (const group of byArtist.values()) {
    // Sort within each artist by score descending so best tracks appear first
    group.sort((a, b) => b.baseScore - a.baseScore)
    const offset = rng()
    const step = 1 / group.length
    for (let i = 0; i < group.length; i += 1) {
      const item = group[i]
      const jitter = (rng() - 0.5) * step * 0.45
      const normScore = (item.baseScore - minScore) / scoreSpan
      // Dithered position in [0, 1], pulled slightly earlier for higher-scoring tracks
      const pos = ((i + offset) * step + jitter) - normScore * 0.18
      placed.push({ song: item.song, pos })
    }
  }

  placed.sort((a, b) => a.pos - b.pos)
  return placed.map((p) => p.song)
}

/**
 * Rearrange a full playlist queue for adaptive shuffle (used by `queue.transform`).
 * Keeps `songs[index]` first so currently playing audio is never interrupted.
 */
export function arrangeShuffleQueue(params) {
  const { songs, index, state, historyMap, settings, now = Date.now(), rng = Math.random, onDecision } = params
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
  const expLevel = clamp(settings.exploration ?? 0.25, 0, 1)
  const temperature = temperatureFor(expLevel)
  const artistGap = Math.max(0, Math.round(settings.artistGap ?? 3))
  const smoothScale = clamp(settings.smoothness ?? 0.35, 0, 1) * 0.50
  // MMR diversity penalty weight: higher exploration -> stronger intra-list diversity
  const mmrPenaltyWeight = 0.35 + expLevel * 0.55

  // Score all remaining songs once in O(N) (each gets its own Thompson Sampling draw).
  const pool = []
  for (let i = 0; i < songs.length; i += 1) {
    if (i === safeIndex) continue
    const song = songs[i]
    const key = songKey(song)
    if (key && key === currentKey) continue

    const { primary } = parseArtists(song.artist)
    const albumKey = normalizeAlbum(song.album)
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
      rng,
    })
    pool.push({
      song,
      primary,
      albumKey,
      baseScore: scored.total,
      feature: scored.feature,
      isFresh: scored.isFresh,
      scored,
    })
  }

  pool.sort((a, b) => b.baseScore - a.baseScore)

  const ordered = [currentSong]
  const currentPrimary = parseArtists(currentSong.artist).primary
  const recentArtists = currentPrimary ? [currentPrimary] : []
  const selectedWindow = [{
    primary: currentPrimary,
    albumKey: normalizeAlbum(currentSong.album),
    feature: currentFeat,
  }]
  let prevFeature = currentFeat

  // Phase 1: MMR + Smoothness + Artist Spacing over the first HEAD_WINDOW tracks
  const headCount = Math.min(HEAD_WINDOW, pool.length)
  for (let step = 0; step < headCount; step += 1) {
    const windowSize = Math.min(pool.length, Math.max(MMR_CANDIDATE_WINDOW, artistGap * 5 + 12))
    const candidateIndices = []
    let nonRecentCount = 0

    for (let i = 0; i < windowSize; i += 1) {
      candidateIndices.push(i)
      if (!artistGap || !pool[i].primary || !recentArtists.includes(pool[i].primary)) {
        nonRecentCount += 1
      }
    }

    // If top window is saturated by recently-played artists, pull in up to 12 highest-scoring
    // tracks by other artists from outside the window while preserving vibe priority.
    if (artistGap > 0 && nonRecentCount < 6 && windowSize < pool.length) {
      let added = 0
      for (let i = windowSize; i < pool.length && added < 12; i += 1) {
        if (!pool[i].primary || !recentArtists.includes(pool[i].primary)) {
          candidateIndices.push(i)
          added += 1
        }
      }
    }

    const candidates = []
    for (let k = 0; k < candidateIndices.length; k += 1) {
      const i = candidateIndices[k]
      const item = pool[i]
      let score = item.baseScore

      // Artist gap spacing
      let artistPenalty = 0
      if (artistGap > 0 && item.primary && recentArtists.includes(item.primary)) {
        const lastPos = recentArtists.lastIndexOf(item.primary)
        const dist = recentArtists.length - lastPos
        artistPenalty = 1.65 * (1 - (dist - 1) / Math.max(1, artistGap))
        score -= artistPenalty
      }

      // MMR: penalize maximum redundancy against the last MMR_HISTORY_WINDOW selected tracks
      let maxRed = 0
      for (let j = 0; j < selectedWindow.length; j += 1) {
        const red = trackRedundancy(item, selectedWindow[j])
        if (red > maxRed) maxRed = red
      }
      const mmrPenalty = mmrPenaltyWeight * maxRed
      score -= mmrPenalty

      // Smooth mood transition from immediate predecessor
      let stepSmooth = 0
      if (prevFeature && item.feature && smoothScale > 0) {
        stepSmooth = smoothScale * transitionSmoothness(prevFeature, item.feature)
        score += stepSmooth
      }

      candidates.push({ poolIndex: i, score, artistPenalty, mmrPenalty, stepSmooth })
    }

    const pickedLocal = softmaxPickIndex(candidates, temperature, rng)
    const chosenCand = candidates[pickedLocal]
    const picked = pool.splice(chosenCand.poolIndex, 1)[0]
    ordered.push(picked.song)
    if (step === 0 && typeof onDecision === 'function') {
      const baseWeighted = picked.scored.breakdown.weighted
      const finalScored = {
        ...picked.scored,
        total: chosenCand.score,
        breakdown: {
          ...picked.scored.breakdown,
          artistGap: chosenCand.artistPenalty,
          mmr: chosenCand.mmrPenalty,
          weighted: {
            ...baseWeighted,
            smooth: baseWeighted.smooth + chosenCand.stepSmooth,
            artistGap: -chosenCand.artistPenalty,
            mmr: -chosenCand.mmrPenalty,
          },
        },
      }
      onDecision({ song: picked.song, scored: finalScored, moodLock: target.moodLock, at: now })
    }

    if (picked.feature) prevFeature = picked.feature
    if (picked.primary) {
      recentArtists.push(picked.primary)
      if (recentArtists.length > artistGap) recentArtists.shift()
    }
    selectedWindow.push({ primary: picked.primary, albumKey: picked.albumKey, feature: picked.feature })
    if (selectedWindow.length > MMR_HISTORY_WINDOW) selectedWindow.shift()
  }

  // Phase 2: Spotify-style Dithering across the remaining tail tracks
  if (pool.length > 0) {
    ordered.push(...ditherSpreadTracks(pool, rng))
  }

  return ordered
}

/**
 * Pick the best adaptive next track from the remaining queue (used by `player.beforeNext`).
 * Uses Thompson Sampling + 48h recency + MMR against recent tracks so unheard tracks
 * naturally surface while staying responsive to mid-session skips and mood locks.
 */
export function pickAdaptiveNext(params) {
  const { currentSong, queueItems, currentIndex, state, historyMap, settings, now = Date.now(), rng = Math.random, onDecision } = params
  if (!currentSong || !Array.isArray(queueItems) || queueItems.length <= 1) return null

  const currentKey = songKey(currentSong)
  const currentPrimary = parseArtists(currentSong.artist).primary

  // Respect queue end so native repeat-off / repeat-all behavior is preserved.
  if (currentIndex >= 0 && currentIndex + 1 >= queueItems.length) {
    return null
  }

  let rawCandidates = currentIndex >= 0
    ? queueItems.slice(currentIndex + 1)
    : queueItems

  rawCandidates = rawCandidates.filter((song) => songKey(song) !== currentKey)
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
  const expLevel = clamp(settings.exploration ?? 0.25, 0, 1)
  const artistGap = Math.max(0, Math.round(settings.artistGap ?? 3))
  const temperature = temperatureFor(expLevel)
  const mmrPenaltyWeight = 0.35 + expLevel * 0.55

  // Build MMR comparison window from current song + last few recent plays
  const recentWindow = [{
    primary: currentPrimary,
    albumKey: normalizeAlbum(currentSong.album),
    feature: currentFeat,
  }]
  for (const evt of state.recent.slice(-(MMR_HISTORY_WINDOW - 1))) {
    recentWindow.push({
      primary: evt.a || '',
      albumKey: '',
      feature: decodeEntryFeature(state, state.songs?.[evt.k]),
    })
  }

  const recentArtists = state.recent
    .slice(-artistGap)
    .map((evt) => evt.a)
    .filter(Boolean)
  if (currentPrimary) recentArtists.push(currentPrimary)

  const scored = rawCandidates.map((song) => {
    const key = songKey(song)
    const { primary } = parseArtists(song.artist)
    const albumKey = normalizeAlbum(song.album)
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
      rng,
    })
    let score = result.total
    let artistPenalty = 0
    if (artistGap > 0 && primary && recentArtists.includes(primary)) {
      artistPenalty = 1.45
      score -= artistPenalty
    }
    let maxRed = 0
    const candMeta = { primary, albumKey, feature: result.feature }
    for (let j = 0; j < recentWindow.length; j += 1) {
      const red = trackRedundancy(candMeta, recentWindow[j])
      if (red > maxRed) maxRed = red
    }
    const mmrPenalty = mmrPenaltyWeight * maxRed
    score -= mmrPenalty
    return { song, score, scored: result, artistPenalty, mmrPenalty }
  })

  scored.sort((a, b) => b.score - a.score)
  const topPool = scored.slice(0, Math.min(MMR_CANDIDATE_WINDOW, scored.length))
  const picked = softmaxPickIndex(topPool, temperature, rng)
  const winner = topPool[picked]
  if (typeof onDecision === 'function') {
    const finalScored = {
      ...winner.scored,
      total: winner.score,
      breakdown: {
        ...winner.scored.breakdown,
        artistGap: winner.artistPenalty,
        mmr: winner.mmrPenalty,
        weighted: {
          ...winner.scored.breakdown.weighted,
          artistGap: -winner.artistPenalty,
          mmr: -winner.mmrPenalty,
        },
      },
    }
    onDecision({ song: winner.song, scored: finalScored, moodLock: target.moodLock, at: now })
  }
  return winner.song
}
