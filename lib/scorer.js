/**
 * Candidate track scoring (v0.2.1):
 * - Contextual style similarity (17 moods + Valence-Arousal + hierarchical tags + BPM)
 * - Bayesian Thompson Sampling (Beta posterior) for principled cold-start exploration
 * - Dual-scale Recency & Satiation decay (2h acute + 48h multi-day cooldown via neri.history)
 * - Pairwise redundancy metric for Maximal Marginal Relevance (MMR) diversity reranking
 * - Explicit CRDT tag/artist soft-blocking
 */

import { parseArtists, resolveSongFeature, songKey } from './features.js'

const clamp = (val, min, max) => Math.max(min, Math.min(max, val))

/**
 * Standard normal sample via Box-Muller transform.
 * @param {() => number} rng
 */
function sampleNormal(rng) {
  const u1 = clamp(rng(), 1e-7, 1 - 1e-7)
  const u2 = rng()
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
}

/**
 * Marsaglia & Tsang (2000) Gamma(shape, 1) sampler for shape > 0.
 * Fast, exact, pure JS — takes < 1.5ms for 1,000 tracks.
 * @param {number} shape
 * @param {() => number} rng
 */
function sampleGamma(shape, rng) {
  if (shape < 1) {
    const u = clamp(rng(), 1e-7, 1 - 1e-7)
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape)
  }
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (let guard = 0; guard < 32; guard += 1) {
    const x = sampleNormal(rng)
    const v = 1 + c * x
    if (v <= 0) continue
    const v3 = v * v * v
    const u = clamp(rng(), 1e-7, 1 - 1e-7)
    if (u < 1 - 0.0331 * x * x * x * x) return d * v3
    if (Math.log(u) < 0.5 * x * x + d * (1 - v3 + Math.log(v3))) return d * v3
  }
  return d
}

/**
 * Sample from Beta(alpha, beta) in [0, 1].
 * Unheard tracks start at Beta(1, 1) (uniform [0, 1]), naturally giving them
 * wide variance to surface without starving behind already-heard tracks.
 *
 * @param {number} alpha
 * @param {number} beta
 * @param {() => number} [rng]
 */
export function sampleBeta(alpha, beta, rng = Math.random) {
  const a = Math.max(0.1, alpha)
  const b = Math.max(0.1, beta)
  if (a === 1 && b === 1) return rng()
  const x = sampleGamma(a, rng)
  const y = sampleGamma(b, rng)
  const sum = x + y
  return sum > 0 ? clamp(x / sum, 0, 1) : 0.5
}

/**
 * Compute Bayesian Beta(alpha, beta) posterior parameters for a track.
 */
export function songPosterior(entry, historyPlays) {
  const cp = Math.min(8, Math.max(0, Number(entry?.cp) || 0))
  const sk = Math.min(10, Math.max(0, Number(entry?.sk) || 0))
  const favBonus = entry?.fav ? 1.5 : 0
  const histBonus = historyPlays?.plays > 0
    ? Math.min(2.0, Math.log1p(historyPlays.plays) * 0.55)
    : 0
  const alpha = 1.0 + cp + favBonus + histBonus
  const beta = 1.0 + sk * 1.6
  return { alpha, beta }
}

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
 * Pairwise redundancy between two tracks in [0, 1] for Maximal Marginal Relevance (MMR).
 * Penalizes consecutive same-artist, same-album, and near-identical sub-genre/mood clones
 * without preventing smooth mood flow across distinct artists and styles.
 *
 * @param {{ primary: string, albumKey: string, feature: any }} a
 * @param {{ primary: string, albumKey: string, feature: any }} b
 */
export function trackRedundancy(a, b) {
  if (!a || !b) return 0
  let red = 0
  if (a.primary && b.primary && a.primary === b.primary) red += 0.55
  if (a.albumKey && b.albumKey && a.albumKey === b.albumKey) red += 0.30

  if (a.feature && b.feature) {
    if (a.feature.hasMoods && b.feature.hasMoods) {
      const mSim = Math.max(0, cosineSimilarity(a.feature.moodVec, b.feature.moodVec))
      red += mSim * 0.22
    }
    if (a.feature.tagWeights.size > 0 && b.feature.tagWeights.size > 0) {
      let overlap = 0
      let denom = 0
      for (const [tag, w] of a.feature.tagWeights.entries()) {
        denom += w
        if (b.feature.tagWeights.has(tag)) overlap += Math.min(w, b.feature.tagWeights.get(tag))
      }
      if (denom > 0) red += (overlap / denom) * 0.25
    }
  }
  return clamp(red, 0, 1)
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
 * Score a single candidate song using:
 * 1. Contextual mood/tag/BPM similarity (with neutral prior for uncached tracks)
 * 2. Smoothness relative to the current song
 * 3. Bayesian Thompson Sampling posterior draw
 * 4. Softened long-term song/artist preference
 * 5. Dual-scale Recency & Satiation decay (2h acute + 48h multi-day cooldown)
 * 6. Explicit CRDT tag/artist soft-blocking
 */
export function scoreCandidate(ctx) {
  const {
    song,
    state,
    target,
    currentFeature,
    artistIndex,
    recencyIndex,
    historyPlays,
    settings,
    now,
    rng = Math.random,
  } = ctx

  const key = songKey(song)
  const entry = key ? state.songs[key] : null
  const { all: artists } = parseArtists(song?.artist)
  const { feature, isCached } = resolveSongFeature(state, song, artistIndex)
  const expLevel = clamp(settings.exploration ?? 0.25, 0, 1)

  // 1. Style similarity to target (uncached tracks get a mild optimistic neutral prior
  //    ONLY when a target taste signal exists and not mood-locked, so missing data is never
  //    favored over analyzed tracks during empty-profile cold start)
  const hasTargetSignal = Boolean(
    target.hasMoodSignal || target.hasTagSignal || target.energy !== null || target.bpm !== null,
  )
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
  } else if (!target.moodLock && hasTargetSignal) {
    // Optimistic Bayesian prior for unanalyzed tracks in the user's own playlist
    // so cached/previously-played tracks don't automatically crush unheard ones.
    sim = 0.50 + 0.22 * expLevel
  }

  // 2. Smoothness relative to the currently playing track
  const smooth = currentFeature && feature ? transitionSmoothness(currentFeature, feature) : 0

  // 3. Bayesian Thompson Sampling (Beta posterior draw centered in [-1, 1])
  const { alpha, beta } = songPosterior(entry, historyPlays)
  const tsDraw = sampleBeta(alpha, beta, rng)
  const thompson = (tsDraw - 0.5) * 2

  // 4. Softened preference (artist affinity + bounded song score; avoids double-counting plays)
  let pref = 0
  if (entry?.p) pref += clamp(entry.p / 2.5, -1.0, 1.0) * 0.45
  if (entry?.fav) pref += 0.20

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

  // 5. Dual-scale Recency & Satiation decay (Spotify "Fewer Repeats" inspired)
  let fatigue = 0
  const recSong = recencyIndex.bySong.get(key)
  const lastPlayedAt = Math.max(
    recSong?.time ?? 0,
    historyPlays?.lastAt ?? 0,
    Number.isFinite(entry?.lp) ? entry.lp : 0,
  )

  if (target.skippedKeys.has(key)) {
    fatigue += 1.65
  } else if (lastPlayedAt > 0) {
    const hoursAgo = Math.max(0, (now - lastPlayedAt) / 3600000)
    // Acute cooldown (2h half-life) prevents same-session repeats
    const acuteDecay = Math.exp(-hoursAgo / 2)
    // Multi-day satiation decay (72h half-life) prevents yesterday's tracks from hogging today's shuffle
    const multiDayDecay = Math.exp(-hoursAgo / 72)
    fatigue += 1.45 * acuteDecay + 0.95 * multiDayDecay

    if (hoursAgo < 168 && historyPlays?.plays > 1) {
      fatigue += Math.min(0.45, Math.log1p(historyPlays.plays) * 0.14) * Math.exp(-hoursAgo / 96)
    }

    if (recSong) {
      const recHoursAgo = Math.max(0, (now - (recSong.time ?? 0)) / 3600000)
      const recTimeDecay = Math.exp(-recHoursAgo / 72)
      const stepPenalty = Math.max(0, 1 - recSong.stepsAgo / 25) * recTimeDecay
      fatigue += 0.75 * stepPenalty
      if (recSong.signal < 0) fatigue += 0.50 * recTimeDecay
    }
  }

  for (const artist of artists) {
    if (target.skippedArtists.has(artist)) {
      fatigue += 0.55
      break
    }
    const recArtist = recencyIndex.byArtist.get(artist)
    if (recArtist && recArtist.stepsAgo <= 3) {
      const artHoursAgo = Math.max(0, (now - (recArtist.time ?? 0)) / 3600000)
      const artDecay = Math.exp(-artHoursAgo / 4)
      fatigue += 0.35 * (1 - recArtist.stepsAgo / 4) * artDecay
      break
    }
  }

  // 6. Explicit tag / artist soft-blocking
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

  // 7. Freshness / rediscovery bonus for unheard or 7+ day silent tracks
  let freshness = 0
  let daysSilent = 0
  if (blockPenalty === 0) {
    if (lastPlayedAt === 0) {
      freshness += (0.28 + 0.42 * expLevel) + (!isCached && hasTargetSignal ? 0.08 * expLevel : 0)
    } else {
      daysSilent = Math.max(0, (now - lastPlayedAt) / 86400000)
      if (daysSilent >= 7) {
        freshness += Math.min(1, (daysSilent - 7) / 21) * (0.20 + 0.26 * expLevel)
      }
    }
  }

  const simWeight = target.moodLock ? 2.15 : 1.25
  const prefWeight = target.moodLock ? 0.22 : 0.45
  const thompsonWeight = target.moodLock ? (0.20 + 0.25 * expLevel) : (0.36 + 0.58 * expLevel)
  const smoothWeight = clamp(settings.smoothness ?? 0.35, 0, 1) * 0.70

  const weighted = {
    sim: simWeight * sim,
    smooth: smoothWeight * smooth,
    thompson: thompsonWeight * thompson,
    pref: prefWeight * pref,
    fatigue: -fatigue,
    blockPenalty: -blockPenalty,
    freshness,
  }

  const total =
    weighted.sim +
    weighted.smooth +
    weighted.thompson +
    weighted.pref +
    weighted.fatigue +
    weighted.blockPenalty +
    weighted.freshness

  return {
    total,
    feature,
    isFresh: lastPlayedAt === 0,
    isCached,
    daysSilent,
    breakdown: { sim, smooth, thompson, pref, fatigue, blockPenalty, freshness, weighted },
  }
}

/**
 * Convert a scoreCandidate() result into top human-readable explanation factors
 * for the "Why This Track?" panel in the dashboard and player card.
 *
 * @param {ReturnType<typeof scoreCandidate>} scored
 * @param {{ moodLock?: any }} [opts]
 * @returns {Array<{ key: string, value: number, positive: boolean }>}
 */
export function explainScoreBreakdown(scored, opts = {}) {
  const w = scored?.breakdown?.weighted
  if (!w) return []

  const items = []
  if (Math.abs(w.sim) >= 0.08) {
    items.push({
      key: opts.moodLock ? 'moodLockMatch' : (scored.isCached ? 'moodMatch' : 'uncachedPrior'),
      value: Number(w.sim.toFixed(2)),
      positive: w.sim >= 0,
    })
  }
  if (w.freshness >= 0.08) {
    items.push({
      key: scored.isFresh ? 'freshDiscovery' : 'rediscovery',
      value: Number(w.freshness.toFixed(2)),
      positive: true,
    })
  }
  if (Math.abs(w.thompson) >= 0.08) {
    items.push({
      key: 'thompsonExplore',
      value: Number(w.thompson.toFixed(2)),
      positive: w.thompson >= 0,
    })
  }
  if (Math.abs(w.smooth) >= 0.06) {
    items.push({
      key: 'smoothTransition',
      value: Number(w.smooth.toFixed(2)),
      positive: w.smooth >= 0,
    })
  }
  if (Math.abs(w.pref) >= 0.08) {
    items.push({
      key: 'tasteAffinity',
      value: Number(w.pref.toFixed(2)),
      positive: w.pref >= 0,
    })
  }
  if (w.fatigue <= -0.08) {
    items.push({
      key: 'cooldownPenalty',
      value: Number(w.fatigue.toFixed(2)),
      positive: false,
    })
  }
  if (w.blockPenalty <= -0.08) {
    items.push({
      key: 'blockedPenalty',
      value: Number(w.blockPenalty.toFixed(2)),
      positive: false,
    })
  }
  if (Number.isFinite(w.artistGap) && w.artistGap <= -0.08) {
    items.push({
      key: 'artistGapPenalty',
      value: Number(w.artistGap.toFixed(2)),
      positive: false,
    })
  }
  if (Number.isFinite(w.mmr) && w.mmr <= -0.08) {
    items.push({
      key: 'mmrDiversity',
      value: Number(w.mmr.toFixed(2)),
      positive: false,
    })
  }

  items.sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
  return items.slice(0, 4)
}
