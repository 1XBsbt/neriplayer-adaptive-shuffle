/**
 * Core constants aligned with NeriPlayer's TrackInsight / MusicMood model.
 */

export const SCHEMA_VERSION = 2
export const STORAGE_KEY = 'adaptive_shuffle_v1'
export const SYNC_CFG_KEY = 'adaptive_shuffle_sync_cfg_v1'
export const SYNC_CODE_PREFIX = 'NPAS2:'
export const SYNC_GIST_FILENAME = 'adaptive-shuffle-sync.json'

/** Keep total serialized state safely under NeriPlayer's 1 MB storage limit. */
export const MAX_STORAGE_BYTES = 750 * 1024
export const MAX_CACHED_SONGS = 2400
export const MAX_TAG_DICT = 1500
export const MAX_ARTIST_PROFILES = 600
export const MAX_RECENT_PLAYED = 80
export const MAX_PROFILE_TAGS = 200
export const MAX_BLOCKED_ENTRIES = 200

export const SESSION_WINDOW = 6
export const SESSION_TTL_MS = 45 * 60 * 1000

/**
 * Exact 17 MusicMood storageKey values from NeriPlayer (TrackInsight.kt).
 * Order is fixed and used as compact integer indices in storage.
 */
export const MOOD_KEYS = [
  'happy',
  'energetic',
  'euphoric',
  'passionate',
  'confident',
  'sweet',
  'romantic',
  'healing',
  'relaxed',
  'calm',
  'dreamy',
  'longing',
  'lonely',
  'sad',
  'heartbroken',
  'melancholy',
  'tense',
]

export const MOOD_INDEX = Object.fromEntries(MOOD_KEYS.map((key, index) => [key, index]))

/**
 * Reference (energy = arousal, brightness = valence) coordinates per mood,
 * matching NeriPlayer's MusicMood enum.
 */
export const MOOD_COORDS = {
  happy: { energy: 0.62, brightness: 0.80 },
  energetic: { energy: 0.78, brightness: 0.64 },
  euphoric: { energy: 0.90, brightness: 0.66 },
  passionate: { energy: 0.80, brightness: 0.50 },
  confident: { energy: 0.70, brightness: 0.55 },
  sweet: { energy: 0.46, brightness: 0.76 },
  romantic: { energy: 0.42, brightness: 0.60 },
  healing: { energy: 0.34, brightness: 0.60 },
  relaxed: { energy: 0.28, brightness: 0.64 },
  calm: { energy: 0.14, brightness: 0.50 },
  dreamy: { energy: 0.32, brightness: 0.46 },
  longing: { energy: 0.36, brightness: 0.34 },
  lonely: { energy: 0.26, brightness: 0.24 },
  sad: { energy: 0.34, brightness: 0.20 },
  heartbroken: { energy: 0.46, brightness: 0.20 },
  melancholy: { energy: 0.26, brightness: 0.15 },
  tense: { energy: 0.78, brightness: 0.22 },
}

/**
 * 17 mood hex colors matching NeriPlayer's OKLCH MoodPalette.kt.
 */
export const MOOD_COLORS = {
  happy: '#C69700',
  energetic: '#DC6B00',
  euphoric: '#D84BA8',
  passionate: '#D9412A',
  confident: '#9E5CE6',
  sweet: '#DA6E8C',
  romantic: '#E0526F',
  healing: '#3AA368',
  relaxed: '#2CA398',
  calm: '#4B91B8',
  dreamy: '#9875D6',
  longing: '#AE6FA8',
  lonely: '#6E7CC9',
  sad: '#4A86D4',
  heartbroken: '#C44B6E',
  melancholy: '#86829B',
  tense: '#7E9A26',
}

/** 5-bar waveform glyph on a 24x24 canvas (matches NeriPlayer's MoodGlyph). */
export const MOOD_GLYPH_PATH = 'M4 10V14 M8 6V18 M12 4V20 M16 7V17 M20 10V14'

/**
 * Preset mood locks available in the dashboard and embedded cards.
 */
export const MOOD_PRESETS = [
  { id: 'auto', energy: null, brightness: null, moods: null },
  {
    id: 'energetic',
    energy: 0.83,
    brightness: 0.66,
    moods: { energetic: 0.48, passionate: 0.30, euphoric: 0.22 },
  },
  {
    id: 'happy',
    energy: 0.64,
    brightness: 0.80,
    moods: { happy: 0.55, sweet: 0.25, energetic: 0.20 },
  },
  {
    id: 'healing',
    energy: 0.31,
    brightness: 0.62,
    moods: { healing: 0.50, relaxed: 0.30, romantic: 0.20 },
  },
  {
    id: 'calm',
    energy: 0.17,
    brightness: 0.46,
    moods: { calm: 0.55, dreamy: 0.25, relaxed: 0.20 },
  },
  {
    id: 'longing',
    energy: 0.33,
    brightness: 0.30,
    moods: { longing: 0.50, lonely: 0.25, sad: 0.25 },
  },
]

export const MOOD_PRESET_MAP = Object.fromEntries(MOOD_PRESETS.map((p) => [p.id, p]))

export const TIME_BUCKETS = ['morning', 'day', 'evening', 'night']

/**
 * Determine time-of-day bucket for circadian taste awareness.
 * @param {number} [timestampMs]
 * @returns {'morning' | 'day' | 'evening' | 'night'}
 */
export function timeBucketOf(timestampMs = Date.now()) {
  const hour = new Date(timestampMs).getHours()
  if (hour >= 5 && hour < 11) return 'morning'
  if (hour >= 11 && hour < 17) return 'day'
  if (hour >= 17 && hour < 23) return 'evening'
  return 'night'
}

export const DEFAULT_SETTINGS = {
  enabled: true,
  shuffleOnly: true,
  sessionBalance: 0.55,
  exploration: 0.25,
  smoothness: 0.35,
  artistGap: 3,
  useTimeBucket: true,
}

export const FEEDBACK = {
  COMPLETE: 1.0,
  PARTIAL: 0.25,
  QUICK_SKIP: -1.2,
  FAVORITE_ADD: 1.5,
  FAVORITE_REMOVE: -1.5,
  MANUAL_MORE: 1.8,
  MANUAL_LESS: -1.8,
  MIN_QUICK_SKIP_MS: 1000,
  MAX_QUICK_SKIP_MS: 20000,
  QUICK_SKIP_RATIO: 0.15,
  COMPLETE_RATIO: 0.80,
  PARTIAL_RATIO: 0.35,
}
