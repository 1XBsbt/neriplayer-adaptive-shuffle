/**
 * Song feature extraction, hierarchical tag expansion, compact encoding,
 * and cold-start fallback resolution.
 */

import { MAX_TAG_DICT, MOOD_COORDS, MOOD_INDEX, MOOD_KEYS } from './constants.js'

const PARENT_TAG_WEIGHT = 0.4
const ARTIST_FALLBACK_CONFIDENCE = 0.55
const ARTIST_SPLIT_RE = /\s*(?:\/|&|、|,|，|feat\.|ft\.|×)\s*/i

/**
 * Build a stable, cross-session key for a NeriPlayer song.
 * @param {{ source?: string, id?: string | number, partId?: string }} song
 * @returns {string}
 */
export function songKey(song) {
  if (!song || song.id == null) return ''
  const source = String(song.source ?? 'unknown')
  const id = String(song.id)
  return song.partId ? `${source}:${id}:${song.partId}` : `${source}:${id}`
}

/**
 * Extract normalized primary artist and all contributing artists.
 * @param {string | undefined | null} artist
 * @returns {{ primary: string, all: string[] }}
 */
export function parseArtists(artist) {
  const raw = String(artist ?? '').trim()
  if (!raw) return { primary: '', all: [] }
  const parts = raw
    .split(ARTIST_SPLIT_RE)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  const unique = [...new Set(parts)]
  return { primary: unique[0] ?? raw.toLowerCase(), all: unique }
}

/**
 * Expand hierarchical genre tags such as "流行-日本流行" or "二次元-动漫主题曲"
 * into weighted full + parent tags so sibling sub-genres share soft similarity.
 *
 * @param {string[]} tags
 * @returns {Map<string, number>}
 */
export function expandHierarchicalTags(tags) {
  const weights = new Map()
  if (!Array.isArray(tags)) return weights
  for (const raw of tags) {
    const clean = String(raw ?? '').trim()
    if (!clean) continue
    weights.set(clean, 1.0)
    const dashIndex = clean.indexOf('-')
    if (dashIndex > 0) {
      const parent = clean.slice(0, dashIndex).trim()
      if (parent && (weights.get(parent) ?? 0) < PARENT_TAG_WEIGHT) {
        weights.set(parent, PARENT_TAG_WEIGHT)
      }
    }
  }
  return weights
}

/**
 * Intern raw tag strings into state.tagDict and return compact numeric IDs.
 * @param {{ tagDict: string[] }} state
 * @param {string[]} rawTags
 * @returns {number[]}
 */
export function internTags(state, rawTags) {
  if (!Array.isArray(rawTags) || rawTags.length === 0) return []
  const dict = state.tagDict
  const lookup = new Map()
  for (let i = 0; i < dict.length; i += 1) lookup.set(dict[i], i)

  const ids = []
  const seen = new Set()
  for (const raw of rawTags) {
    const clean = String(raw ?? '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    let id = lookup.get(clean)
    if (id === undefined) {
      if (dict.length >= MAX_TAG_DICT) continue
      id = dict.length
      dict.push(clean)
      lookup.set(clean, id)
    }
    ids.push(id)
    if (ids.length >= 8) break
  }
  return ids
}

/**
 * Decode numeric tag IDs back to tag strings.
 * @param {{ tagDict: string[] }} state
 * @param {number[] | undefined} tagIds
 * @returns {string[]}
 */
export function decodeTags(state, tagIds) {
  if (!Array.isArray(tagIds) || tagIds.length === 0) return []
  const out = []
  for (const id of tagIds) {
    const tag = state.tagDict[id]
    if (tag) out.push(tag)
  }
  return out
}

/**
 * Merge a NeriPlayer audio.analysis event into a compact cached song entry.
 * Because audio.analysis can fire multiple times per track (e.g. chorus first,
 * then moods/tags), we preserve existing fields when new fields are empty.
 *
 * Compact schema per song:
 * {
 *   a?: string,    // normalized primary artist
 *   e?: number,    // energy 0..100
 *   b?: number,    // brightness 0..100
 *   bpm?: number,  // rounded BPM
 *   m?: number[],  // flat [moodIdx, share0_100, ...] sorted desc, max 6 moods
 *   t?: number[],  // interned tagDict indices
 *   p?: number,    // song-level learned affinity score (-3..3)
 *   cp?: number,   // completed play count
 *   sk?: number,   // quick-skip count
 *   fav?: 1,       // favorited marker
 *   ts: number,    // last touched timestamp (ms)
 * }
 *
 * @param {any} state
 * @param {Neri.Analysis} analysis
 * @param {number} [now]
 * @returns {{ key: string, entry: any, hasInsight: boolean }}
 */
export function mergeAnalysisEntry(state, analysis, now = Date.now()) {
  const key = songKey(analysis?.song)
  if (!key) return { key: '', entry: null, hasInsight: false }

  const prev = state.songs[key] ? { ...state.songs[key] } : { ts: now }
  const { primary } = parseArtists(analysis.song?.artist)
  if (primary) prev.a = primary

  const moods = Array.isArray(analysis.moods) ? analysis.moods : []
  if (moods.length > 0) {
    const sorted = moods
      .filter((item) => item && typeof item.name === 'string' && item.name in MOOD_INDEX && item.share > 0)
      .sort((x, y) => y.share - x.share)
      .slice(0, 6)

    if (sorted.length > 0) {
      let totalShare = 0
      let energySum = 0
      let brightSum = 0
      const flat = []
      for (const item of sorted) {
        const idx = MOOD_INDEX[item.name]
        const share = Number(item.share) || 0
        const coords = MOOD_COORDS[item.name]
        const energy = Number.isFinite(item.energy) ? item.energy : coords.energy
        const bright = Number.isFinite(item.brightness) ? item.brightness : coords.brightness
        totalShare += share
        energySum += energy * share
        brightSum += bright * share
        flat.push(idx, Math.max(1, Math.min(100, Math.round(share * 100))))
      }
      if (totalShare > 0) {
        prev.m = flat
        prev.e = Math.max(0, Math.min(100, Math.round((energySum / totalShare) * 100)))
        prev.b = Math.max(0, Math.min(100, Math.round((brightSum / totalShare) * 100)))
      }
    }
  }

  if (Number.isFinite(analysis.bpm) && analysis.bpm > 30 && analysis.bpm < 260) {
    prev.bpm = Math.round(analysis.bpm)
  }

  const tags = Array.isArray(analysis.tags) ? analysis.tags : []
  if (tags.length > 0) {
    const ids = internTags(state, tags)
    if (ids.length > 0) prev.t = ids
  }

  prev.ts = now
  state.songs[key] = prev

  const hasInsight = Boolean((prev.m && prev.m.length > 0) || (prev.t && prev.t.length > 0) || prev.bpm)
  return { key, entry: prev, hasInsight }
}

/**
 * Decode a compact cached song entry into numeric feature vectors.
 * @param {any} state
 * @param {any} entry
 * @returns {{
 *   moodVec: number[],
 *   hasMoods: boolean,
 *   energy: number | null,
 *   brightness: number | null,
 *   bpm: number | null,
 *   tagWeights: Map<string, number>,
 *   confidence: number,
 * } | null}
 */
export function decodeEntryFeature(state, entry) {
  if (!entry) return null
  const hasMoods = Array.isArray(entry.m) && entry.m.length >= 2
  const hasTags = Array.isArray(entry.t) && entry.t.length > 0
  const hasBpm = Number.isFinite(entry.bpm) && entry.bpm > 0
  if (!hasMoods && !hasTags && !hasBpm) return null

  const moodVec = new Array(MOOD_KEYS.length).fill(0)
  if (hasMoods) {
    let sum = 0
    for (let i = 0; i + 1 < entry.m.length; i += 2) {
      const idx = entry.m[i]
      const val = entry.m[i + 1]
      if (idx >= 0 && idx < MOOD_KEYS.length && val > 0) {
        moodVec[idx] += val
        sum += val
      }
    }
    if (sum > 0) {
      for (let i = 0; i < moodVec.length; i += 1) moodVec[i] /= sum
    }
  }

  const rawTags = decodeTags(state, entry.t)
  const tagWeights = expandHierarchicalTags(rawTags)

  return {
    moodVec,
    hasMoods,
    energy: Number.isFinite(entry.e) ? entry.e / 100 : null,
    brightness: Number.isFinite(entry.b) ? entry.b / 100 : null,
    bpm: hasBpm ? entry.bpm : null,
    tagWeights,
    confidence: 1.0,
  }
}

/**
 * Build an in-memory map of artist -> aggregated average feature from cached songs,
 * used as a fast cold-start fallback for unplayed tracks by a known artist.
 *
 * @param {any} state
 * @returns {Map<string, ReturnType<typeof decodeEntryFeature>>}
 */
export function buildArtistFeatureIndex(state) {
  const accum = new Map()
  const entries = Object.values(state.songs)

  for (const entry of entries) {
    if (!entry || !entry.a) continue
    const feat = decodeEntryFeature(state, entry)
    if (!feat) continue

    let acc = accum.get(entry.a)
    if (!acc) {
      acc = {
        moodSum: new Array(MOOD_KEYS.length).fill(0),
        moodCount: 0,
        energySum: 0,
        brightSum: 0,
        coordCount: 0,
        bpmSum: 0,
        bpmCount: 0,
        tagSum: new Map(),
        songCount: 0,
      }
      accum.set(entry.a, acc)
    }

    acc.songCount += 1
    if (feat.hasMoods) {
      acc.moodCount += 1
      for (let i = 0; i < MOOD_KEYS.length; i += 1) acc.moodSum[i] += feat.moodVec[i]
    }
    if (feat.energy !== null && feat.brightness !== null) {
      acc.energySum += feat.energy
      acc.brightSum += feat.brightness
      acc.coordCount += 1
    }
    if (feat.bpm !== null) {
      acc.bpmSum += feat.bpm
      acc.bpmCount += 1
    }
    for (const [tag, weight] of feat.tagWeights.entries()) {
      acc.tagSum.set(tag, (acc.tagSum.get(tag) ?? 0) + weight)
    }
  }

  const index = new Map()
  for (const [artist, acc] of accum.entries()) {
    const moodVec = new Array(MOOD_KEYS.length).fill(0)
    if (acc.moodCount > 0) {
      for (let i = 0; i < MOOD_KEYS.length; i += 1) moodVec[i] = acc.moodSum[i] / acc.moodCount
    }
    const tagWeights = new Map()
    for (const [tag, sum] of acc.tagSum.entries()) {
      tagWeights.set(tag, Math.min(1, sum / acc.songCount))
    }
    index.set(artist, {
      moodVec,
      hasMoods: acc.moodCount > 0,
      energy: acc.coordCount > 0 ? acc.energySum / acc.coordCount : null,
      brightness: acc.coordCount > 0 ? acc.brightSum / acc.coordCount : null,
      bpm: acc.bpmCount > 0 ? Math.round(acc.bpmSum / acc.bpmCount) : null,
      tagWeights,
      confidence: ARTIST_FALLBACK_CONFIDENCE,
    })
  }
  return index
}

/**
 * Resolve features for any candidate song:
 * 1. Exact song cache (confidence 1.0)
 * 2. Same-artist aggregated cache (confidence 0.55)
 * 3. Uncached cold-start (null)
 *
 * @param {any} state
 * @param {Neri.Song} song
 * @param {Map<string, any>} [artistIndex]
 */
export function resolveSongFeature(state, song, artistIndex) {
  const key = songKey(song)
  const exact = key ? decodeEntryFeature(state, state.songs[key]) : null
  if (exact) return { feature: exact, isCached: true, isInferred: false }

  if (artistIndex) {
    const { all } = parseArtists(song?.artist)
    for (const artist of all) {
      const inferred = artistIndex.get(artist)
      if (inferred) return { feature: inferred, isCached: false, isInferred: true }
    }
  }

  return { feature: null, isCached: false, isInferred: false }
}
