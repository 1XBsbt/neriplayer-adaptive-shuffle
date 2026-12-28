import assert from 'node:assert/strict'
import test from 'node:test'

import { FEEDBACK, MOOD_INDEX } from '../lib/constants.js'
import { mergeAnalysisEntry } from '../lib/features.js'
import {
  bootstrapFromHistory,
  buildTargetVector,
  classifyFinishedFeedback,
  recordFavorite,
  recordFeedback,
} from '../lib/profile.js'
import { createEmptyState } from '../lib/storage.js'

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
  assert.equal(state.songs['netease:7'].fav, undefined)
})
