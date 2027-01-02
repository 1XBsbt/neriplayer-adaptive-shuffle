import assert from 'node:assert/strict'
import test from 'node:test'
import zlib from 'node:zlib'

import { FEEDBACK, SYNC_CODE_PREFIX, SYNC_GIST_FILENAME } from '../lib/constants.js'
import { decodeTags, mergeAnalysisEntry } from '../lib/features.js'
import { recordFavorite, recordFeedback, setMoodLockPreset, toggleBlockedArtist, toggleBlockedTag } from '../lib/profile.js'
import { createEmptyState, migrateState } from '../lib/storage.js'
import { decodeSyncCode, encodeSyncCode, exportSyncPayload, mergeStates, syncWithGist } from '../lib/sync.js'

const nodeCodec = {
  deflate: (u8) => new Uint8Array(zlib.deflateSync(u8)),
  inflate: (u8) => new Uint8Array(zlib.inflateSync(u8)),
  toBase64: (u8) => Buffer.from(u8).toString('base64'),
  fromBase64: (str) => new Uint8Array(Buffer.from(str, 'base64')),
}

const makeSong = (id, artist) => ({
  source: 'netease',
  id: String(id),
  title: `Track ${id}`,
  artist,
  album: 'Album',
  durationMs: 200000,
  coverUrl: null,
})

test('migrateState seamlessly upgrades v1 state to v2 preserving cached songs', () => {
  const v1 = {
    v: 1,
    bootstrapped: true,
    updatedAt: 5000,
    tagDict: ['流行-日本流行'],
    songs: { 'netease:1': { a: 'yoasobi', e: 80, b: 70, m: [1, 100], t: [0], p: 0.9, ts: 5000 } },
    artists: { yoasobi: { s: 1.1, n: 4, ts: 5000 } },
    profile: { moods: new Array(17).fill(0), tags: { '流行-日本流行': 0.5 }, energy: 0.8, brightness: 0.7, coordWeight: 2, bpm: 130, bpmWeight: 2, weight: 2 },
    buckets: {},
    session: { events: [], updatedAt: 0 },
    recent: [],
  }
  const migrated = migrateState(v1)
  assert.equal(migrated.v, 2)
  assert.equal(migrated.songs['netease:1'].p, 0.9)
  assert.equal(migrated.moodLock, null)
  assert.deepEqual(migrated.blocked, { tags: {}, artists: {} })
})

test('mergeStates losslessly merges songs, re-indexes tagDict, and respects CRDT LWW blocks', () => {
  const phone = createEmptyState(1000)
  const pc = createEmptyState(1000)

  const s1 = makeSong(1, 'Aimer')
  const s2 = makeSong(2, 'Yorushika')
  const s3 = makeSong(3, 'Vaundy')

  mergeAnalysisEntry(phone, { song: s1, bpm: 130, climaxes: [], moods: [{ name: 'energetic', share: 1 }], tags: ['摇滚-日系摇滚'] }, 1000)
  mergeAnalysisEntry(phone, { song: s2, bpm: 95, climaxes: [], moods: [{ name: 'healing', share: 1 }], tags: ['流行-日本流行'] }, 1000)
  recordFeedback(phone, { song: s1, signal: FEEDBACK.COMPLETE, kind: 'complete', now: 1500 })
  toggleBlockedTag(phone, 'KTV', 2000)
  toggleBlockedArtist(phone, 'OldArtist', 1500)
  setMoodLockPreset(phone, 'healing', 1800)

  mergeAnalysisEntry(pc, { song: s2, bpm: 96, climaxes: [], moods: [{ name: 'healing', share: 1 }], tags: ['二次元-动漫原声'] }, 2500)
  mergeAnalysisEntry(pc, { song: s3, bpm: 150, climaxes: [], moods: [{ name: 'happy', share: 1 }], tags: ['摇滚-日系摇滚'] }, 2500)
  recordFeedback(pc, { song: s3, signal: FEEDBACK.COMPLETE, kind: 'complete', now: 2600 })
  // PC unblocks OldArtist later than Phone blocked it
  toggleBlockedArtist(pc, 'OldArtist', 1500)
  toggleBlockedArtist(pc, 'OldArtist', 3000)
  setMoodLockPreset(pc, 'calm', 3200)

  const merged = mergeStates(phone, pc, 4000)

  // All 3 songs preserved with unified tagDict
  assert.equal(Object.keys(merged.songs).length, 3)
  assert.deepEqual(decodeTags(merged, merged.songs['netease:1'].t), ['摇滚-日系摇滚'])
  assert.ok(decodeTags(merged, merged.songs['netease:2'].t).includes('二次元-动漫原声'))
  assert.ok(decodeTags(merged, merged.songs['netease:2'].t).includes('流行-日本流行'))
  assert.deepEqual(decodeTags(merged, merged.songs['netease:3'].t), ['摇滚-日系摇滚'])

  // CRDT LWW: KTV stays blocked, OldArtist is unblocked by newer PC timestamp
  assert.equal(merged.blocked.tags.KTV.on, 1)
  assert.equal(merged.blocked.artists.oldartist.on, 0)
  assert.equal(merged.moodLock.presetId, 'calm')

  // Idempotency: merging merged with itself does not inflate weights or lose data
  const mergedAgain = mergeStates(merged, merged, 4000)
  assert.equal(Object.keys(mergedAgain.songs).length, 3)
  assert.equal(mergedAgain.profile.weight, merged.profile.weight)
})

test('encodeSyncCode / decodeSyncCode round-trips via zlib + Base64 with NPAS2 prefix', () => {
  const state = createEmptyState(1000)
  mergeAnalysisEntry(state, {
    song: makeSong(10, 'RADWIMPS'),
    bpm: 140,
    climaxes: [],
    moods: [{ name: 'passionate', share: 0.8 }, { name: 'longing', share: 0.2 }],
    tags: ['摇滚-日系摇滚', '二次元-动漫主题曲'],
  }, 1000)
  toggleBlockedTag(state, 'KTV', 1500)

  const code = encodeSyncCode(state, nodeCodec)
  assert.ok(code.startsWith(SYNC_CODE_PREFIX))

  const decoded = decodeSyncCode(code, nodeCodec)
  assert.equal(decoded.v, 2)
  assert.deepEqual(decodeTags(decoded, decoded.songs['netease:10'].t), ['摇滚-日系摇滚', '二次元-动漫主题曲'])
  assert.equal(decoded.blocked.tags.KTV.on, 1)

  assert.throws(() => decodeSyncCode('INVALID_CODE', nodeCodec), /INVALID_SYNC_PREFIX/)
})

test('syncWithGist auto-discovers existing Gist, merges remote state, and PATCHes back', async () => {
  const local = createEmptyState(1000)
  mergeAnalysisEntry(local, { song: makeSong(1, 'A'), bpm: 120, climaxes: [], moods: [{ name: 'happy', share: 1 }], tags: ['流行-日本流行'] }, 1000)

  const remote = createEmptyState(2000)
  mergeAnalysisEntry(remote, { song: makeSong(2, 'B'), bpm: 80, climaxes: [], moods: [{ name: 'calm', share: 1 }], tags: ['原声带'] }, 2000)

  const calls = []
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method })
    if (opts.method === 'GET' && url.includes('per_page=30')) {
      return { ok: true, status: 200, json: () => [{ id: 'gist_abc', files: { [SYNC_GIST_FILENAME]: {} } }] }
    }
    if (opts.method === 'GET' && url.endsWith('/gist_abc')) {
      return { ok: true, status: 200, json: () => ({ id: 'gist_abc', files: { [SYNC_GIST_FILENAME]: { content: JSON.stringify(exportSyncPayload(remote)) } } }) }
    }
    if (opts.method === 'PATCH' && url.endsWith('/gist_abc')) {
      const uploaded = JSON.parse(opts.body.files[SYNC_GIST_FILENAME].content)
      assert.equal(Object.keys(uploaded.songs).length, 2)
      return { ok: true, status: 200, json: () => ({ id: 'gist_abc' }) }
    }
    throw new Error(`Unexpected fetch: ${opts.method} ${url}`)
  }

  const res = await syncWithGist({ state: local, config: { token: 'ghp_test', gistId: '' }, httpFetch: mockFetch, now: 3000 })
  assert.equal(res.gistId, 'gist_abc')
  assert.equal(res.summary.songsBefore, 1)
  assert.equal(res.summary.remoteSongs, 1)
  assert.equal(res.summary.songsAfter, 2)
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'GET', 'PATCH'])
})

test('syncWithGist surfaces auth-failed code on 401 (including PATCH)', async () => {
  const local = createEmptyState(1000)
  const mockFetch401 = async () => ({ ok: false, status: 401, json: () => ({ message: 'Bad credentials' }) })
  await assert.rejects(
    () => syncWithGist({ state: local, config: { token: 'bad_token' }, httpFetch: mockFetch401 }),
    (err) => err.code === 'auth-failed',
  )

  const mockPatch403 = async (url, opts) => {
    if (opts.method === 'GET') {
      return { ok: true, status: 200, json: () => ({ id: 'gist_1', files: {} }) }
    }
    return { ok: false, status: 403, json: () => ({ message: 'Forbidden' }) }
  }
  await assert.rejects(
    () => syncWithGist({ state: local, config: { token: 'readonly_token', gistId: 'gist_1' }, httpFetch: mockPatch403 }),
    (err) => err.code === 'auth-failed',
  )
})

test('mergeStates respects cleared moodLock tombstone and preserves fav across analysis updates', () => {
  const devA = createEmptyState(1000)
  const devB = createEmptyState(1000)

  // Device B set a moodLock at t=1000; Device A cleared back to auto at t=2000
  setMoodLockPreset(devB, 'energetic', 1000)
  setMoodLockPreset(devA, 'energetic', 1000)
  setMoodLockPreset(devA, 'auto', 2000)

  const mergedClear = mergeStates(devA, devB, 2500)
  assert.equal(mergedClear.moodLock, null)
  assert.equal(mergedClear.moodLockClearedAt, 2000)

  // Later Device B sets a brand-new moodLock at t=3000 -> newer lock should win
  setMoodLockPreset(devB, 'calm', 3000)
  const mergedRelock = mergeStates(mergedClear, devB, 3500)
  assert.equal(mergedRelock.moodLock?.presetId, 'calm')

  // Favorite preservation: Dev A favorites at t=1000, Dev B only gets audio.analysis at t=2000
  const song = makeSong(55, 'Valkyrie')
  recordFavorite(devA, { song, favorite: true, now: 1000 })
  mergeAnalysisEntry(devB, { song, bpm: 140, moods: [{ name: 'energetic', share: 0.9 }], tags: ['流行'] }, 2000)
  const mergedFav = mergeStates(devA, devB, 2500)
  assert.equal(mergedFav.songs['netease:55'].fav, 1)

  // Explicit unfavorite at t=3000 propagates cleanly
  recordFavorite(devB, { song, favorite: false, now: 3000 })
  const mergedUnfav = mergeStates(mergedFav, devB, 3500)
  assert.equal(mergedUnfav.songs['netease:55'].fav, 0)

  // Later audio.analysis on Dev A (which still had old fav=1 at fts=1000) must NOT resurrect fav=1
  mergeAnalysisEntry(devA, { song, bpm: 142, moods: [{ name: 'energetic', share: 0.95 }], tags: ['流行'] }, 4000)
  const mergedAfterAnalysis = mergeStates(devA, mergedUnfav, 4500)
  assert.equal(mergedAfterAnalysis.songs['netease:55'].fav, 0)
})
