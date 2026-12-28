/**
 * @neri 1
 * @id io.github.1xbsbt.adaptive-shuffle
 * @name %name%
 * @version 0.1.0
 * @author 1XBsbt
 * @description %description%
 * @homepage https://github.com/1XBsbt/neriplayer-adaptive-shuffle
 * @update https://github.com/1XBsbt/neriplayer-adaptive-shuffle/releases/latest/download/adaptive-shuffle.zip
 * @color #5B7CFA
 * @icon M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z
 * @permission player.read
 * @permission playback.modify
 * @permission history.read
 * @permission library.read
 * @permission storage
 * @permission ui.menu
 * @permission ui.toast
 * @setting {"key":"enabled","type":"switch","title":"%setting.enabled.title%","description":"%setting.enabled.desc%","default":true}
 * @setting {"key":"shuffleOnly","type":"switch","title":"%setting.shuffleOnly.title%","description":"%setting.shuffleOnly.desc%","default":true}
 * @setting {"key":"sessionBalance","type":"slider","title":"%setting.sessionBalance.title%","description":"%setting.sessionBalance.desc%","min":0,"max":1,"step":0.05,"default":0.55}
 * @setting {"key":"exploration","type":"slider","title":"%setting.exploration.title%","description":"%setting.exploration.desc%","min":0,"max":1,"step":0.05,"default":0.25}
 * @setting {"key":"smoothness","type":"slider","title":"%setting.smoothness.title%","description":"%setting.smoothness.desc%","min":0,"max":1,"step":0.05,"default":0.35}
 * @setting {"key":"artistGap","type":"slider","title":"%setting.artistGap.title%","description":"%setting.artistGap.desc%","min":0,"max":8,"step":1,"default":3}
 * @setting {"key":"useTimeBucket","type":"switch","title":"%setting.useTimeBucket.title%","description":"%setting.useTimeBucket.desc%","default":true}
 * @setting {"key":"showStats","type":"button","title":"%setting.showStats.title%","description":"%setting.showStats.desc%"}
 * @setting {"key":"resetSession","type":"button","title":"%setting.resetSession.title%","description":"%setting.resetSession.desc%"}
 * @setting {"key":"resetAll","type":"button","title":"%setting.resetAll.title%","description":"%setting.resetAll.desc%"}
 */

import { DEFAULT_SETTINGS, FEEDBACK } from './lib/constants.js'
import { mergeAnalysisEntry, songKey } from './lib/features.js'
import {
  backfillRecentAnalysis,
  bootstrapFromHistory,
  classifyFinishedFeedback,
  recordFavorite,
  recordFeedback,
} from './lib/profile.js'
import { arrangeShuffleQueue, pickAdaptiveNext } from './lib/shuffle.js'
import { createStore } from './lib/storage.js'

const store = createStore(neri.storage, { debounceMs: 1500 })

/** @type {boolean | null} */
let cachedShuffle = null
let lastTransformAt = 0
let lastTransformKey = ''

function readSettings() {
  const all = neri.settings.all()
  return {
    enabled: all.enabled !== undefined ? Boolean(all.enabled) : DEFAULT_SETTINGS.enabled,
    shuffleOnly: all.shuffleOnly !== undefined ? Boolean(all.shuffleOnly) : DEFAULT_SETTINGS.shuffleOnly,
    sessionBalance: Number.isFinite(Number(all.sessionBalance))
      ? Number(all.sessionBalance)
      : DEFAULT_SETTINGS.sessionBalance,
    exploration: Number.isFinite(Number(all.exploration))
      ? Number(all.exploration)
      : DEFAULT_SETTINGS.exploration,
    smoothness: Number.isFinite(Number(all.smoothness))
      ? Number(all.smoothness)
      : DEFAULT_SETTINGS.smoothness,
    artistGap: Number.isFinite(Number(all.artistGap))
      ? Number(all.artistGap)
      : DEFAULT_SETTINGS.artistGap,
    useTimeBucket: all.useTimeBucket !== undefined
      ? Boolean(all.useTimeBucket)
      : DEFAULT_SETTINGS.useTimeBucket,
  }
}

async function ensureReady() {
  const state = await store.load()
  if (!state.bootstrapped) {
    const changed = await bootstrapFromHistory(state, neri.history, neri.library)
    if (changed || state.bootstrapped) store.markDirty()
  }
  return state
}

async function isShuffleActive() {
  if (cachedShuffle !== null) return cachedShuffle
  try {
    const current = await neri.player.current()
    cachedShuffle = Boolean(current?.shuffle)
    return cachedShuffle
  } catch {
    return false
  }
}

/**
 * Batch-query listening history for up to 500 candidate songs in a single call.
 * @param {Neri.Song[]} songs
 * @returns {Promise<Map<string, Neri.Plays>>}
 */
async function readHistoryMap(songs) {
  const map = new Map()
  if (!Array.isArray(songs) || songs.length === 0) return map
  try {
    const sample = songs.slice(0, 500)
    const playsList = await neri.history.of(sample)
    if (Array.isArray(playsList)) {
      for (let i = 0; i < sample.length; i += 1) {
        const plays = playsList[i]
        if (plays) map.set(songKey(sample[i]), plays)
      }
    }
  } catch {
    // Gracefully skip if history.read is revoked.
  }
  return map
}

async function safeToast(message) {
  try {
    await neri.ui.toast(message)
  } catch {
    // Ignore if ui.toast is disabled.
  }
}

// ---- Playback & insight events (always learn quietly in background) ----

if (neri.has('player.mode')) {
  neri.on('player.mode', ({ shuffle }) => {
    cachedShuffle = Boolean(shuffle)
  })
}

if (neri.has('audio.analysis')) {
  neri.on('audio.analysis', async (analysis) => {
    const state = await ensureReady()
    const { key, hasInsight } = mergeAnalysisEntry(state, analysis)
    if (!key) return
    if (hasInsight) backfillRecentAnalysis(state, key)
    store.markDirty()
  })
}

neri.on('player.finished', async (event) => {
  const { signal, kind } = classifyFinishedFeedback(event)
  if (signal === 0) return
  const state = await ensureReady()
  recordFeedback(state, { song: event.song, signal, kind })
  // Flush skips immediately so player.beforeNext & idle shutdown never lose fresh negative feedback.
  store.markDirty({ immediate: kind === 'skip' })
})

if (neri.has('library.favorite')) {
  neri.on('library.favorite', async ({ song, favorite }) => {
    const state = await ensureReady()
    recordFavorite(state, { song, favorite })
    store.markDirty()
  })
}

// ---- Adaptive shuffle hooks ----

neri.hook('queue.transform', async ({ songs, index }) => {
  const settings = readSettings()
  if (!settings.enabled || !Array.isArray(songs) || songs.length <= 1) return undefined
  if (settings.shuffleOnly && !(await isShuffleActive())) return undefined

  const state = await ensureReady()
  const historyMap = await readHistoryMap(songs)
  const arranged = arrangeShuffleQueue({ songs, index, state, historyMap, settings })

  lastTransformAt = Date.now()
  lastTransformKey = songKey(songs[index] ?? songs[0])
  return arranged
})

neri.hook('player.beforeNext', async ({ song }) => {
  const settings = readSettings()
  if (!settings.enabled || !song) return undefined
  if (settings.shuffleOnly && !(await isShuffleActive())) return undefined

  // Skip redundant re-pick right after queue.transform already arranged the head of this queue.
  const currentKey = songKey(song)
  if (currentKey === lastTransformKey && Date.now() - lastTransformAt < 5000) {
    return undefined
  }

  let queue
  try {
    queue = await neri.player.queue()
  } catch {
    return undefined
  }
  if (!queue || !Array.isArray(queue.items) || queue.items.length <= 1) return undefined

  const state = await ensureReady()
  const historyMap = await readHistoryMap(queue.items)
  const chosen = pickAdaptiveNext({
    currentSong: song,
    queueItems: queue.items,
    currentIndex: queue.index,
    state,
    historyMap,
    settings,
  })
  return chosen ?? undefined
})

// ---- Quick song menu feedback ----

neri.menu({
  id: 'more-like-this',
  title: neri.t('menu.moreLikeThis'),
  onClick: async (song) => {
    const state = await ensureReady()
    recordFeedback(state, { song, signal: FEEDBACK.MANUAL_MORE, kind: 'manual', recordRecent: false })
    await store.flush()
    await safeToast(neri.t('toast.moreLikeThis', { title: song.title }))
  },
})

neri.menu({
  id: 'less-like-this',
  title: neri.t('menu.lessLikeThis'),
  onClick: async (song) => {
    const state = await ensureReady()
    recordFeedback(state, { song, signal: FEEDBACK.MANUAL_LESS, kind: 'manual', recordRecent: false })
    await store.flush()
    await safeToast(neri.t('toast.lessLikeThis', { title: song.title }))
  },
})

// ---- Settings buttons ----

neri.settings.onClick('showStats', async () => {
  const state = await ensureReady()
  const totalSongs = Object.keys(state.songs).length
  const insightSongs = Object.values(state.songs).filter(
    (entry) => (entry.m && entry.m.length > 0) || (entry.t && entry.t.length > 0),
  ).length
  const artists = Object.keys(state.artists).length
  const sessionEvents = state.session.events.length
  await safeToast(
    neri.t('toast.stats', { insightSongs, totalSongs, artists, sessionEvents }),
  )
})

neri.settings.onClick('resetSession', async () => {
  const state = await ensureReady()
  state.session.events = []
  state.session.updatedAt = 0
  store.markDirty({ immediate: true })
  await safeToast(neri.t('toast.sessionReset'))
})

neri.settings.onClick('resetAll', async () => {
  await store.reset()
  await safeToast(neri.t('toast.allReset'))
})
