import assert from 'node:assert/strict'
import test from 'node:test'

import { SCHEMA_VERSION } from '../lib/constants.js'
import {
  buildArtistFeatureIndex,
  decodeEntryFeature,
  expandHierarchicalTags,
  mergeAnalysisEntry,
  parseArtists,
  resolveSongFeature,
  songKey,
} from '../lib/features.js'
import { createEmptyState, migrateState, pruneState } from '../lib/storage.js'

test('songKey distinguishes sources and bilibili partId', () => {
  assert.equal(songKey({ source: 'netease', id: '123' }), 'netease:123')
  assert.equal(songKey({ source: 'bilibili', id: 'av10', partId: '2' }), 'bilibili:av10:2')
})

test('parseArtists splits multi-artist strings cleanly', () => {
  const parsed = parseArtists('YOASOBI / Ayase & ikura')
  assert.equal(parsed.primary, 'yoasobi')
  assert.deepEqual(parsed.all, ['yoasobi', 'ayase', 'ikura'])
})

test('expandHierarchicalTags splits Category-Subcategory tags with soft parent weight', () => {
  const map = expandHierarchicalTags(['二次元-动漫主题曲', '流行-日本流行', '原声带'])
  assert.equal(map.get('二次元-动漫主题曲'), 1.0)
  assert.equal(map.get('二次元'), 0.4)
  assert.equal(map.get('流行-日本流行'), 1.0)
  assert.equal(map.get('流行'), 0.4)
  assert.equal(map.get('原声带'), 1.0)
})

test('mergeAnalysisEntry preserves prior fields across multi-stage audio.analysis events', () => {
  const state = createEmptyState(1000)
  const song = { source: 'netease', id: '42', title: 'Track', artist: 'Aimer', album: 'A', durationMs: 220000, coverUrl: null }

  // Stage 1: only BPM arrives
  const first = mergeAnalysisEntry(state, { song, bpm: 134.4, climaxes: [], moods: [], tags: [] }, 1000)
  assert.equal(first.hasInsight, true)
  assert.equal(state.songs['netease:42'].bpm, 134)

  // Stage 2: moods and tags arrive later
  mergeAnalysisEntry(state, {
    song,
    bpm: null,
    climaxes: [],
    moods: [
      { name: 'energetic', share: 0.6, energy: 0.78, brightness: 0.64 },
      { name: 'passionate', share: 0.4, energy: 0.80, brightness: 0.50 },
    ],
    tags: ['摇滚-日系摇滚', '二次元-动漫主题曲'],
  }, 2000)

  const decoded = decodeEntryFeature(state, state.songs['netease:42'])
  assert.ok(decoded)
  assert.equal(decoded.bpm, 134)
  assert.equal(decoded.hasMoods, true)
  assert.ok(decoded.energy > 0.75)
  assert.equal(decoded.tagWeights.get('摇滚-日系摇滚'), 1.0)
  assert.equal(decoded.tagWeights.get('摇滚'), 0.4)
})

test('resolveSongFeature falls back to same-artist average for uncached songs', () => {
  const state = createEmptyState(1000)
  const known = { source: 'netease', id: '1', title: 'S1', artist: 'Yorushika', album: '', durationMs: 200000, coverUrl: null }
  const unseen = { source: 'netease', id: '2', title: 'S2', artist: 'Yorushika', album: '', durationMs: 210000, coverUrl: null }

  mergeAnalysisEntry(state, {
    song: known,
    bpm: 120,
    climaxes: [],
    moods: [{ name: 'longing', share: 1.0, energy: 0.36, brightness: 0.34 }],
    tags: ['流行-日本流行'],
  }, 1000)

  const artistIndex = buildArtistFeatureIndex(state)
  const resolved = resolveSongFeature(state, unseen, artistIndex)
  assert.equal(resolved.isCached, false)
  assert.equal(resolved.isInferred, true)
  assert.ok(resolved.feature)
  assert.ok(resolved.feature.confidence < 1.0)
  assert.equal(resolved.feature.tagWeights.get('流行-日本流行'), 1.0)
})

test('pruneState enforces byte budget and migrateState survives corrupted input', () => {
  const clean = migrateState(null)
  assert.equal(clean.v, SCHEMA_VERSION)

  const state = createEmptyState(1000)
  for (let i = 0; i < 600; i += 1) {
    state.songs[`netease:${i}`] = { a: `artist_${i % 40}`, e: 50, b: 50, bpm: 120, m: [0, 60, 1, 40], t: [0], ts: 1000 + i }
  }
  pruneState(state, 20 * 1024)
  assert.ok(JSON.stringify(state).length <= 20 * 1024)
})
