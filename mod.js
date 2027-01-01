/**
 * @neri 1
 * @id io.github.1xbsbt.adaptive-shuffle
 * @name %name%
 * @version 0.2.3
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
 * @permission ui.page
 * @permission ui.bar
 * @permission ui.dialog
 * @permission ui.share
 * @permission network api.github.com
 * @setting {"key":"enabled","type":"switch","title":"%setting.enabled.title%","description":"%setting.enabled.desc%","default":true}
 * @setting {"key":"shuffleOnly","type":"switch","title":"%setting.shuffleOnly.title%","description":"%setting.shuffleOnly.desc%","default":true}
 * @setting {"key":"sessionBalance","type":"slider","title":"%setting.sessionBalance.title%","description":"%setting.sessionBalance.desc%","min":0,"max":1,"step":0.05,"default":0.55}
 * @setting {"key":"exploration","type":"slider","title":"%setting.exploration.title%","description":"%setting.exploration.desc%","min":0,"max":1,"step":0.05,"default":0.25}
 * @setting {"key":"smoothness","type":"slider","title":"%setting.smoothness.title%","description":"%setting.smoothness.desc%","min":0,"max":1,"step":0.05,"default":0.35}
 * @setting {"key":"artistGap","type":"slider","title":"%setting.artistGap.title%","description":"%setting.artistGap.desc%","min":0,"max":8,"step":1,"default":3}
 * @setting {"key":"useTimeBucket","type":"switch","title":"%setting.useTimeBucket.title%","description":"%setting.useTimeBucket.desc%","default":true}
 * @setting {"key":"openDashboard","type":"button","title":"%setting.openDashboard.title%","description":"%setting.openDashboard.desc%"}
 * @setting {"key":"syncNow","type":"button","title":"%setting.syncNow.title%","description":"%setting.syncNow.desc%"}
 * @setting {"key":"showStats","type":"button","title":"%setting.showStats.title%","description":"%setting.showStats.desc%"}
 * @setting {"key":"resetSession","type":"button","title":"%setting.resetSession.title%","description":"%setting.resetSession.desc%"}
 * @setting {"key":"resetAll","type":"button","title":"%setting.resetAll.title%","description":"%setting.resetAll.desc%"}
 */

import { DEFAULT_SETTINGS, FEEDBACK } from './lib/constants.js'
import { mergeAnalysisEntry, parseArtists, songKey } from './lib/features.js'
import {
  backfillRecentAnalysis,
  bootstrapFromHistory,
  classifyFinishedFeedback,
  lockMoodToSong,
  recordFavorite,
  recordFeedback,
  softenSessionForNewQueue,
} from './lib/profile.js'
import { arrangeShuffleQueue, pickAdaptiveNext } from './lib/shuffle.js'
import { createStore } from './lib/storage.js'
import {
  createNeriCodec,
  decodeSyncCode,
  encodeSyncCode,
  loadSyncConfig,
  mergeStates,
  saveSyncConfig,
  syncWithGist,
} from './lib/sync.js'
import { buildCardContent, buildDashboardContent } from './lib/ui.js'

const store = createStore(neri.storage, { debounceMs: 1500 })
const codec = createNeriCodec(neri.zlib, neri.bytes)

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

async function readCurrentSongSafe() {
  try {
    const current = await neri.player.current()
    return current?.song ?? null
  } catch {
    return null
  }
}

/**
 * Fetch artist avatars and recent track covers from NeriPlayer's local history
 * (uses built-in platform coverUrls — zero extra network permissions or storage).
 */
async function readDashboardCovers(state) {
  const artistCovers = new Map()
  const recentCovers = []

  try {
    const { items } = await neri.history.artists({ days: 90, sort: 'time', limit: 100 })
    for (const item of items ?? []) {
      if (!item?.coverUrl) continue
      const { all } = parseArtists(item.name)
      for (const name of all) {
        if (!artistCovers.has(name)) artistCovers.set(name, item.coverUrl)
      }
    }
  } catch {
    // Gracefully skip if history.read is unavailable.
  }

  try {
    const { items } = await neri.history.songs({ days: 90, sort: 'time', limit: 150 })
    for (const item of items ?? []) {
      const song = item?.song
      if (!song?.coverUrl) continue
      const { all } = parseArtists(song.artist)
      for (const name of all) {
        if (!artistCovers.has(name)) artistCovers.set(name, song.coverUrl)
      }
    }
  } catch {
    // Ignore gracefully.
  }

  try {
    const { items } = await neri.history.songs({ days: 30, sort: 'recent', limit: 15 })
    const recentSignalByKey = new Map()
    for (const evt of state.recent ?? []) {
      recentSignalByKey.set(evt.k, evt.s)
    }
    for (const item of items ?? []) {
      const song = item?.song
      if (!song) continue
      const key = songKey(song)
      const sig = recentSignalByKey.get(key)
      let badge = null
      if (sig !== undefined) {
        badge = sig < 0 ? neri.t('ui.badge.skipped') : neri.t('ui.badge.completed')
      }
      recentCovers.push({
        key,
        song,
        title: song.title,
        artist: song.artist,
        coverUrl: song.coverUrl ?? null,
        badge,
      })
    }
  } catch {
    // Ignore gracefully.
  }

  return { artistCovers, recentCovers }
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

async function resetSession() {
  const state = await ensureReady()
  state.session.events = []
  state.session.updatedAt = 0
  store.markDirty({ immediate: true })
  await safeToast(neri.t('toast.sessionReset'))
}

// ---- Cross-device sync flows ----

async function copySyncCode() {
  const state = await ensureReady()
  const code = encodeSyncCode(state, codec)
  await neri.ui.copy(code)
  const kb = (code.length / 1024).toFixed(1)
  await safeToast(neri.t('toast.syncCodeCopied', { kb }))
}

async function importSyncCode() {
  const form = await neri.ui.dialog({
    style: 'sheet',
    icon: 'Download',
    title: neri.t('dialog.import.title'),
    message: neri.t('dialog.import.message'),
    fields: [
      {
        key: 'code',
        type: 'text',
        title: neri.t('dialog.import.fieldTitle'),
        default: '',
      },
    ],
    confirm: neri.t('dialog.import.confirm'),
  })
  if (!form || !String(form.code ?? '').trim()) return false

  try {
    const remote = decodeSyncCode(String(form.code), codec)
    const local = await ensureReady()
    const before = Object.keys(local.songs).length
    const merged = mergeStates(local, remote)
    store.replace(merged)
    await store.flush()
    const after = Object.keys(merged.songs).length
    await safeToast(neri.t('toast.syncMerged', { before, after }))
    return true
  } catch {
    await safeToast(neri.t('toast.syncCodeInvalid'))
    return false
  }
}

async function configureGist() {
  const current = await loadSyncConfig(neri.storage)
  const form = await neri.ui.dialog({
    style: 'sheet',
    icon: 'Cloud',
    title: neri.t('dialog.gist.title'),
    message: neri.t('dialog.gist.message'),
    fields: [
      {
        key: 'token',
        type: 'text',
        title: neri.t('dialog.gist.tokenTitle'),
        description: neri.t('dialog.gist.tokenDesc'),
        default: current.token,
      },
      {
        key: 'gistId',
        type: 'text',
        title: neri.t('dialog.gist.gistIdTitle'),
        description: neri.t('dialog.gist.gistIdDesc'),
        default: current.gistId,
      },
      {
        key: 'autoSync',
        type: 'switch',
        title: neri.t('dialog.gist.autoTitle'),
        description: neri.t('dialog.gist.autoDesc'),
        default: current.autoSync,
      },
    ],
    confirm: neri.t('dialog.gist.confirm'),
  })
  if (!form) return false

  await saveSyncConfig(neri.storage, {
    ...current,
    token: String(form.token ?? '').trim(),
    gistId: String(form.gistId ?? '').trim(),
    autoSync: Boolean(form.autoSync),
  })
  await safeToast(neri.t('toast.gistSaved'))
  return true
}

async function runGistSync({ silent = false } = {}) {
  const cfg = await loadSyncConfig(neri.storage)
  if (!cfg.token) {
    if (!silent) await safeToast(neri.t('toast.gistNeedToken'))
    return false
  }

  if (neri.has('permissions')) {
    const perm = await neri.permissions.state('network')
    if (perm !== 'granted') {
      if (silent) return false
      const ok = await neri.permissions.request('network', neri.t('perm.networkReason'))
      if (!ok) return false
    }
  }

  try {
    const local = await ensureReady()
    const result = await syncWithGist({
      state: local,
      config: cfg,
      httpFetch: neri.http.fetch,
    })
    store.replace(result.merged)
    await store.flush()
    await saveSyncConfig(neri.storage, {
      ...cfg,
      gistId: result.gistId,
      lastSyncAt: Date.now(),
      lastStatus: 'ok',
    })
    if (!silent) {
      await safeToast(
        neri.t('toast.gistSynced', {
          before: result.summary.songsBefore,
          after: result.summary.songsAfter,
        }),
      )
    }
    return true
  } catch (error) {
    if (!silent) {
      if (error?.code === 'auth-failed') {
        await safeToast(neri.t('toast.gistAuthError'))
      } else if (String(error?.code ?? '').startsWith('denied:')) {
        await safeToast(neri.t('toast.gistNetworkDenied'))
      } else {
        await safeToast(neri.t('toast.gistSyncFailed'))
      }
    }
    return false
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
  softenSessionForNewQueue(state, songs[index] ?? songs[0])
  store.markDirty()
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

// ---- Native M3E Dashboard page, embedded cards & top bar shortcut ----

if (neri.has('ui.page')) {
  neri.ui.page({
    id: 'dashboard',
    title: neri.t('page.dashboard.title'),
    icon: 'Tune',
    description: neri.t('page.dashboard.desc'),
    refreshOnShow: true,
    load: async () => {
      const state = await ensureReady()
      const settings = readSettings()
      const syncConfig = await loadSyncConfig(neri.storage)
      const currentSong = await readCurrentSongSafe()
      const { artistCovers, recentCovers } = await readDashboardCovers(state)
      return buildDashboardContent({
        state,
        settings,
        syncConfig,
        currentSong,
        artistCovers,
        recentCovers,
        hasRichBlocks: neri.has('ui.blocks'),
        t: neri.t,
        onMutate: async (immediate) => {
          store.markDirty({ immediate })
          if (immediate) await store.flush()
        },
        onCopySyncCode: copySyncCode,
        onImportSyncCode: importSyncCode,
        onConfigureGist: configureGist,
        onRunGistSync: () => runGistSync({ silent: false }),
        onResetSession: resetSession,
      })
    },
  })

  neri.ui.page({
    id: 'card',
    title: neri.t('page.card.title'),
    load: async (params) => {
      const state = await ensureReady()
      const settings = readSettings()
      let playlistCoverage = null
      if (params?.playlist?.platform === 'local' && params.playlist.id) {
        try {
          const songs = await neri.library.songs(params.playlist.id)
          if (Array.isArray(songs) && songs.length > 0) {
            const cached = songs.filter((s) => {
              const e = state.songs[songKey(s)]
              return e && ((e.m && e.m.length > 0) || (e.t && e.t.length > 0))
            }).length
            playlistCoverage = { cached, total: songs.length }
          }
        } catch {
          // Ignore gracefully if library.read is unavailable.
        }
      }
      return buildCardContent({
        params,
        state,
        settings,
        playlistCoverage,
        t: neri.t,
        onMutate: async (immediate) => {
          store.markDirty({ immediate })
          if (immediate) await store.flush()
        },
        onResetSession: resetSession,
      })
    },
  })
}

if (neri.has('ui.button') && neri.has('ui.page')) {
  neri.ui.button({
    id: 'open-dashboard',
    place: 'library.top',
    title: neri.t('page.dashboard.title'),
    icon: 'Tune',
    page: 'dashboard',
  })
}

if (neri.has('ui.card') && neri.has('ui.page')) {
  neri.ui.card({
    id: 'playlist-vibe',
    place: 'playlist',
    page: 'card',
    title: neri.t('name'),
  })
  neri.ui.card({
    id: 'player-vibe',
    place: 'player',
    page: 'card',
    title: neri.t('name'),
  })
}

// ---- Scheduled background GitHub Gist auto-sync ----

if (neri.has('every')) {
  neri.every({
    id: 'gist-auto-sync',
    hours: 6,
    run: async () => {
      const cfg = await loadSyncConfig(neri.storage)
      if (!cfg.autoSync || !cfg.token) return
      await runGistSync({ silent: true })
    },
  })
}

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

neri.menu({
  id: 'lock-song-vibe',
  title: neri.t('menu.lockSongVibe'),
  onClick: async (song) => {
    const state = await ensureReady()
    lockMoodToSong(state, song)
    store.markDirty({ immediate: true })
    await store.flush()
    await safeToast(neri.t('toast.lockedToSong', { title: song.title }))
  },
})

// ---- Settings buttons ----

neri.settings.onClick('openDashboard', async () => {
  if (neri.has('ui.page')) {
    await neri.ui.openPage('dashboard')
  }
})

neri.settings.onClick('syncNow', async () => {
  await runGistSync({ silent: false })
})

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

neri.settings.onClick('resetSession', resetSession)

neri.settings.onClick('resetAll', async () => {
  await store.reset()
  await safeToast(neri.t('toast.allReset'))
})
