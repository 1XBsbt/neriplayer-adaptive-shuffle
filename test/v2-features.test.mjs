import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_SETTINGS, FEEDBACK } from '../lib/constants.js'
import { mergeAnalysisEntry } from '../lib/features.js'
import {
  buildTargetVector,
  lockMoodToSong,
  recordFeedback,
  setMoodLockPreset,
  toggleBlockedArtist,
  toggleBlockedTag,
} from '../lib/profile.js'
import { arrangeShuffleQueue } from '../lib/shuffle.js'
import { createEmptyState } from '../lib/storage.js'
import { buildCardContent, buildDashboardContent } from '../lib/ui.js'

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
  title: `Song ${id}`,
  artist,
  album: 'Album',
  durationMs: 200000,
  coverUrl: null,
})

test('preset mood lock overrides long-term energetic taste to surface calm tracks first', () => {
  const state = createEmptyState(1000)
  const songs = []
  for (let i = 0; i < 12; i += 1) {
    const s = makeSong(`rock_${i}`, `Rock_${i % 4}`)
    songs.push(s)
    mergeAnalysisEntry(state, { song: s, bpm: 160, climaxes: [], moods: [{ name: 'energetic', share: 1 }], tags: ['摇滚-日系摇滚'] }, 1000)
  }
  for (let i = 0; i < 12; i += 1) {
    const s = makeSong(`calm_${i}`, `Calm_${i % 4}`)
    songs.push(s)
    mergeAnalysisEntry(state, { song: s, bpm: 70, climaxes: [], moods: [{ name: 'calm', share: 0.7 }, { name: 'healing', share: 0.3 }], tags: ['原声带'] }, 1000)
  }

  // Strong energetic history
  for (let i = 0; i < 5; i += 1) {
    recordFeedback(state, { song: songs[i], signal: FEEDBACK.COMPLETE, kind: 'complete', now: 1000 + i * 1000 })
  }

  // Lock to 'calm' preset
  setMoodLockPreset(state, 'calm', 10000)
  const arranged = arrangeShuffleQueue({
    songs,
    index: 0,
    state,
    settings: { ...DEFAULT_SETTINGS, exploration: 0.1 },
    now: 11000,
    rng: mulberry32(11),
  })

  const top8 = arranged.slice(1, 9)
  const calmCount = top8.filter((s) => s.id.startsWith('calm_')).length
  assert.ok(calmCount >= 6, `expected >= 6 calm tracks in top 8 when locked to calm, got ${calmCount}`)
})

test('lockMoodToSong locks target vector to the chosen song mood and tags', () => {
  const state = createEmptyState(1000)
  const seed = makeSong('seed', 'Composer')
  mergeAnalysisEntry(state, {
    song: seed,
    bpm: 84,
    climaxes: [],
    moods: [{ name: 'dreamy', share: 0.6 }, { name: 'healing', share: 0.4 }],
    tags: ['二次元-游戏音乐'],
  }, 1000)

  lockMoodToSong(state, seed, 2000)
  const target = buildTargetVector(state, { now: 2500 })
  assert.equal(target.moodLock.kind, 'song')
  assert.equal(target.bpm, 84)
  assert.ok(target.tags.get('二次元-游戏音乐') > 0.5)
})

test('blocked tags and blocked artists are pushed to the back of the shuffled queue', () => {
  const state = createEmptyState(1000)
  const songs = []
  for (let i = 0; i < 8; i += 1) {
    const s = makeSong(`ktv_${i}`, `Singer_${i}`)
    songs.push(s)
    mergeAnalysisEntry(state, { song: s, bpm: 120, climaxes: [], moods: [{ name: 'happy', share: 1 }], tags: ['KTV'] }, 1000)
  }
  for (let i = 0; i < 8; i += 1) {
    const s = makeSong(`good_${i}`, i < 2 ? 'BlockedArtist' : `GoodArtist_${i}`)
    songs.push(s)
    mergeAnalysisEntry(state, { song: s, bpm: 120, climaxes: [], moods: [{ name: 'happy', share: 1 }], tags: ['流行-日本流行'] }, 1000)
  }

  toggleBlockedTag(state, 'KTV', 2000)
  toggleBlockedArtist(state, 'BlockedArtist', 2000)

  const arranged = arrangeShuffleQueue({
    songs,
    index: 15,
    state,
    settings: { ...DEFAULT_SETTINGS, exploration: 0.15 },
    now: 2500,
    rng: mulberry32(5),
  })

  const top5 = arranged.slice(1, 6)
  assert.equal(top5.filter((s) => s.id.startsWith('ktv_')).length, 0)
  assert.equal(top5.filter((s) => s.artist === 'BlockedArtist').length, 0)
})

test('buildDashboardContent and buildCardContent emit valid native NeriPlayer PageBlocks', async () => {
  const state = createEmptyState(1000)
  const s1 = makeSong(1, 'YOASOBI')
  mergeAnalysisEntry(state, { song: s1, bpm: 130, climaxes: [], moods: [{ name: 'energetic', share: 0.6 }, { name: 'happy', share: 0.4 }], tags: ['流行-日本流行'] }, 1000)
  recordFeedback(state, { song: s1, signal: FEEDBACK.COMPLETE, kind: 'complete', now: 1000 })
  recordFeedback(state, { song: s1, signal: FEEDBACK.QUICK_SKIP, kind: 'skip', now: 2000 })

  const t = (key) => key
  const dash = await buildDashboardContent({
    state,
    settings: DEFAULT_SETTINGS,
    syncConfig: { token: '', gistId: '', autoSync: false, lastSyncAt: 0 },
    currentSong: s1,
    hasRichBlocks: true,
    t,
    onMutate: async () => {},
    onCopySyncCode: async () => {},
    onImportSyncCode: async () => false,
    onConfigureGist: async () => false,
    onRunGistSync: async () => false,
    onResetSession: async () => {},
  })

  assert.ok(Array.isArray(dash.blocks))
  assert.ok(dash.blocks.some((b) => b.type === 'stats'))
  assert.ok(dash.blocks.some((b) => b.type === 'chips'))
  assert.ok(dash.blocks.some((b) => b.type === 'chart' && b.kind === 'donut'))
  assert.ok(dash.blocks.some((b) => b.type === 'buttons'))

  const cardBlocks = await buildCardContent({
    params: { song: s1 },
    state,
    settings: DEFAULT_SETTINGS,
    playlistCoverage: null,
    t,
    onMutate: async () => {},
    onResetSession: async () => {},
  })
  assert.ok(Array.isArray(cardBlocks))
  assert.ok(cardBlocks.length <= 4, `card must have <= 4 blocks, got ${cardBlocks.length}`)
})
