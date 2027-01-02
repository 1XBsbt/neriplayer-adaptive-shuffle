/**
 * Offline adaptive shuffle simulator & benchmark.
 * Simulates a realistic 300-track multi-genre playlist, sudden mood shifts,
 * cold-start unanalyzed tracks, and 1,000-track latency.
 */

import { DEFAULT_SETTINGS, FEEDBACK } from '../lib/constants.js'
import { mergeAnalysisEntry } from '../lib/features.js'
import { recordFeedback } from '../lib/profile.js'
import { arrangeShuffleQueue, pickAdaptiveNext } from '../lib/shuffle.js'
import { createEmptyState } from '../lib/storage.js'

const CLUSTERS = [
  { name: 'jrock_anime', bpm: 158, moods: [{ name: 'energetic', share: 0.65 }, { name: 'passionate', share: 0.35 }], tags: ['摇滚-日系摇滚', '二次元-动漫主题曲'] },
  { name: 'jpop_bright', bpm: 126, moods: [{ name: 'happy', share: 0.6 }, { name: 'sweet', share: 0.4 }], tags: ['流行-日本流行', '二次元-动漫原声'] },
  { name: 'healing_ost', bpm: 78, moods: [{ name: 'healing', share: 0.55 }, { name: 'calm', share: 0.45 }], tags: ['原声带-动漫原声', '二次元-游戏音乐'] },
  { name: 'melancholy', bpm: 70, moods: [{ name: 'longing', share: 0.5 }, { name: 'sad', share: 0.5 }], tags: ['流行-华语流行', '民谣-伤感'] },
  { name: 'synth_elec', bpm: 132, moods: [{ name: 'confident', share: 0.6 }, { name: 'euphoric', share: 0.4 }], tags: ['电子-合成器浪潮', '二次元-游戏音乐'] },
]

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

const rng = mulberry32(2026)
const state = createEmptyState(1_000_000)
const library = []

// 300 songs: 70% already analyzed, 30% cold-start unanalyzed
for (let i = 0; i < 300; i += 1) {
  const cluster = CLUSTERS[i % CLUSTERS.length]
  const song = {
    source: 'netease',
    id: `sim_${i}`,
    title: `${cluster.name}_${i}`,
    artist: `${cluster.name}_Artist_${i % 12}`,
    album: `Album_${i % 20}`,
    durationMs: 210000,
    coverUrl: null,
    _cluster: cluster.name,
  }
  library.push(song)
  if (i % 10 < 7) {
    mergeAnalysisEntry(state, {
      song,
      bpm: cluster.bpm + ((i % 7) - 3) * 2,
      climaxes: [],
      moods: cluster.moods,
      tags: cluster.tags,
    }, 1_000_000)
  }
}

// Phase A: User listens to 8 energetic J-Rock / J-Pop tracks
let now = 1_000_000
for (let i = 0; i < 8; i += 1) {
  const track = library.find((s) => s._cluster === (i % 2 === 0 ? 'jrock_anime' : 'jpop_bright') && !state.recent.some((r) => r.k === `netease:${s.id}`))
  recordFeedback(state, { song: track, signal: FEEDBACK.COMPLETE, kind: 'complete', now })
  now += 210_000
}

const energeticQueue = arrangeShuffleQueue({
  songs: library,
  index: 0,
  state,
  settings: DEFAULT_SETTINGS,
  now,
  rng,
})
const top20PhaseA = energeticQueue.slice(1, 21)
const energeticRatio = top20PhaseA.filter((s) => s._cluster === 'jrock_anime' || s._cluster === 'jpop_bright').length / 20
let backToBack = 0
for (let i = 1; i < top20PhaseA.length; i += 1) {
  if (top20PhaseA[i].artist === top20PhaseA[i - 1].artist) backToBack += 1
}

// Phase B: Late at night, user suddenly skips 3 high-energy tracks and finishes 2 healing OSTs
now += 4 * 3600 * 1000
const skips = library.filter((s) => s._cluster === 'jrock_anime').slice(10, 13)
for (const s of skips) {
  recordFeedback(state, { song: s, signal: FEEDBACK.QUICK_SKIP, kind: 'skip', now })
  now += 8_000
}
const calmPicks = library.filter((s) => s._cluster === 'healing_ost').slice(0, 2)
for (const s of calmPicks) {
  recordFeedback(state, { song: s, signal: FEEDBACK.COMPLETE, kind: 'complete', now })
  now += 210_000
}

let healingNextHits = 0
for (let step = 0; step < 20; step += 1) {
  const next = pickAdaptiveNext({
    currentSong: calmPicks[1],
    queueItems: library,
    currentIndex: 0,
    state,
    settings: DEFAULT_SETTINGS,
    now,
    rng,
  })
  if (next._cluster === 'healing_ost' || next._cluster === 'melancholy') healingNextHits += 1
}

// Phase C: 1,000-track benchmark & storage size check
const bigPlaylist = Array.from({ length: 1000 }, (_, i) => ({
  ...library[i % library.length],
  id: `bench_${i}`,
}))
const t0 = performance.now()
arrangeShuffleQueue({ songs: bigPlaylist, index: 0, state, settings: DEFAULT_SETTINGS, now, rng })
const benchMs = performance.now() - t0
const storageBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')

console.log('=== Adaptive Shuffle Offline Simulation ===')
console.log(`Phase A (Energetic taste) Top-20 match rate : ${(energeticRatio * 100).toFixed(0)}% (back-to-back artists: ${backToBack})`)
console.log(`Phase B (Post-skip mood shift) Calm hit rate: ${healingNextHits}/20 (${((healingNextHits / 20) * 100).toFixed(0)}%)`)
console.log(`Phase C (1,000-track queue.transform)       : ${benchMs.toFixed(1)} ms`)
console.log(`Serialized state size (210 cached tracks)   : ${(storageBytes / 1024).toFixed(1)} KB`)

// Phase D & E: Cold-start unheard exposure & next-day repeat rate (300-track realistic playlist)
const day1 = 50_000_000
const day2 = day1 + 16 * 3600 * 1000
const mixState = createEmptyState(day1)
const mixHistory = new Map()
const mixSongs = Array.from({ length: 300 }, (_, i) => ({
  source: 'netease',
  id: `mix_${i}`,
  title: `MixTrack_${i}`,
  artist: `MixArtist_${i % 45}`,
  album: `MixAlbum_${i % 60}`,
  durationMs: 210000,
  coverUrl: null,
}))

// 40 tracks already heard & analyzed on Day 1; 260 tracks completely unheard
for (let i = 0; i < 40; i += 1) {
  const s = mixSongs[i]
  const cluster = CLUSTERS[i % 2]
  mergeAnalysisEntry(mixState, { song: s, bpm: cluster.bpm, climaxes: [], moods: cluster.moods, tags: cluster.tags }, day1)
  recordFeedback(mixState, { song: s, signal: FEEDBACK.COMPLETE, kind: 'complete', now: day1 + i * 2000 })
  mixHistory.set(`netease:${s.id}`, { plays: 4, listenMs: 840000, firstAt: day1 - 86400000, lastAt: day1 })
}

const day2Queue = arrangeShuffleQueue({
  songs: mixSongs,
  index: 0,
  state: mixState,
  historyMap: mixHistory,
  settings: DEFAULT_SETTINGS,
  now: day2,
  rng,
})
const day2Top20 = day2Queue.slice(1, 21)
const unheardExposure = day2Top20.filter((s) => Number(s.id.slice(4)) >= 40).length
const nextDayRepeats = day2Top20.filter((s) => Number(s.id.slice(4)) < 40).length
let tailClumps = 0
for (let i = 41; i < day2Queue.length; i += 1) {
  if (day2Queue[i].artist === day2Queue[i - 1].artist) tailClumps += 1
}

console.log(`Phase D (300-track cold-start) Unheard Top-20: ${unheardExposure}/20 (${((unheardExposure / 20) * 100).toFixed(0)}%)`)
console.log(`Phase E (16h later next-day) Repeat rate     : ${nextDayRepeats}/20 (${((nextDayRepeats / 20) * 100).toFixed(0)}%) | tail artist clumps: ${tailClumps}`)

// Phase F: Real-world 350-track playlist where only 80 tracks have cached audio.analysis (played yesterday)
const realDay1 = 80_000_000
const realDay2 = realDay1 + 24 * 3600 * 1000
const realState = createEmptyState(realDay1)
const realHistory = new Map()
const realSongs = Array.from({ length: 350 }, (_, i) => ({
  source: 'netease',
  id: `real_${i}`,
  title: `RealTrack_${i}`,
  artist: `RealArtist_${i % 50}`,
  album: `RealAlbum_${i % 70}`,
  durationMs: 210000,
  coverUrl: null,
}))
for (let i = 0; i < 80; i += 1) {
  const s = realSongs[i]
  const cluster = CLUSTERS[i % 2]
  mergeAnalysisEntry(realState, { song: s, bpm: cluster.bpm, climaxes: [], moods: cluster.moods, tags: cluster.tags }, realDay1)
  recordFeedback(realState, { song: s, signal: FEEDBACK.COMPLETE, kind: 'complete', now: realDay1 + i * 1500 })
  realHistory.set(`netease:${s.id}`, { plays: 6, listenMs: 1_260_000, firstAt: realDay1 - 86400000 * 5, lastAt: realDay1 })
}
const realQueue = arrangeShuffleQueue({
  songs: realSongs,
  index: 0,
  state: realState,
  historyMap: realHistory,
  settings: DEFAULT_SETTINGS,
  now: realDay2,
  rng,
})
const realTop20 = realQueue.slice(1, 21)
const realUnheard = realTop20.filter((s) => Number(s.id.slice(5)) >= 80).length
console.log(`Phase F (350-track 80 cached / 270 uncached) : Unheard Top-20 ${realUnheard}/20 (${((realUnheard / 20) * 100).toFixed(0)}%)`)
