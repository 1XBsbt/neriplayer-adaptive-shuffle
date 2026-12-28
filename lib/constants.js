/**
 * Core constants aligned with NeriPlayer's TrackInsight / MusicMood model.
 */

export const SCHEMA_VERSION = 1
export const STORAGE_KEY = 'adaptive_shuffle_v1'

/** Keep total serialized state safely under NeriPlayer's 1 MB storage limit. */
export const MAX_STORAGE_BYTES = 750 * 1024
export const MAX_CACHED_SONGS = 2400
export const MAX_TAG_DICT = 1500
export const MAX_ARTIST_PROFILES = 600
export const MAX_RECENT_PLAYED = 80
export const MAX_PROFILE_TAGS = 200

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
