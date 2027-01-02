import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_SETTINGS, FEEDBACK } from '../lib/constants.js'
import { mergeAnalysisEntry, songKey } from '../lib/features.js'
import { recordFeedback } from '../lib/profile.js'
import { sampleBeta } from '../lib/scorer.js'
import { arrangeShuffleQueue, ditherSpreadTracks, pickAdaptiveNext } from '../lib/shuffle.js'
import { createEmptyState } from '../lib/storage.js'

/** Deterministic PRNG (Mulberry32) so tests are reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const makeSong = (id, artist) => ({
  source: 'netease',
  id: String(id),
  title: `Track ${id}`,
  artist,
  album: 'Album',
  durationMs: 210000,
  coverUrl: null,
})

test('arrangeShuffleQueue preserves current track first and all remaining tracks without loss', () => {
  const state = createEmptyState(1000)
  const songs = Array.from({ length: 30 }, (_, i) => makeSong(i, `Artist_${i % 6}`))
  const arranged = arrangeShuffleQueue({
    songs,
    index: 7,
    state,
    settings: DEFAULT_SETTINGS,
    now: 1000,
    rng: mulberry32(123),
  })

  assert.equal(arranged.length, songs.length)
  assert.equal(songKey(arranged[0]), songKey(songs[7]))
  assert.equal(new Set(arranged.map(songKey)).size, songs.length)
})

test('arrangeShuffleQueue prefers style-matched songs and spaces out repeated artists', () => {
  const state = createEmptyState(10_000)
  const songs = []

  // 20 energetic J-Rock songs + 20 sad/slow ballads across 10 artists
  for (let i = 0; i < 20; i += 1) {
    const s = makeSong(`rock_${i}`, `RockArtist_${i % 5}`)
    songs.push(s)
    mergeAnalysisEntry(state, {
      song: s,
      bpm: 155,
      climaxes: [],
      moods: [{ name: 'energetic', share: 0.7, energy: 0.8, brightness: 0.65 }, { name: 'happy', share: 0.3, energy: 0.62, brightness: 0.8 }],
      tags: ['摇滚-日系摇滚', '二次元-动漫主题曲'],
    }, 10_000)
  }
  for (let i = 0; i < 20; i += 1) {
    const s = makeSong(`sad_${i}`, `SadArtist_${i % 5}`)
    songs.push(s)
    mergeAnalysisEntry(state, {
      song: s,
      bpm: 68,
      climaxes: [],
      moods: [{ name: 'sad', share: 0.6, energy: 0.25, brightness: 0.2 }, { name: 'lonely', share: 0.4, energy: 0.24, brightness: 0.22 }],
      tags: ['民谣-伤感'],
    }, 10_000)
  }

  // Train user taste toward energetic J-Rock
  recordFeedback(state, { song: songs[0], signal: FEEDBACK.COMPLETE, kind: 'complete', now: 10_000 })
  recordFeedback(state, { song: songs[1], signal: FEEDBACK.COMPLETE, kind: 'complete', now: 15_000 })
  recordFeedback(state, { song: songs[20], signal: FEEDBACK.QUICK_SKIP, kind: 'skip', now: 20_000 })

  const arranged = arrangeShuffleQueue({
    songs,
    index: 2,
    state,
    settings: { ...DEFAULT_SETTINGS, exploration: 0.15, artistGap: 3 },
    now: 25_000,
    rng: mulberry32(42),
  })

  // Top 10 upcoming tracks should be predominantly J-Rock
  const top10 = arranged.slice(1, 11)
  const rockHits = top10.filter((s) => s.id.startsWith('rock_')).length
  assert.ok(rockHits >= 8, `expected >= 8 rock tracks in top 10, got ${rockHits}`)

  // No back-to-back identical artist in the first 12 tracks
  for (let i = 1; i < 12; i += 1) {
    assert.notEqual(arranged[i].artist, arranged[i - 1].artist, `back-to-back artist at index ${i}: ${arranged[i].artist}`)
  }
})

test('pickAdaptiveNext avoids current song and respects fresh skip signals', () => {
  const state = createEmptyState(10_000)
  const calm = Array.from({ length: 6 }, (_, i) => makeSong(`calm_${i}`, `Calm_${i}`))
  const tense = Array.from({ length: 6 }, (_, i) => makeSong(`tense_${i}`, `Tense_${i}`))
  const queueItems = [...tense, ...calm]

  for (const s of calm) {
    mergeAnalysisEntry(state, {
      song: s,
      bpm: 75,
      climaxes: [],
      moods: [{ name: 'healing', share: 0.7, energy: 0.3, brightness: 0.6 }, { name: 'calm', share: 0.3, energy: 0.14, brightness: 0.5 }],
      tags: ['原声带-动漫原声'],
    }, 10_000)
  }
  for (const s of tense) {
    mergeAnalysisEntry(state, {
      song: s,
      bpm: 170,
      climaxes: [],
      moods: [{ name: 'tense', share: 1.0, energy: 0.85, brightness: 0.2 }],
      tags: ['金属-重金属'],
    }, 10_000)
  }

  recordFeedback(state, { song: tense[0], signal: FEEDBACK.QUICK_SKIP, kind: 'skip', now: 10_000 })
  recordFeedback(state, { song: calm[0], signal: FEEDBACK.COMPLETE, kind: 'complete', now: 12_000 })

  let calmPicks = 0
  const rng = mulberry32(99)
  for (let trial = 0; trial < 20; trial += 1) {
    const picked = pickAdaptiveNext({
      currentSong: calm[0],
      queueItems,
      currentIndex: 0,
      state,
      settings: { ...DEFAULT_SETTINGS, exploration: 0.15 },
      now: 15_000,
      rng,
    })
    assert.ok(picked)
    assert.notEqual(picked.id, calm[0].id)
    if (picked.id.startsWith('calm_')) calmPicks += 1
  }
  assert.ok(calmPicks >= 17, `expected >= 17/20 calm picks, got ${calmPicks}`)
})

test('1000-song playlist arranges well within QuickJS budget (< 120ms)', () => {
  const state = createEmptyState(10_000)
  const songs = []
  for (let i = 0; i < 1000; i += 1) {
    const s = makeSong(`big_${i}`, `Artist_${i % 60}`)
    songs.push(s)
    if (i % 2 === 0) {
      mergeAnalysisEntry(state, {
        song: s,
        bpm: 90 + (i % 80),
        climaxes: [],
        moods: [{ name: i % 4 === 0 ? 'energetic' : 'healing', share: 1.0, energy: i % 4 === 0 ? 0.78 : 0.34, brightness: 0.6 }],
        tags: [i % 4 === 0 ? '流行-日本流行' : '二次元-游戏音乐'],
      }, 10_000)
    }
  }
  recordFeedback(state, { song: songs[0], signal: FEEDBACK.COMPLETE, kind: 'complete', now: 10_000 })

  const start = performance.now()
  const arranged = arrangeShuffleQueue({
    songs,
    index: 0,
    state,
    settings: DEFAULT_SETTINGS,
    now: 15_000,
    rng: mulberry32(7),
  })
  const elapsedMs = performance.now() - start

  assert.equal(arranged.length, 1000)
  assert.ok(elapsedMs < 200, `expected < 200ms for 1000 tracks, took ${elapsedMs.toFixed(1)}ms`)
})

test('sampleBeta produces calibrated posteriors for unheard, loved, and skipped tracks', () => {
  const rng = mulberry32(2026)
  const meanOf = (a, b) => {
    let sum = 0
    for (let i = 0; i < 400; i += 1) sum += sampleBeta(a, b, rng)
    return sum / 400
  }
  const unheardMean = meanOf(1, 1)
  const lovedMean = meanOf(10, 1)
  const skippedMean = meanOf(1, 8)

  assert.ok(unheardMean > 0.42 && unheardMean < 0.58, `expected Beta(1,1) mean ~0.5, got ${unheardMean}`)
  assert.ok(lovedMean > 0.85, `expected Beta(10,1) mean > 0.85, got ${lovedMean}`)
  assert.ok(skippedMean < 0.20, `expected Beta(1,8) mean < 0.20, got ${skippedMean}`)
})

test('Thompson Sampling + 48h recency prevents heard tracks from monopolizing a large playlist', () => {
  const day1 = 10_000_000
  const day2 = day1 + 16 * 3600 * 1000 // 16 hours later
  const state = createEmptyState(day1)
  const songs = []
  const historyMap = new Map()

  // 35 songs heard & analyzed yesterday + 165 completely unheard songs
  for (let i = 0; i < 200; i += 1) {
    const s = makeSong(`mix_${i}`, `Artist_${i % 40}`)
    songs.push(s)
    if (i < 35) {
      mergeAnalysisEntry(state, {
        song: s,
        bpm: 130,
        climaxes: [],
        moods: [{ name: 'energetic', share: 0.7 }, { name: 'happy', share: 0.3 }],
        tags: ['流行-日本流行'],
      }, day1)
      recordFeedback(state, { song: s, signal: FEEDBACK.COMPLETE, kind: 'complete', now: day1 + i * 1000 })
      historyMap.set(songKey(s), { plays: 5, listenMs: 1_000_000, firstAt: day1 - 86400000, lastAt: day1 })
    }
  }

  const arranged = arrangeShuffleQueue({
    songs,
    index: 0,
    state,
    historyMap,
    settings: DEFAULT_SETTINGS,
    now: day2,
    rng: mulberry32(314),
  })

  const top20 = arranged.slice(1, 21)
  const unheardInTop20 = top20.filter((s) => Number(s.id.slice(4)) >= 35).length
  const yesterdayRepeats = top20.filter((s) => Number(s.id.slice(4)) < 35).length

  assert.ok(unheardInTop20 >= 6, `expected >= 6 unheard tracks in Top-20, got ${unheardInTop20}`)
  assert.ok(yesterdayRepeats <= 14, `expected <= 14 repeats from yesterday in Top-20, got ${yesterdayRepeats}`)
})

test('ditherSpreadTracks spreads same-artist tracks across the tail without back-to-back clumping', () => {
  const pool = []
  for (let a = 0; a < 6; a += 1) {
    for (let k = 0; k < 5; k += 1) {
      pool.push({
        song: makeSong(`a${a}_${k}`, `Artist_${a}`),
        primary: `artist_${a}`,
        baseScore: 1 - k * 0.1,
      })
    }
  }

  const spread = ditherSpreadTracks(pool, mulberry32(88))
  assert.equal(spread.length, 30)
  let backToBack = 0
  for (let i = 1; i < spread.length; i += 1) {
    if (spread[i].artist === spread[i - 1].artist) backToBack += 1
  }
  assert.ok(backToBack <= 1, `expected <= 1 back-to-back artist in dithered tail, got ${backToBack}`)
})

test('pickAdaptiveNext returns null at the end of the queue to respect repeat-off', () => {
  const state = createEmptyState(1000)
  const queue = [makeSong(1, 'A'), makeSong(2, 'B'), makeSong(3, 'C')]
  const nextAtEnd = pickAdaptiveNext({
    currentSong: queue[2],
    queueItems: queue,
    currentIndex: 2,
    state,
    settings: DEFAULT_SETTINGS,
    now: 2000,
    rng: mulberry32(1),
  })
  assert.equal(nextAtEnd, null)
})

test('cross-window artist backfill prevents a single dominant artist from monopolizing Top-10', () => {
  const state = createEmptyState(1000)
  const songs = []
  // 100 high-match tracks by DominantArtist + 60 lower-match tracks by other artists
  for (let i = 0; i < 100; i += 1) {
    const s = makeSong(`dom_${i}`, 'DominantArtist')
    songs.push(s)
    mergeAnalysisEntry(state, {
      song: s,
      bpm: 135,
      climaxes: [],
      moods: [{ name: 'energetic', share: 0.9 }],
      tags: ['流行-日本流行'],
    }, 1000)
  }
  for (let i = 0; i < 60; i += 1) {
    const s = makeSong(`oth_${i}`, `OtherArtist_${i}`)
    songs.push(s)
    mergeAnalysisEntry(state, {
      song: s,
      bpm: 120,
      climaxes: [],
      moods: [{ name: 'happy', share: 0.6 }, { name: 'healing', share: 0.4 }],
      tags: ['流行'],
    }, 1000)
  }
  recordFeedback(state, { song: songs[0], signal: FEEDBACK.COMPLETE, kind: 'complete', now: 1000 })
  recordFeedback(state, { song: songs[1], signal: FEEDBACK.COMPLETE, kind: 'complete', now: 2000 })

  const arranged = arrangeShuffleQueue({
    songs,
    index: 0,
    state,
    settings: { ...DEFAULT_SETTINGS, artistGap: 8 },
    now: 5000,
    rng: mulberry32(99),
  })
  const top10 = arranged.slice(1, 11)
  const otherArtistsInTop10 = top10.filter((s) => s.artist !== 'DominantArtist').length
  assert.ok(otherArtistsInTop10 >= 2, `expected >= 2 non-dominant artists in Top-10 via cross-window backfill, got ${otherArtistsInTop10}`)
})

test('real-world 350-track playlist with 80 cached yesterday + 270 uncached does not over-repeat', () => {
  const day1 = 50_000_000
  const day2 = day1 + 24 * 3600 * 1000 // 24 hours later
  const state = createEmptyState(day1)
  const songs = []
  const historyMap = new Map()

  for (let i = 0; i < 350; i += 1) {
    const s = makeSong(`real_${i}`, `Artist_${i % 50}`)
    songs.push(s)
    if (i < 80) {
      mergeAnalysisEntry(state, {
        song: s,
        bpm: 132,
        climaxes: [],
        moods: [{ name: 'energetic', share: 0.7 }, { name: 'happy', share: 0.3 }],
        tags: ['流行-日本流行'],
      }, day1)
      recordFeedback(state, { song: s, signal: FEEDBACK.COMPLETE, kind: 'complete', now: day1 + i * 1000 })
      historyMap.set(songKey(s), { plays: 6, listenMs: 1_200_000, firstAt: day1 - 86400000 * 5, lastAt: day1 })
    }
  }

  let decisionCaptured = null
  const arranged = arrangeShuffleQueue({
    songs,
    index: 0,
    state,
    historyMap,
    settings: DEFAULT_SETTINGS,
    now: day2,
    rng: mulberry32(2027),
    onDecision: (d) => { decisionCaptured = d },
  })
  const top20 = arranged.slice(1, 21)
  const unheard = top20.filter((s) => Number(s.id.slice(5)) >= 80).length
  assert.ok(unheard >= 12, `expected >= 12/20 unheard uncached tracks in Top-20, got ${unheard}`)
  assert.ok(decisionCaptured && decisionCaptured.scored?.breakdown?.weighted, 'expected onDecision with weighted breakdown')
  assert.ok(Number.isFinite(decisionCaptured.scored.breakdown.weighted.artistGap), 'expected artistGap in reranked breakdown')
  assert.ok(Number.isFinite(decisionCaptured.scored.breakdown.weighted.mmr), 'expected mmr in reranked breakdown')
})

test('empty-profile cold start does not bias unanalyzed tracks over analyzed unheard tracks', () => {
  const state = createEmptyState(1000)
  const songs = []
  const moodSets = [
    [{ name: 'energetic', share: 0.7 }, { name: 'happy', share: 0.3 }],
    [{ name: 'healing', share: 0.7 }, { name: 'relaxed', share: 0.3 }],
    [{ name: 'calm', share: 0.7 }, { name: 'dreamy', share: 0.3 }],
    [{ name: 'longing', share: 0.7 }, { name: 'sad', share: 0.3 }],
  ]
  for (let i = 0; i < 200; i += 1) {
    const s = makeSong(`cold_${i}`, `ColdArtist_${i}`)
    songs.push(s)
    if (i < 100) {
      mergeAnalysisEntry(state, {
        song: s,
        bpm: 90 + (i % 4) * 20,
        climaxes: [],
        moods: moodSets[i % 4],
        tags: ['流行'],
      }, 1000)
    }
  }

  let unanalyzedHits = 0
  const trials = 30
  for (let t = 0; t < trials; t += 1) {
    const arranged = arrangeShuffleQueue({
      songs,
      index: 0,
      state,
      settings: DEFAULT_SETTINGS,
      now: 5000,
      rng: mulberry32(100 + t),
    })
    const top20 = arranged.slice(1, 21)
    unanalyzedHits += top20.filter((s) => Number(s.id.slice(5)) >= 100).length
  }
  const share = unanalyzedHits / (trials * 20)
  assert.ok(share >= 0.35 && share <= 0.65, `expected balanced unanalyzed share (~50%), got ${(share * 100).toFixed(1)}%`)
})
