/**
 * Candidate track scoring:
 * Combines mood + hierarchical tag + BPM similarity, smooth transition from the
 * current song, learned song/artist/history preference, recency/skip fatigue,
 * explicit tag/artist soft-blocking, and novelty/exploration bonus.
 */

import { parseArtists, resolveSongFeature, songKey } from './features.js'

const clamp = (val, min, max) => Math.max(min, Math.min(max, val))

/**
 * Signed cosine similarity in [-1, 1].
 * @param {number[]} vecA
 * @param {number[]} vecB
 */
export function cosineSimilarity(vecA, vecB) {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < vecA.length; i += 1) {
    const a = vecA[i]
    const b = vecB[i]
    dot += a * b
    normA += a * a
    normB += b * b
  }
  if (normA < 1e-9 || normB < 1e-9) return 0
  return clamp(dot / Math.sqrt(normA * normB), -1, 1)
}

/**
 * Weighted hierarchical tag overlap between a song's tag map and target tag weights.
 * Supports negative target tag weights (disliked genres). Returns [-1, 1].
 *
 * @param {Map<string, number>} songTags
 * @param {Map<string, number>} targetTags
 */
export function tagSimilarity(songTags, targetTags) {
  if (!songTags || songTags.size === 0 || !targetTags || targetTags.size === 0) return 0
  let dot = 0
  let songNorm = 0
  let maxAbsTarget = 0
  for (const val of targetTags.values()) {
    const abs = Math.abs(val)
    if (abs > maxAbsTarget) maxAbsTarget = abs
  }
  if (maxAbsTarget < 1e-6) return 0

  for (const [tag, sw] of songTags.entries()) {
    songNorm += sw
    const tw = targetTags.get(tag)
    if (tw !== undefined) dot += sw * (tw / maxAbsTarget)
  }
  if (songNorm < 1e-6) return 0
  return clamp(dot / songNorm, -1, 1)
}

/**
 * Closeness in 2D Valence-Arousal (energy, brightness) space, mapped to [-1, 1].
 */
export function coordCloseness(e1, b1, e2, b2) {
  if (e1 === null || b1 === null || e2 === null || b2 === null) return 0
  const dist = Math.hypot(e1 - e2, b1 - b2)
  return clamp(1 - (dist / Math.SQRT2) * 2.2, -1, 1)
}

/**
 * Rhythmic BPM closeness in [-1, 1], treating half-time / double-time as compatible.
 */
export function bpmCloseness(bpm1, bpm2) {
  if (!bpm1 || !bpm2) return 0
  const direct = Math.abs(bpm1 - bpm2)
  const double = Math.abs(bpm1 * 2 - bpm2)
  const half = Math.abs(bpm1 - bpm2 * 2)
  const diff = Math.min(direct, double * 1.15, half * 1.15)
  return clamp(1 - diff / 38, -1, 1)
}

/**
 * Compute smooth mood/energy transition score between two decoded features.
 */
export function transitionSmoothness(fromFeature, toFeature) {
  if (!fromFeature || !toFeature) return 0
  let sum = 0
  let weight = 0
  if (fromFeature.energy !== null && toFeature.energy !== null) {
    sum += coordCloseness(fromFeature.energy, fromFeature.brightness, toFeature.energy, toFeature.brightness) * 0.55
    weight += 0.55
  }
  if (fromFeature.hasMoods && toFeature.hasMoods) {
    sum += cosineSimilarity(fromFeature.moodVec, toFeature.moodVec) * 0.30
    weight += 0.30
  }
  if (fromFeature.bpm !== null && toFeature.bpm !== null) {
    sum += bpmCloseness(fromFeature.bpm, toFeature.bpm) * 0.15
    weight += 0.15
  }
  if (weight === 0) return 0
  return (sum / weight) * Math.min(fromFeature.confidence, toFeature.confidence)
}

/**
 * Build fast lookup map of recent play/skip timestamps & indices for fatigue calculation.
 * @param {Array<{ k: string, a: string, s: number, t: number }>} recent
 */
export function buildRecencyIndex(recent) {
  const bySong = new Map()
  const byArtist = new Map()
  const total = recent.length

  for (let i = 0; i < total; i += 1) {
    const item = recent[i]
    const stepsAgo = total - 1 - i
    bySong.set(item.k, { stepsAgo, signal: item.s, time: item.t })
    if (item.a) byArtist.set(item.a, { stepsAgo, signal: item.s, time: item.t })
  }
  return { bySong, byArtist }
}

/**
 * Score a single candidate song against the blended target taste vector,
 * current playing track, fatigue/cooldown, explicit blocks, and exploration bonus.
 */
export function scoreCandidate(ctx) {
  const { song, state, target, currentFeature, artistIndex, recencyIndex, historyPlays, settings, now } = ctx
  const key = songKey(song)
  const entry = key ? state.songs[key] : null
  const { all: artists } = parseArtists(song?.artist)
  const { feature, isCached } = resolveSongFeature(state, song, artistIndex)

  // 1. Style similarity to target (moods + valence-arousal + hierarchical tags + BPM)
  let sim = 0
  if (feature) {
    let simSum = 0
    let simW = 0
    if (feature.hasMoods && target.hasMoodSignal) {
      simSum += cosineSimilarity(feature.moodVec, target.moods) * 0.42
      simW += 0.42
    }
    if (feature.energy !== null && target.energy !== null) {
      simSum += coordCloseness(feature.energy, feature.brightness, target.energy, target.brightness) * 0.24
      simW += 0.24
    }
    if (feature.tagWeights.size > 0 && target.hasTagSignal) {
      simSum += tagSimilarity(feature.tagWeights, target.tags) * 0.26
      simW += 0.26
    }
    if (feature.bpm !== null && target.bpm !== null) {
      simSum += bpmCloseness(feature.bpm, target.bpm) * 0.08
      simW += 0.08
    }
    if (simW > 0) sim = (simSum / simW) * feature.confidence
  }

  // 2. Smoothness relative to the currently playing track
  const smooth = currentFeature && feature ? transitionSmoothness(currentFeature, feature) : 0

  // 3. Learned preference (song score + artist affinity + favorite + listening history)
  let pref = 0
  if (entry?.p) pref += clamp(entry.p / 2.2, -1.2, 1.2) * 0.55
  if (entry?.fav) pref += 0.32

  if (artists.length > 0) {
    let artistSum = 0
    let artistHits = 0
    for (const artist of artists) {
      const aStat = state.artists[artist]
      if (aStat) {
        artistSum += clamp(aStat.s / 2.2, -1.0, 1.0)
        artistHits += 1
      }
    }
    if (artistHits > 0) pref += (artistSum / artistHits) * 0.45
  }

  if (historyPlays && historyPlays.plays > 0) {
    pref += clamp(Math.log1p(historyPlays.plays) * 0.12, 0, 0.35)
  }

  // 4. Recency & skip fatigue
  let fatigue = 0
  if (target.skippedKeys.has(key)) {
    fatigue += 1.45
  } else {
    const recSong = recencyIndex.bySong.get(key)
    if (recSong) {
      const hoursAgo = Math.max(0, (now - recSong.time) / 3600000)
      const stepPenalty = Math.max(0, 1 - recSong.stepsAgo / 25)
      const timeDecay = Math.exp(-hoursAgo / 4)
      fatigue += 0.85 * stepPenalty * timeDecay
      if (recSong.signal < 0) fatigue += 0.45 * timeDecay
    }
  }

  for (const artist of artists) {
    if (target.skippedArtists.has(artist)) {
      fatigue += 0.5
      break
    }
    const recArtist = recencyIndex.byArtist.get(artist)
    if (recArtist && recArtist.stepsAgo <= 3) {
      fatigue += 0.35 * (1 - recArtist.stepsAgo / 4)
      break
    }
  }

  // 5. Explicit tag / artist soft-blocking (strongly pushes blocked items to back of shuffle)
  let blockPenalty = 0
  if (target.blockedArtists && target.blockedArtists.size > 0) {
    for (const artist of artists) {
      if (target.blockedArtists.has(artist)) {
        blockPenalty += 2.8
        break
      }
    }
  }
  if (feature && target.blockedTags && target.blockedTags.size > 0) {
    for (const [tag, weight] of feature.tagWeights.entries()) {
      if (target.blockedTags.has(tag)) {
        blockPenalty += weight >= 0.8 ? 2.4 : 1.5
      }
    }
    blockPenalty = Math.min(blockPenalty, 4.5)
  }

  // 6. Exploration / novelty bonus (suppressed for explicitly blocked tracks)
  const expLevel = clamp(settings.exploration ?? 0.25, 0, 1)
  let explore = 0
  if (blockPenalty === 0) {
    if (!isCached) {
      explore += 0.45 * expLevel
    }
    if (!recencyIndex.bySong.has(key)) {
      const lastPlayed = historyPlays?.lastAt ?? entry?.ts ?? 0
      const daysSilent = lastPlayed > 0 ? Math.min(30, Math.max(0, (now - lastPlayed) / 86400000)) : 14
      explore += (0.15 + (daysSilent / 30) * 0.25) * expLevel
    }
  }

  const simWeight = target.moodLock ? 1.55 : 1.15
  const smoothWeight = clamp(settings.smoothness ?? 0.35, 0, 1) * 0.75
  const total = simWeight * sim + smoothWeight * smooth + 0.75 * pref - 1.0 * fatigue - blockPenalty + explore

  return {
    total,
    feature,
    breakdown: { sim, smooth, pref, fatigue, blockPenalty, explore },
  }
}
