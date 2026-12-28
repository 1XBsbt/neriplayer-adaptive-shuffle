/**
 * Native NeriPlayer UI builders for:
 * 1. Full Taste Dashboard (`neri.ui.page` id: 'dashboard')
 * 2. Compact embedded cards (`neri.ui.card` in 'playlist' and 'player')
 *
 * All UI blocks are declarative PageBlocks rendered natively by NeriPlayer
 * (M3E / Miuix on Android & iOS, native desktop components on PC).
 */

import { MOOD_KEYS, MOOD_PRESETS, SESSION_TTL_MS } from './constants.js'
import { buildArtistFeatureIndex, decodeEntryFeature, decodeTags, songKey } from './features.js'
import {
  activeBlockedArtists,
  activeBlockedTags,
  buildTargetVector,
  lockMoodToSong,
  setMoodLockPreset,
  toggleBlockedArtist,
  toggleBlockedTag,
} from './profile.js'

const DONUT_COLORS = ['primary', 'secondary', 'tertiary', 'primaryContainer', 'secondaryContainer', 'tertiaryContainer']
const QUICK_CARD_PRESETS = ['auto', 'energetic', 'healing', 'calm']

/**
 * Summarize top moods for visualization (prefers learned target/profile,
 * falls back to cached song mood distribution during early cold start).
 */
export function summarizeTopMoods(state, target, limit = 6) {
  const scores = new Array(MOOD_KEYS.length).fill(0)
  let totalPos = 0

  if (target?.hasMoodSignal) {
    for (let i = 0; i < MOOD_KEYS.length; i += 1) {
      if (target.moods[i] > 0) {
        scores[i] = target.moods[i]
        totalPos += target.moods[i]
      }
    }
  }

  if (totalPos < 1e-4) {
    for (const entry of Object.values(state.songs ?? {})) {
      if (!Array.isArray(entry?.m)) continue
      for (let i = 0; i + 1 < entry.m.length; i += 2) {
        const idx = entry.m[i]
        const val = entry.m[i + 1]
        if (idx >= 0 && idx < MOOD_KEYS.length && val > 0) {
          scores[idx] += val
          totalPos += val
        }
      }
    }
  }

  if (totalPos < 1e-4) return []

  return MOOD_KEYS.map((key, idx) => ({ key, share: scores[idx] / totalPos }))
    .filter((item) => item.share >= 0.02)
    .sort((a, b) => b.share - a.share)
    .slice(0, limit)
}

/**
 * Summarize top genre tags (from learned profile + cached song frequency)
 * merged with any explicitly blocked tags so users can always unblock them.
 */
export function summarizeTopTags(state, limit = 10) {
  const freq = new Map()
  const blocked = activeBlockedTags(state)

  for (const entry of Object.values(state.songs ?? {})) {
    for (const tag of decodeTags(state, entry?.t)) {
      freq.set(tag, (freq.get(tag) ?? 0) + 1)
    }
  }

  const profileTags = state.profile?.tags ?? {}
  const all = new Set([...freq.keys(), ...blocked])
  const items = []
  for (const tag of all) {
    const count = freq.get(tag) ?? 0
    const weight = Number(profileTags[tag] ?? 0)
    const score = Math.max(0, weight * 10) + count
    items.push({ tag, count, weight, score, blocked: blocked.has(tag) })
  }

  items.sort((a, b) => {
    if (a.blocked !== b.blocked) return a.blocked ? -1 : 1
    return b.score - a.score
  })
  return items.slice(0, limit)
}

/**
 * Summarize top learned artists merged with any explicitly blocked artists.
 */
export function summarizeTopArtists(state, limit = 8) {
  const blocked = activeBlockedArtists(state)
  const artists = state.artists ?? {}
  const all = new Set([...Object.keys(artists), ...blocked])

  const items = []
  for (const name of all) {
    const stat = artists[name]
    items.push({
      name,
      score: Number(stat?.s ?? 0),
      plays: Number(stat?.n ?? 0),
      blocked: blocked.has(name),
    })
  }

  items.sort((a, b) => {
    if (a.blocked !== b.blocked) return a.blocked ? -1 : 1
    return b.score - a.score || b.plays - a.plays
  })
  return items.slice(0, limit)
}

/**
 * Extract recent active session energy points (0..100) for the area chart.
 */
export function buildSessionTrajectory(state, now = Date.now()) {
  if (!state.session?.updatedAt || now - state.session.updatedAt > SESSION_TTL_MS) {
    return []
  }
  const points = []
  for (const evt of state.session.events ?? []) {
    const entry = state.songs?.[evt.k]
    if (!Number.isFinite(entry?.e)) continue
    points.push({
      energyPct: entry.e,
      signal: evt.s,
    })
  }
  return points
}

function formatEnergyDesc(energy, t) {
  if (energy === null || !Number.isFinite(energy)) return t('ui.energy.learning')
  if (energy >= 0.68) return t('ui.energy.high')
  if (energy >= 0.40) return t('ui.energy.mid')
  return t('ui.energy.low')
}

function formatActiveVibe(state, target, t) {
  const lock = state.moodLock
  if (lock?.kind === 'preset') {
    return t(`preset.${lock.presetId}`)
  }
  if (lock?.kind === 'song') {
    return t('ui.lock.songShort', { title: lock.title || '?' })
  }
  return formatEnergyDesc(target.energy, t)
}

function formatSyncTime(ts, t) {
  if (!ts) return t('ui.sync.never')
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60000))
  if (mins < 1) return t('ui.sync.justNow')
  if (mins < 60) return t('ui.sync.minsAgo', { count: mins })
  const hours = Math.round(mins / 60)
  if (hours < 48) return t('ui.sync.hoursAgo', { count: hours })
  return t('ui.sync.daysAgo', { count: Math.round(hours / 24) })
}

/**
 * Build the full Taste Dashboard page content (`neri.ui.page` id: 'dashboard').
 */
export async function buildDashboardContent(deps) {
  const {
    state,
    settings,
    syncConfig,
    currentSong,
    hasRichBlocks,
    t,
    onMutate,
    onCopySyncCode,
    onImportSyncCode,
    onConfigureGist,
    onRunGistSync,
    onResetSession,
  } = deps

  const now = Date.now()
  const artistIndex = buildArtistFeatureIndex(state)
  const target = buildTargetVector(state, {
    sessionBalance: settings.sessionBalance,
    useTimeBucket: settings.useTimeBucket,
    now,
    artistIndex,
  })

  const totalSongs = Object.keys(state.songs ?? {}).length
  const insightSongs = Object.values(state.songs ?? {}).filter(
    (entry) => (entry.m && entry.m.length > 0) || (entry.t && entry.t.length > 0),
  ).length
  const storageKb = (JSON.stringify(state).length / 1024).toFixed(1)
  const energyText = target.energy !== null ? target.energy.toFixed(2) : '—'
  const activeVibe = formatActiveVibe(state, target, t)
  const currentPresetValue = state.moodLock?.kind === 'preset' ? state.moodLock.presetId : (state.moodLock?.kind === 'song' ? '' : 'auto')

  const topMoods = summarizeTopMoods(state, target, 6)
  const topTags = summarizeTopTags(state, 10)
  const topArtists = summarizeTopArtists(state, 8)
  const trajectory = buildSessionTrajectory(state, now)

  /** @type {Neri.PageBlocks} */
  const blocks = []

  // 1. Key stats
  blocks.push({
    type: 'stats',
    items: [
      { title: t('ui.stat.insight'), value: `${insightSongs}`, detail: t('ui.stat.ofTotal', { total: totalSongs }), icon: 'Mood' },
      { title: t('ui.stat.energy'), value: energyText, detail: formatEnergyDesc(target.energy, t), icon: 'GraphicEq' },
      { title: t('ui.stat.vibe'), value: activeVibe, detail: state.moodLock ? t('ui.stat.locked') : t('ui.stat.adaptive'), icon: 'Tune' },
      { title: t('ui.stat.storage'), value: `${storageKb} KB`, detail: t('ui.stat.storageCap'), icon: 'Storage' },
    ],
  })

  // 2. Mood Lock section
  blocks.push({
    type: 'heading',
    text: t('ui.section.moodLock'),
    detail: t('ui.section.moodLockDesc'),
  })

  if (state.moodLock?.kind === 'song') {
    blocks.push({
      type: 'note',
      tone: 'info',
      title: t('ui.lock.songBannerTitle', { title: state.moodLock.title }),
      text: t('ui.lock.songBannerText', { artist: state.moodLock.artist || '—' }),
      button: {
        title: t('ui.lock.clear'),
        style: 'tonal',
        onClick: async (page) => {
          setMoodLockPreset(state, 'auto')
          await onMutate(true)
          await page.refresh()
        },
      },
    })
  }

  blocks.push({
    type: 'chips',
    wrap: true,
    value: currentPresetValue,
    options: MOOD_PRESETS.map((p) => ({ value: p.id, title: t(`preset.${p.id}`) })),
    onChange: async (value, page) => {
      setMoodLockPreset(state, String(value || 'auto'))
      await onMutate(true)
      await page.refresh()
    },
  })

  if (currentSong) {
    blocks.push({
      type: 'button',
      title: t('ui.lock.lockCurrentSong', { title: currentSong.title }),
      icon: 'MusicNote',
      style: 'tonal',
      onClick: async (page) => {
        lockMoodToSong(state, currentSong)
        await onMutate(true)
        await page.refresh()
      },
    })
  }

  // 3. Learned mood distribution
  blocks.push({
    type: 'heading',
    text: t('ui.section.moods'),
    detail: t('ui.section.moodsDesc'),
  })

  if (topMoods.length === 0) {
    blocks.push({
      type: 'empty',
      icon: 'Mood',
      title: t('ui.empty.moodsTitle'),
      detail: t('ui.empty.moodsDesc'),
    })
  } else if (hasRichBlocks) {
    blocks.push({
      type: 'chart',
      kind: 'donut',
      center: energyText,
      items: topMoods.map((m, idx) => ({
        title: t(`mood.${m.key}`),
        value: Math.round(m.share * 1000) / 10,
        label: `${Math.round(m.share * 100)}%`,
        color: DONUT_COLORS[idx % DONUT_COLORS.length],
      })),
    })
  } else {
    blocks.push({
      type: 'bars',
      max: 100,
      items: topMoods.map((m) => ({
        title: t(`mood.${m.key}`),
        value: Math.round(m.share * 100),
        label: `${Math.round(m.share * 100)}%`,
      })),
    })
  }

  // 4. Active session energy trajectory
  if (trajectory.length >= 2 && hasRichBlocks) {
    blocks.push({
      type: 'heading',
      text: t('ui.section.session'),
      detail: t('ui.section.sessionDesc'),
      button: {
        title: t('ui.action.resetSession'),
        style: 'text',
        onClick: async (page) => {
          await onResetSession()
          await page.refresh()
        },
      },
    })
    blocks.push({
      type: 'chart',
      kind: 'area',
      min: 0,
      max: 100,
      unit: '%',
      height: 140,
      labels: trajectory.map((pt, i) => (pt.signal < 0 ? `${i + 1}✕` : `${i + 1}`)),
      series: [{ title: t('ui.stat.energy'), values: trajectory.map((pt) => pt.energyPct), color: 'primary' }],
    })
  }

  // 5. Genre tags (bars + interactive block/unblock list)
  blocks.push({
    type: 'heading',
    text: t('ui.section.tags'),
    detail: t('ui.section.tagsDesc'),
  })

  if (topTags.length === 0) {
    blocks.push({
      type: 'text',
      style: 'caption',
      text: t('ui.empty.tagsDesc'),
    })
  } else {
    const activeTagsForBars = topTags.filter((item) => !item.blocked).slice(0, 6)
    if (activeTagsForBars.length > 0) {
      blocks.push({
        type: 'bars',
        items: activeTagsForBars.map((item) => ({
          title: item.tag,
          value: Math.max(1, Math.round(item.score * 10) / 10),
          label: t('ui.tagCount', { count: item.count }),
        })),
      })
    }

    blocks.push({
      type: 'list',
      items: topTags.map((item) => ({
        id: `tag:${item.tag}`,
        title: item.tag,
        detail: item.blocked ? t('ui.blockedTapRestore') : t('ui.activeTapBlock', { count: item.count }),
        value: item.blocked ? t('ui.state.blocked') : t('ui.state.active'),
        icon: item.blocked ? 'Warning' : 'FilterAlt',
        danger: item.blocked,
        onClick: async (page) => {
          toggleBlockedTag(state, item.tag)
          await onMutate(true)
          await page.refresh()
        },
      })),
    })
  }

  // 6. Top artists (interactive block/unblock list)
  if (topArtists.length > 0) {
    blocks.push({
      type: 'heading',
      text: t('ui.section.artists'),
      detail: t('ui.section.artistsDesc'),
    })
    blocks.push({
      type: 'list',
      items: topArtists.map((artist) => ({
        id: `artist:${artist.name}`,
        title: artist.name,
        detail: artist.blocked
          ? t('ui.blockedTapRestore')
          : t('ui.artistDetail', { plays: artist.plays, score: artist.score.toFixed(2) }),
        value: artist.blocked ? t('ui.state.blocked') : t('ui.state.active'),
        icon: artist.blocked ? 'Warning' : 'Person',
        danger: artist.blocked,
        onClick: async (page) => {
          toggleBlockedArtist(state, artist.name)
          await onMutate(true)
          await page.refresh()
        },
      })),
    })
  }

  // 7. Cross-device sync
  blocks.push({
    type: 'heading',
    text: t('ui.section.sync'),
    detail: t('ui.section.syncDesc'),
  })

  const hasGistToken = Boolean(syncConfig?.token)
  blocks.push({
    type: 'note',
    tone: hasGistToken ? 'success' : 'info',
    title: hasGistToken ? t('ui.sync.gistReadyTitle') : t('ui.sync.localOnlyTitle'),
    text: hasGistToken
      ? t('ui.sync.gistReadyText', {
          time: formatSyncTime(syncConfig.lastSyncAt, t),
          auto: syncConfig.autoSync ? t('ui.sync.autoOn') : t('ui.sync.autoOff'),
        })
      : t('ui.sync.localOnlyText'),
  })

  /** @type {Neri.PageButton[]} */
  const syncButtons = [
    {
      title: t('ui.sync.copyCode'),
      icon: 'Share',
      style: 'tonal',
      onClick: async () => {
        await onCopySyncCode()
      },
    },
    {
      title: t('ui.sync.importCode'),
      icon: 'Download',
      style: 'tonal',
      onClick: async (page) => {
        const changed = await onImportSyncCode()
        if (changed) await page.refresh()
      },
    },
    {
      title: t('ui.sync.configGist'),
      icon: 'Cloud',
      style: 'outline',
      onClick: async (page) => {
        const changed = await onConfigureGist()
        if (changed) await page.refresh()
      },
    },
  ]

  if (hasGistToken) {
    syncButtons.unshift({
      title: t('ui.sync.syncNow'),
      icon: 'Sync',
      style: 'primary',
      onClick: async (page) => {
        const changed = await onRunGistSync()
        if (changed) await page.refresh()
      },
    })
  }

  blocks.push({ type: 'buttons', items: syncButtons })

  /** @type {Neri.PageButton[]} */
  const actions = [
    {
      title: t('ui.action.refresh'),
      icon: 'Sync',
      onClick: (page) => page.refresh(),
    },
  ]
  if (hasGistToken) {
    actions.unshift({
      title: t('ui.sync.syncNow'),
      icon: 'Cloud',
      onClick: async (page) => {
        const changed = await onRunGistSync()
        if (changed) await page.refresh()
      },
    })
  }

  return {
    title: t('page.dashboard.title'),
    actions,
    blocks,
  }
}

/**
 * Build the compact embedded card content (`neri.ui.card` in 'playlist' & 'player').
 * Strictly keeps <= 3 blocks so it fits NeriPlayer's 4-block / 480dp card budget.
 */
export async function buildCardContent(deps) {
  const {
    params,
    state,
    settings,
    playlistCoverage,
    t,
    onMutate,
    onResetSession,
  } = deps

  const now = Date.now()
  const artistIndex = buildArtistFeatureIndex(state)
  const target = buildTargetVector(state, {
    sessionBalance: settings.sessionBalance,
    useTimeBucket: settings.useTimeBucket,
    now,
    artistIndex,
  })
  const activeVibe = formatActiveVibe(state, target, t)
  const currentPreset = state.moodLock?.kind === 'preset' ? state.moodLock.presetId : (state.moodLock?.kind === 'song' ? '' : 'auto')

  /** @type {Neri.PageBlocks} */
  const blocks = []

  // Player card variant (receives `params.song`)
  if (params?.song) {
    const song = params.song
    const key = songKey(song)
    const entry = state.songs?.[key]
    const feat = decodeEntryFeature(state, entry)
    const songTags = decodeTags(state, entry?.t).slice(0, 3)

    let moodSummary = t('ui.card.songAnalyzing')
    if (feat) {
      const topMoodNames = MOOD_KEYS
        .map((m, idx) => ({ m, w: feat.moodVec[idx] }))
        .filter((x) => x.w > 0.12)
        .sort((a, b) => b.w - a.w)
        .slice(0, 2)
        .map((x) => t(`mood.${x.m}`))
      const parts = []
      if (topMoodNames.length > 0) parts.push(topMoodNames.join(' · '))
      if (feat.bpm) parts.push(`${feat.bpm} BPM`)
      if (songTags.length > 0) parts.push(songTags.join(' / '))
      if (parts.length > 0) moodSummary = parts.join(' | ')
    }

    blocks.push({
      type: 'note',
      tone: state.moodLock ? 'success' : 'info',
      title: `${t('ui.stat.vibe')}：${activeVibe}`,
      text: moodSummary,
    })

    blocks.push({
      type: 'chips',
      value: currentPreset,
      options: QUICK_CARD_PRESETS.map((id) => ({ value: id, title: t(`preset.${id}`) })),
      onChange: async (value, page) => {
        setMoodLockPreset(state, String(value || 'auto'))
        await onMutate(true)
        await page.refresh()
      },
    })

    blocks.push({
      type: 'buttons',
      items: [
        {
          title: t('ui.card.lockThisSong'),
          icon: 'MusicNote',
          style: 'tonal',
          onClick: async (page) => {
            lockMoodToSong(state, song)
            await onMutate(true)
            await page.refresh()
          },
        },
        {
          title: t('ui.card.openDashboard'),
          icon: 'Tune',
          style: 'outline',
          open: 'dashboard',
        },
      ],
    })
    return blocks
  }

  // Playlist card variant (receives `params.playlist`)
  const insightTotal = Object.values(state.songs ?? {}).filter(
    (entry) => (entry.m && entry.m.length > 0) || (entry.t && entry.t.length > 0),
  ).length

  blocks.push({
    type: 'stats',
    items: [
      playlistCoverage
        ? {
            title: t('ui.card.playlistCoverage'),
            value: `${playlistCoverage.cached} / ${playlistCoverage.total}`,
            icon: 'Mood',
          }
        : {
            title: t('ui.stat.insight'),
            value: `${insightTotal}`,
            icon: 'Mood',
          },
      {
        title: t('ui.stat.vibe'),
        value: activeVibe,
        icon: 'Tune',
      },
    ],
  })

  blocks.push({
    type: 'chips',
    value: currentPreset,
    options: QUICK_CARD_PRESETS.map((id) => ({ value: id, title: t(`preset.${id}`) })),
    onChange: async (value, page) => {
      setMoodLockPreset(state, String(value || 'auto'))
      await onMutate(true)
      await page.refresh()
    },
  })

  blocks.push({
    type: 'buttons',
    items: [
      {
        title: t('ui.card.openDashboard'),
        icon: 'Tune',
        style: 'tonal',
        open: 'dashboard',
      },
      {
        title: t('ui.action.resetSession'),
        icon: 'History',
        style: 'text',
        onClick: async (page) => {
          await onResetSession()
          await page.refresh()
        },
      },
    ],
  })

  return blocks
}
