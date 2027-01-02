/**
 * Native NeriPlayer UI builders (v0.2.2):
 * 1. Full Taste Dashboard (`neri.ui.page` id: 'dashboard') with:
 *    - Immersive blurred-cover `hero` header
 *    - Sticky 3-tab `pager` (Moods & Vibe / Artists & Genres / Sync & Status)
 *    - Interactive mood-inspector `chips` synced to donut `center` via `page.update`
 *    - Recent influential songs `covers` strip & artist `list` with `coverUrl`
 *    - Compact Top-5 genre `bars` + multi-select `chips` pill cloud for tag blocking
 * 2. Compact embedded cards (`neri.ui.card` in 'playlist' and 'player')
 */

import { MOOD_COLORS, MOOD_COORDS, MOOD_GLYPH_PATH, MOOD_KEYS, MOOD_PRESETS, SESSION_TTL_MS } from './constants.js'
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
import { buildRecencyIndex, explainScoreBreakdown, scoreCandidate } from './scorer.js'

const QUICK_CARD_PRESETS = ['auto', 'energetic', 'healing', 'calm']

/** Convert `#RRGGBB` to `#AARRGGBB` with ~14% alpha for tinted mood pill backgrounds. */
function moodTint(hex) {
  return `#24${String(hex || '#5B7CFA').replace('#', '')}`
}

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

function resolveExplanation({ song, recentDecisions = [], state, target, artistIndex, settings, now }) {
  const targetKey = song ? songKey(song) : ''
  const matched = targetKey
    ? recentDecisions.find((d) => songKey(d.song) === targetKey)
    : null
  // When a specific song is being inspected (playing song or player card), only use a recorded
  // decision if its songKey matches; otherwise compute a live score for that exact track so
  // manually-selected tracks never display another track's recommendation reason.
  if (matched?.scored) {
    return {
      song: matched.song,
      fromPick: true,
      total: matched.scored.total,
      factors: explainScoreBreakdown(matched.scored, { moodLock: matched.moodLock }),
    }
  }
  if (song) {
    const scored = scoreCandidate({
      song,
      state,
      target,
      currentFeature: null,
      artistIndex,
      recencyIndex: buildRecencyIndex(state.recent ?? []),
      historyPlays: null,
      settings,
      now,
      rng: () => 0.5,
    })
    return {
      song,
      fromPick: false,
      total: scored.total,
      factors: explainScoreBreakdown(scored, { moodLock: target.moodLock }),
    }
  }
  const latest = recentDecisions[0] ?? null
  if (latest?.scored) {
    return {
      song: latest.song,
      fromPick: true,
      total: latest.scored.total,
      factors: explainScoreBreakdown(latest.scored, { moodLock: latest.moodLock }),
    }
  }
  return null
}

function formatSigned(val) {
  return val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)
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
    recentDecisions = [],
    artistCovers = new Map(),
    recentCovers = [],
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
  const artistCount = Object.keys(state.artists ?? {}).length
  const storageKb = (JSON.stringify(state).length / 1024).toFixed(1)
  const energyText = target.energy !== null ? target.energy.toFixed(2) : '—'
  const activeVibe = formatActiveVibe(state, target, t)
  const currentPresetValue = state.moodLock?.kind === 'preset' ? state.moodLock.presetId : (state.moodLock?.kind === 'song' ? '' : 'auto')

  const topMoods = summarizeTopMoods(state, target, 12)
  const topTags = summarizeTopTags(state, 10)
  const topArtists = summarizeTopArtists(state, 8)
  const trajectory = buildSessionTrajectory(state, now)

  // Pick best available cover for hero banner (playing song -> recent song -> top artist)
  const heroCoverUrl =
    currentSong?.coverUrl ||
    recentCovers.find((c) => c.coverUrl)?.coverUrl ||
    (topArtists[0] ? artistCovers.get(topArtists[0].name) : null) ||
    null

  /** @type {Neri.PageButton[]} */
  const heroButtons = []
  if (state.moodLock) {
    heroButtons.push({
      title: t('ui.lock.clear'),
      icon: 'Tune',
      style: 'primary',
      onClick: async (page) => {
        setMoodLockPreset(state, 'auto')
        await onMutate(true)
        await page.refresh()
      },
    })
  } else if (currentSong) {
    heroButtons.push({
      title: t('ui.card.lockThisSong'),
      icon: 'MusicNote',
      style: 'primary',
      onClick: async (page) => {
        lockMoodToSong(state, currentSong)
        await onMutate(true)
        await page.refresh()
      },
    })
  }
  heroButtons.push({
    title: t('ui.action.resetSession'),
    icon: 'History',
    style: 'tonal',
    onClick: async (page) => {
      await onResetSession()
      await page.refresh()
    },
  })

  // ---- Tab 1: Moods & Vibe ----
  /** @type {Neri.PageBlocks} */
  const vibeBlocks = [
    {
      type: 'heading',
      text: t('ui.section.moodLock'),
      detail: t('ui.section.moodLockDesc'),
    },
    {
      type: 'chips',
      wrap: true,
      value: currentPresetValue,
      options: MOOD_PRESETS.map((p) => ({ value: p.id, title: t(`preset.${p.id}`) })),
      onChange: async (value, page) => {
        setMoodLockPreset(state, String(value || 'auto'))
        await onMutate(true)
        await page.refresh()
      },
    },
    {
      type: 'heading',
      text: t('ui.section.moods'),
      detail: t('ui.section.moodsInteractiveDesc'),
    },
  ]

  if (topMoods.length === 0) {
    vibeBlocks.push({
      type: 'empty',
      icon: 'Mood',
      title: t('ui.empty.moodsTitle'),
      detail: t('ui.empty.moodsDesc'),
    })
  } else if (hasRichBlocks) {
    const primaryMood = topMoods[0]
    const primaryPct = (primaryMood.share * 100).toFixed(1).replace(/\.0$/, '')
    const primaryCoords = MOOD_COORDS[primaryMood.key]

    // Full-width color-coded mood spectrum bar (zero right-hand whitespace on PC & mobile)
    vibeBlocks.push({
      type: 'view',
      id: 'mood-spectrum',
      layout: 'row',
      style: {
        width: 'fill',
        height: 22,
        gap: 3,
        corner: 'full',
        padding: [2, 2],
      },
      items: topMoods.map((m) => ({
        type: 'view',
        style: {
          weight: Math.max(2, Math.round(m.share * 100)),
          height: 18,
          corner: 'full',
          color: MOOD_COLORS[m.key] ?? '#5B7CFA',
        },
      })),
    })

    // Native-style flow cloud of tinted 5-bar waveform mood pills; tap any pill to inspect!
    vibeBlocks.push({
      type: 'view',
      id: 'mood-pills',
      layout: 'flow',
      style: { gap: 8 },
      items: topMoods.map((m) => {
        const hex = MOOD_COLORS[m.key] ?? '#5B7CFA'
        const pct = (m.share * 100).toFixed(1).replace(/\.0$/, '')
        const coords = MOOD_COORDS[m.key]
        return {
          type: 'view',
          layout: 'row',
          style: {
            color: moodTint(hex),
            corner: 'full',
            padding: [6, 10],
            gap: 6,
            align: 'center',
          },
          items: [
            { type: 'icon', icon: { path: MOOD_GLYPH_PATH, stroke: 2.2, color: hex }, size: 14 },
            { type: 'text', text: t(`mood.${m.key}`), size: 13, weight: 600, color: 'onSurface' },
            { type: 'text', text: `${pct}%`, size: 12, color: 'onSurfaceVariant' },
          ],
          onClick: async (page) => {
            await page.update('mood-focus-detail', {
              text: t('ui.moodDetail', {
                name: t(`mood.${m.key}`),
                pct,
                energy: coords ? coords.energy.toFixed(2) : '—',
                bright: coords ? coords.brightness.toFixed(2) : '—',
              }),
            })
          },
        }
      }),
    })

    vibeBlocks.push({
      type: 'text',
      id: 'mood-focus-detail',
      style: 'caption',
      text: t('ui.moodDetail', {
        name: t(`mood.${primaryMood.key}`),
        pct: primaryPct,
        energy: primaryCoords ? primaryCoords.energy.toFixed(2) : '—',
        bright: primaryCoords ? primaryCoords.brightness.toFixed(2) : '—',
      }),
    })
  } else {
    vibeBlocks.push({
      type: 'bars',
      max: 100,
      items: topMoods.map((m) => ({
        title: t(`mood.${m.key}`),
        value: Math.round(m.share * 100),
        label: `${Math.round(m.share * 100)}%`,
      })),
    })
  }

  const explanation = resolveExplanation({
    song: currentSong,
    recentDecisions,
    state,
    target,
    artistIndex,
    settings,
    now,
  })

  if (explanation && explanation.factors.length > 0) {
    vibeBlocks.push({
      type: 'heading',
      text: t('ui.section.whyTrack'),
      detail: t('ui.section.whyTrackDesc'),
    })
    const headerTitle = t(explanation.fromPick ? 'ui.explain.pickedPrefix' : 'ui.explain.livePrefix', {
      title: explanation.song?.title || '?',
    })
    const summaryLine = explanation.factors
      .map((f) => `${t(`ui.explain.${f.key}`)} ${formatSigned(f.value)}`)
      .join(' · ')

    if (hasRichBlocks) {
      vibeBlocks.push({
        type: 'view',
        layout: 'column',
        style: {
          width: 'fill',
          color: 'surfaceContainerLow',
          corner: 16,
          padding: [12, 14],
          gap: 8,
        },
        items: [
          {
            type: 'view',
            layout: 'row',
            style: { width: 'fill', justify: 'between', align: 'center', gap: 8 },
            items: [
              { type: 'text', text: headerTitle, size: 13, weight: 600, color: 'onSurface' },
              {
                type: 'text',
                text: t('ui.explain.totalScore', { score: formatSigned(explanation.total) }),
                size: 12,
                color: 'onSurfaceVariant',
              },
            ],
          },
          {
            type: 'view',
            layout: 'flow',
            style: { gap: 6 },
            items: explanation.factors.map((f) => {
              const hex = f.positive ? '#3AA368' : '#D9412A'
              return {
                type: 'view',
                layout: 'row',
                style: {
                  color: moodTint(hex),
                  corner: 'full',
                  padding: [4, 10],
                  gap: 5,
                  align: 'center',
                },
                items: [
                  { type: 'text', text: t(`ui.explain.${f.key}`), size: 12, weight: 600, color: 'onSurface' },
                  { type: 'text', text: formatSigned(f.value), size: 12, color: hex },
                ],
              }
            }),
          },
        ],
      })
    } else {
      vibeBlocks.push({
        type: 'note',
        tone: 'info',
        title: `${headerTitle} (${t('ui.explain.totalScore', { score: formatSigned(explanation.total) })})`,
        text: summaryLine,
      })
    }
  }

  if (trajectory.length >= 2 && hasRichBlocks) {
    vibeBlocks.push({
      type: 'heading',
      text: t('ui.section.session'),
      detail: t('ui.section.sessionDesc'),
    })
    vibeBlocks.push({
      type: 'chart',
      kind: 'area',
      min: 0,
      max: 100,
      unit: '%',
      height: 130,
      labels: trajectory.map((pt, i) => (pt.signal < 0 ? `${i + 1}✕` : `${i + 1}`)),
      series: [{ title: t('ui.stat.energy'), values: trajectory.map((pt) => pt.energyPct), color: 'primary' }],
    })
  }

  if (recentCovers.length > 0) {
    vibeBlocks.push({
      type: 'heading',
      text: t('ui.section.recentCovers'),
      detail: t('ui.section.recentCoversDesc'),
    })
    vibeBlocks.push({
      type: 'covers',
      shape: 'square',
      items: recentCovers.slice(0, 10).map((item) => ({
        id: `recent:${item.key}`,
        title: item.title,
        detail: item.artist,
        coverUrl: item.coverUrl ?? null,
        icon: 'MusicNote',
        badge: item.badge ?? null,
        onClick: async (page) => {
          lockMoodToSong(state, item.song)
          await onMutate(true)
          await page.refresh()
        },
      })),
    })
  }

  // ---- Tab 2: Artists & Genres (Compact!) ----
  /** @type {Neri.PageBlocks} */
  const tasteBlocks = []

  tasteBlocks.push({
    type: 'heading',
    text: t('ui.section.artists'),
    detail: t('ui.section.artistsDesc'),
  })

  if (topArtists.length === 0) {
    tasteBlocks.push({ type: 'text', style: 'caption', text: t('ui.empty.artistsDesc') })
  } else {
    tasteBlocks.push({
      type: 'list',
      items: topArtists.map((artist) => ({
        id: `artist:${artist.name}`,
        title: artist.name,
        detail: artist.blocked
          ? t('ui.blockedTapRestore')
          : t('ui.artistDetail', { plays: artist.plays, score: artist.score.toFixed(2) }),
        value: artist.blocked ? t('ui.state.blocked') : t('ui.state.active'),
        coverUrl: artistCovers.get(artist.name) ?? null,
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

  tasteBlocks.push({
    type: 'heading',
    text: t('ui.section.tags'),
    detail: t('ui.section.tagsCompactDesc'),
  })

  if (topTags.length === 0) {
    tasteBlocks.push({ type: 'text', style: 'caption', text: t('ui.empty.tagsDesc') })
  } else {
    const activeBars = topTags.filter((item) => !item.blocked).slice(0, 5)
    if (activeBars.length > 0) {
      tasteBlocks.push({
        type: 'bars',
        items: activeBars.map((item) => ({
          title: item.tag,
          value: Math.max(1, Math.round(item.score * 10) / 10),
          label: t('ui.tagCount', { count: item.count }),
        })),
      })
    }

    // Compact multi-select pill chips for blocking/unblocking tags (2-3 tidy rows instead of 10 list rows!)
    const currentlyBlocked = topTags.filter((item) => item.blocked).map((item) => item.tag)
    tasteBlocks.push({
      type: 'text',
      style: 'caption',
      text: t('ui.tagsBlockHint'),
    })
    tasteBlocks.push({
      type: 'chips',
      multiple: true,
      wrap: true,
      value: currentlyBlocked,
      options: topTags.map((item) => ({
        value: item.tag,
        title: item.blocked ? `✕ ${item.tag}` : `${item.tag} · ${item.count}`,
      })),
      onChange: async (selectedValues, page) => {
        const nextSet = new Set(Array.isArray(selectedValues) ? selectedValues.map(String) : [])
        for (const item of topTags) {
          const shouldBlock = nextSet.has(item.tag)
          if (shouldBlock !== item.blocked) {
            toggleBlockedTag(state, item.tag)
          }
        }
        await onMutate(true)
        await page.refresh()
      },
    })
  }

  // ---- Tab 3: Sync & Status ----
  const hasGistToken = Boolean(syncConfig?.token)
  /** @type {Neri.PageButton[]} */
  const syncButtons = [
    {
      title: t('ui.sync.copyCode'),
      icon: 'Share',
      style: 'tonal',
      onClick: async () => { await onCopySyncCode() },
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

  /** @type {Neri.PageBlocks} */
  const syncBlocks = [
    {
      type: 'stats',
      items: [
        { title: t('ui.stat.insight'), value: `${insightSongs}`, detail: t('ui.stat.ofTotal', { total: totalSongs }), icon: 'Mood' },
        { title: t('ui.stat.storage'), value: `${storageKb} KB`, detail: t('ui.stat.storageCap'), icon: 'Storage' },
      ],
    },
    {
      type: 'note',
      tone: hasGistToken ? 'success' : 'info',
      title: hasGistToken ? t('ui.sync.gistReadyTitle') : t('ui.sync.localOnlyTitle'),
      text: hasGistToken
        ? t('ui.sync.gistReadyText', {
            time: formatSyncTime(syncConfig.lastSyncAt, t),
            auto: syncConfig.autoSync ? t('ui.sync.autoOn') : t('ui.sync.autoOff'),
          })
        : t('ui.sync.localOnlyText'),
    },
    { type: 'buttons', items: syncButtons },
  ]

  // ---- Assemble page (Hero + Sticky 3-Tab Pager on modern clients; clean flat fallback on older ones) ----
  /** @type {Neri.PageBlocks} */
  const blocks = []

  if (hasRichBlocks) {
    blocks.push({
      type: 'hero',
      title: activeVibe,
      detail: state.moodLock?.kind === 'song'
        ? t('ui.lock.songBannerText', { artist: state.moodLock.artist || '—' })
        : (currentSong ? `${currentSong.title} · ${currentSong.artist}` : t('ui.hero.subtitle')),
      coverUrl: heroCoverUrl,
      icon: 'Tune',
      shape: 'square',
      facts: [
        `${t('ui.stat.insight')} ${insightSongs}/${totalSongs}`,
        `${t('ui.stat.energy')} ${energyText}`,
        t('ui.hero.artistFact', { count: artistCount }),
      ],
      buttons: heroButtons,
    })

    blocks.push({
      type: 'pager',
      sticky: true,
      pages: [
        { id: 'vibe', title: t('ui.tab.vibe'), icon: 'Mood', blocks: vibeBlocks },
        { id: 'taste', title: t('ui.tab.taste'), icon: 'Album', blocks: tasteBlocks },
        { id: 'sync', title: t('ui.tab.sync'), icon: 'Cloud', blocks: syncBlocks },
      ],
    })
  } else {
    blocks.push(
      {
        type: 'stats',
        items: [
          { title: t('ui.stat.insight'), value: `${insightSongs}`, detail: t('ui.stat.ofTotal', { total: totalSongs }), icon: 'Mood' },
          { title: t('ui.stat.energy'), value: energyText, detail: activeVibe, icon: 'GraphicEq' },
        ],
      },
      ...vibeBlocks,
      ...tasteBlocks,
      ...syncBlocks,
    )
  }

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
    recentDecisions = [],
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

    const cardExplain = resolveExplanation({
      song,
      recentDecisions,
      state,
      target,
      artistIndex,
      settings,
      now,
    })
    if (cardExplain && cardExplain.factors.length > 0) {
      const topReasons = cardExplain.factors
        .slice(0, 3)
        .map((f) => `${t(`ui.explain.${f.key}`)} ${formatSigned(f.value)}`)
        .join(' · ')
      moodSummary = `${moodSummary}\n${topReasons}`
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
