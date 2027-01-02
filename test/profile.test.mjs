import assert from 'node:assert/strict'
import test from 'node:test'

import { FEEDBACK, MOOD_INDEX } from '../lib/constants.js'
import { mergeAnalysisEntry } from '../lib/features.js'
import {
  backfillRecentAnalysis,
  bootstrapFromHistory,
  buildTargetVector,
  classifyFinishedFeedback,
  lockMoodToSong,
  readHistoryMap,
  recordFavorite,
  recordFeedback,
  softenSessionForNewQueue,
} from '../lib/profile.js'
import { buildRecencyIndex, explainScoreBreakdown, scoreCandidate } from '../lib/scorer.js'
import { createEmptyState, createStore } from '../lib/storage.js'

const makeSong = (id, artist = 'Artist', durationMs = 200000) => ({
  source: 'netease',
  id: String(id),
  title: `Song ${id}`,
  artist,
  album: 'Album',
  durationMs,
  coverUrl: null,
})

test('classifyFinishedFeedback distinguishes complete, partial, and quick skip', () => {
  const song = makeSong(1, 'A', 200000)
  assert.equal(classifyFinishedFeedback({ song, playedMs: 200000, completed: true }).kind, 'complete')
  assert.equal(classifyFinishedFeedback({ song, playedMs: 170000, completed: false }).kind, 'complete')
  assert.equal(classifyFinishedFeedback({ song, playedMs: 8000, completed: false }).kind, 'skip')
  assert.equal(classifyFinishedFeedback({ song, playedMs: 100000, completed: false }).kind, 'partial')
  assert.equal(classifyFinishedFeedback({ song, playedMs: 400, completed: false }).kind, 'ignore')
})

test('short-term session skips rapidly shift target vector away from energetic toward calm', () => {
  const state = createEmptyState(10_000)
  const rockSongs = [makeSong(1, 'RockBand'), makeSong(2, 'RockBand'), makeSong(3, 'RockBand')]
  const calmSong = makeSong(10, 'PianoArtist')

  for (const s of rockSongs) {
    mergeAnalysisEntry(state, {
      song: s,
      bpm: 165,
      climaxes: [],
      moods: [{ name: 'energetic', share: 0.7, energy: 0.85, brightness: 0.7 }, { name: 'euphoric', share: 0.3, energy: 0.9, brightness: 0.66 }],
      tags: ['摇滚-日系摇滚'],
    }, 10_000)
  }
  mergeAnalysisEntry(state, {
    song: calmSong,
    bpm: 72,
    climaxes: [],
    moods: [{ name: 'calm', share: 0.6, energy: 0.14, brightness: 0.5 }, { name: 'healing', share: 0.4, energy: 0.34, brightness: 0.6 }],
    tags: ['原声带'],
  }, 10_000)

  // Build strong long-term energetic rock taste (old session, 2 hours ago)
  const oldTime = 10_000
  for (let i = 0; i < 6; i += 1) {
    recordFeedback(state, { song: rockSongs[i % 3], signal: FEEDBACK.COMPLETE, kind: 'complete', now: oldTime + i * 1000 })
  }
  const longTarget = buildTargetVector(state, { sessionBalance: 0.65, now: oldTime + 3 * 3600 * 1000 })
  assert.ok(longTarget.energy > 0.7, `expected energetic long-term profile, got ${longTarget.energy}`)

  // New session: user skips two energetic rock tracks and completes one calm track
  const now = oldTime + 3 * 3600 * 1000
  recordFeedback(state, { song: rockSongs[0], signal: FEEDBACK.QUICK_SKIP, kind: 'skip', now })
  recordFeedback(state, { song: rockSongs[1], signal: FEEDBACK.QUICK_SKIP, kind: 'skip', now: now + 5000 })
  recordFeedback(state, { song: calmSong, signal: FEEDBACK.COMPLETE, kind: 'complete', now: now + 20000 })

  const shifted = buildTargetVector(state, { sessionBalance: 0.7, now: now + 25000 })
  assert.ok(shifted.energy < longTarget.energy - 0.25, `expected energy drop from ${longTarget.energy} to < ${longTarget.energy - 0.25}, got ${shifted.energy}`)
  assert.ok(shifted.moods[MOOD_INDEX.calm] > shifted.moods[MOOD_INDEX.energetic])
  assert.ok(shifted.skippedKeys.has('netease:1'))
})

test('bootstrapFromHistory seeds artists, songs, and favorites once', async () => {
  const state = createEmptyState(1000)
  const mockHistory = {
    artists: async () => ({ items: [{ name: 'Aimer', plays: 25, listenMs: 90 * 60000 }] }),
    songs: async () => ({ items: [{ song: makeSong(99, 'Aimer'), plays: 12, listenMs: 40 * 60000, lastAt: 900 }] }),
  }
  const mockLibrary = {
    playlists: async () => [{ id: 'fav', title: 'Favorites', songCount: 1, favorites: true }],
    songs: async () => [makeSong(99, 'Aimer')],
  }

  const changed = await bootstrapFromHistory(state, mockHistory, mockLibrary, 1000)
  assert.equal(changed, true)
  assert.equal(state.bootstrapped, true)
  assert.ok(state.artists.aimer.s > 0.5)
  assert.equal(state.songs['netease:99'].fav, 1)

  // Calling again is a no-op
  assert.equal(await bootstrapFromHistory(state, mockHistory, mockLibrary, 2000), false)
})

test('recordFavorite marks and unmarks favorite flag and updates affinity', () => {
  const state = createEmptyState(1000)
  const song = makeSong(7, 'RADWIMPS')
  recordFavorite(state, { song, favorite: true, now: 1000 })
  assert.equal(state.songs['netease:7'].fav, 1)
  assert.ok(state.songs['netease:7'].p > 0)

  recordFavorite(state, { song, favorite: false, now: 2000 })
  assert.equal(state.songs['netease:7'].fav, 0)
})

test('readHistoryMap chunks queries by 500 so large playlists have no positional bias', async () => {
  const songs = Array.from({ length: 1000 }, (_, i) => makeSong(i + 1, `Artist ${i % 20}`))
  const batchSizes = []
  const mockHistory = {
    of: async (batch) => {
      batchSizes.push(batch.length)
      return batch.map((s) => ({ plays: 3, lastAt: 100000 + Number(s.id) }))
    },
  }

  const map = await readHistoryMap(songs, mockHistory, 500)
  assert.deepEqual(batchSizes, [500, 500])
  assert.equal(map.size, 1000)
  assert.equal(map.get('netease:1')?.plays, 3)
  assert.equal(map.get('netease:999')?.plays, 3)
})

test('analysis updates and manual feedback do not refresh playback cooldown timestamp (lp)', () => {
  const tenDaysAgo = 1000000
  const now = tenDaysAgo + 10 * 24 * 3600 * 1000
  const state = createEmptyState(tenDaysAgo)
  const song = makeSong(42, 'ZUTOMAYO')

  recordFeedback(state, { song, signal: FEEDBACK.COMPLETE, kind: 'complete', now: tenDaysAgo, recordRecent: false })
  assert.equal(state.songs['netease:42'].lp, tenDaysAgo)

  // Updating audio.analysis 10 days later should update ts, NOT lp
  mergeAnalysisEntry(state, {
    song,
    bpm: 132,
    moods: [{ name: 'energetic', share: 0.9 }],
    tags: ['流行-日本流行'],
  }, now)
  assert.equal(state.songs['netease:42'].ts, now)
  assert.equal(state.songs['netease:42'].lp, tenDaysAgo)

  // Manual "more like this" should also not trigger playback cooldown
  recordFeedback(state, { song, signal: FEEDBACK.MANUAL_MORE, kind: 'manual', now, recordRecent: false })
  assert.equal(state.songs['netease:42'].lp, tenDaysAgo)

  const target = buildTargetVector(state, { now })
  const scored = scoreCandidate({
    song,
    state,
    target,
    currentFeature: null,
    artistIndex: new Map(),
    recencyIndex: buildRecencyIndex(state.recent),
    historyPlays: { plays: 1, lastAt: tenDaysAgo },
    settings: { exploration: 0.25, smoothness: 0.35 },
    now,
    rng: () => 0.5,
  })
  assert.ok(scored.breakdown.fatigue < 0.05, `Expected tiny cooldown after 10 days, got ${scored.breakdown.fatigue}`)
})

test('createStore serializes immediate markDirty + flush and persists manual edits', async () => {
  let writes = 0
  let saved = null
  const mockStorage = {
    get: async () => saved,
    set: async (_k, v) => {
      await new Promise((r) => setTimeout(r, 15))
      writes += 1
      saved = JSON.parse(JSON.stringify(v))
    },
    remove: async () => { saved = null },
  }

  const store = createStore(mockStorage, { debounceMs: 500 })
  const state = await store.load()
  recordFeedback(state, { song: makeSong(88, 'Yorushika'), signal: FEEDBACK.MANUAL_MORE, kind: 'manual', recordRecent: false })
  store.markDirty({ immediate: true })
  await store.flush()

  assert.equal(writes, 1)
  assert.ok(saved?.songs?.['netease:88']?.p > 0)
})

test('backfillRecentAnalysis never double-learns exact events, ignores tap anchors, and preserves moodLock.updatedAt', () => {
  const t0 = 100000
  const state = createEmptyState(t0)
  const song = makeSong(77, 'ZUTOMAYO')

  // 1. Song already has exact analysis -> recordFeedback learns once (lr: 'e')
  mergeAnalysisEntry(state, { song, bpm: 130, moods: [{ name: 'energetic', share: 0.9 }], tags: ['流行'] }, t0)
  recordFeedback(state, { song, signal: FEEDBACK.COMPLETE, kind: 'complete', now: t0 + 1000 })
  const weightAfterExact = state.profile.weight

  // Late audio.analysis arrives again -> must NOT double-learn
  backfillRecentAnalysis(state, 'netease:77', t0 + 2000)
  assert.equal(state.profile.weight, weightAfterExact)

  // 2. Tap anchor from softenSessionForNewQueue must NOT write to long-term profile
  const anchor = makeSong(78, 'ZUN')
  softenSessionForNewQueue(state, anchor, t0 + 3000)
  mergeAnalysisEntry(state, { song: anchor, bpm: 150, moods: [{ name: 'passionate', share: 1.0 }], tags: ['同人'] }, t0 + 4000)
  backfillRecentAnalysis(state, 'netease:78', t0 + 4000)
  assert.equal(state.profile.weight, weightAfterExact)

  // 3. Enriching song-locked moodLock must NOT bump updatedAt
  const lockSong = makeSong(79, 'Yorushika')
  lockMoodToSong(state, lockSong, t0 + 5000)
  assert.equal(state.moodLock.updatedAt, t0 + 5000)
  mergeAnalysisEntry(state, { song: lockSong, bpm: 120, moods: [{ name: 'healing', share: 1.0 }], tags: ['摇滚'] }, t0 + 9000)
  backfillRecentAnalysis(state, 'netease:79', t0 + 9000)
  assert.equal(state.moodLock.updatedAt, t0 + 5000)
  assert.equal(state.moodLock.bpm, 120)
})

test('30-day-old state.recent entries decay to near-zero fatigue and explainScoreBreakdown ranks factors', () => {
  const t0 = 1_000_000
  const thirtyDaysLater = t0 + 30 * 24 * 3600 * 1000
  const state = createEmptyState(t0)
  const song = makeSong(91, 'Valkyrie')
  mergeAnalysisEntry(state, { song, bpm: 140, moods: [{ name: 'energetic', share: 0.9 }], tags: ['流行'] }, t0)
  recordFeedback(state, { song, signal: FEEDBACK.COMPLETE, kind: 'complete', now: t0, recordRecent: true })

  const target = buildTargetVector(state, { now: thirtyDaysLater })
  const scored = scoreCandidate({
    song,
    state,
    target,
    currentFeature: null,
    artistIndex: new Map(),
    recencyIndex: buildRecencyIndex(state.recent),
    historyPlays: { plays: 1, lastAt: t0 },
    settings: { exploration: 0.25, smoothness: 0.35 },
    now: thirtyDaysLater,
    rng: () => 0.5,
  })
  assert.ok(scored.breakdown.fatigue < 0.01, `Expected near-zero fatigue after 30 days, got ${scored.breakdown.fatigue}`)

  const reasons = explainScoreBreakdown(scored, { moodLock: target.moodLock })
  assert.ok(reasons.length > 0 && reasons.length <= 4)
  assert.ok(reasons.some((r) => r.key === 'moodMatch' || r.key === 'rediscovery'))
})
