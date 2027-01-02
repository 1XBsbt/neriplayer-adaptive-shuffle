# Changelog

All notable changes to **Adaptive Shuffle for NeriPlayer** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.3.1] - 2027-01-02

### Fixed
- **Empty-profile cold-start balance (`lib/scorer.js`)**: Only applies the optimistic neutral prior and uncached freshness bonus when a target taste signal actually exists, preventing unanalyzed tracks from unfairly outranking analyzed unheard tracks (99% → ~50%) on an empty profile.
- **Accurate "Why This Track?" explanation (`lib/ui.js`, `lib/shuffle.js`, `lib/scorer.js`)**: Matches recorded decisions strictly by `songKey` so manually selected tracks never display a previous pick's reason, and records actual post-rerank scores including `artistGap` and `MMR` diversity adjustments.

## [0.3.0] - 2027-01-02

### Added
- **"Why This Track?" Recommendation Explanation Panel (`lib/scorer.js`, `lib/ui.js`, `mod.js`, `i18n/*`)**: Displays a live score breakdown of the current or next adaptive pick in both the Taste Dashboard and the Player Card (showing ranked weighted factors such as Mood Match, Unheard Track Boost, 7d+ Rediscovery, Exploration Draw, Smooth Transition, and Repeat Cooldown).

### Improved
- **Real-World Anti-Repeat Tuning (`lib/scorer.js`)**: Raised the optimistic Bayesian prior and freshness boost for unanalyzed tracks in the user's own playlists, and upgraded multi-day satiation decay to a 72-hour half-life with gentle 7-day play-count saturation so previously cached tracks no longer monopolize large playlists the next day.
- **Cross-Window Artist Diversity Backfill (`lib/shuffle.js`)**: When the Top-64 head reranking window is saturated by a single dominant artist, pulls in up to 12 highest-scoring tracks by other artists from outside the window so `artistGap` stays effective even in extreme single-artist-heavy playlists.

### Fixed
- **Respect queue end when repeat is off (`lib/shuffle.js`)**: `pickAdaptiveNext` now returns `null` at the end of the queue instead of wrapping around to earlier tracks, letting NeriPlayer's native repeat-off / repeat-all setting take over cleanly.
- **Prevent double-learning & anchor leakage (`lib/profile.js`)**: Tagged session events by learning source (`exact` / `inferred` / `none` / `anchor`) so late `audio.analysis` events never double-learn exact completions or write session-only tap anchors into the long-term taste profile.
- **Time-decayed recency step penalties (`lib/scorer.js`)**: Multiplied `state.recent` song and artist step penalties by exponential time decay so 30-day-old entries no longer carry stale cooldown penalties.
- **Independent favorite & mood-lock sync timestamps (`lib/profile.js`, `lib/sync.js`)**: Stored an independent `fts` timestamp for favorite toggles (preventing `audio.analysis` on another device from resurrecting an unfavorited track), and stopped `backfillRecentAnalysis` from bumping `moodLock.updatedAt` when enriching acoustic fields.

## [0.2.4] - 2027-01-01

### Fixed
- **Large-playlist positional bias (`lib/profile.js`, `mod.js`)**: `readHistoryMap` now queries `neri.history.of()` in 500-song batches across all unique tracks instead of slicing only the first 500 songs, eliminating second-half cold-start bias on 500+ track playlists.
- **Manual menu feedback persistence & flush serialization (`mod.js`, `lib/storage.js`)**: Fixed `"More like this"` / `"Less like this"` menu actions calling `store.flush()` without `store.markDirty()`, and serialized `store.flush()` with an in-flight lock so immediate writes are never skipped or raced.
- **Playback cooldown timestamp isolation (`lib/profile.js`, `lib/scorer.js`, `lib/sync.js`)**: Added a dedicated `lp` (last played) timestamp updated only on real playback finishes and history bootstrap, preventing `audio.analysis` updates, favorites, or manual feedback from falsely triggering recent-play cooldown penalties.
- **Cross-device Mood Lock clear tombstone (`lib/profile.js`, `lib/storage.js`, `lib/sync.js`)**: Added `moodLockClearedAt` LWW timestamp so switching back to Auto mode syncs cleanly without resurrecting an older device's Mood Lock.
- **Cross-device favorite preservation & Gist PATCH auth errors (`lib/profile.js`, `lib/sync.js`)**: Preserved `fav: 1` when another device has a newer `audio.analysis` timestamp (while propagating explicit unfavorite `fav: 0`), and surfaced `auth-failed` on HTTP 401/403 during Gist `PATCH`.

## [0.2.3] - 2027-01-01

### Fixed
- **Expired session skip resurrection (`lib/profile.js`)**: Switching playlists after a session has been idle for > 45 minutes now clears expired skip events instead of refreshing `session.updatedAt` and resurrecting expired song/artist penalties (reported by Dot).

### Improved
- **Native-Style Mood Spectrum & Tinted Mood Pill Cloud (`lib/ui.js`)**: Replaced the left-aligned donut chart with a full-width color-coded mood spectrum bar and a responsive `flow` cloud of tinted 5-bar waveform mood pills using NeriPlayer's exact 17-mood `MoodPalette` colors (zero wasted whitespace on PC desktop & mobile).
- **Artist Cover Fallback (`mod.js`)**: Also backfills missing artist covers (such as collaborative artists) from `neri.history.songs()` with zero additional permissions.

## [0.2.2] - 2026-12-31

### Improved
- **Dashboard Visual Overhaul (`lib/ui.js`)**:
  - Added an immersive blurred-cover **`hero`** header (using the playing song, recent track, or top artist cover) with quick vibe-lock actions.
  - Organized the dashboard into a clean sticky **3-tab `pager`** (*Moods & Vibe* / *Artists & Genres* / *Sync & Status*).
  - Added **interactive mood-inspector `chips`** under the mood donut chart that update the donut center label and acoustic coordinates live via `page.update()`.
  - Added **artist avatar covers (`coverUrl`)** in the Top Artists list and a horizontal **recent song cover strip (`covers`)** (tap any cover to lock its vibe), sourced directly from `neri.history` with zero extra permissions or storage overhead.
  - Compacted the **Genres & Tags** section to Top-5 `bars` + a compact multi-select **`chips`** pill cloud for blocking/unblocking tags (replacing the long vertical list).
- **Playlist-Switch Session Softening**: Switching to a new playlist (e.g., from a mixed list to a pure Touhou playlist) now softens residual weights from the previous session and anchors cleanly on the song you tapped.

## [0.2.1] - 2026-12-31

### Improved
- **Eliminated familiarity/cold-start bias ("rich-get-richer" loop)** by integrating four proven music-recommendation algorithms with zero new permissions and full `v0.2.0` state/sync compatibility:
  - **Bayesian Thompson Sampling (`Beta(alpha, beta)`)**: Replaces static exploration bonuses and removes the old Top-32 cutoff so unheard tracks naturally surface across the entire playlist while skipped tracks stay down-ranked.
  - **Dual-Scale Recency & Satiation Decay (2h acute + 48h multi-day)**: Uses `neri.history.of()` `lastAt` timestamps so songs played yesterday stay gently cooled down instead of replaying every day; songs unheard for 7+ days get a freshness boost.
  - **Maximal Marginal Relevance (MMR)**: Balances style relevance against redundancy across the last 4 queued tracks (artist, album, mood, tags) to prevent monotony while preserving smooth transitions.
  - **Spotify-Style Dithering**: Evenly spreads same-artist tracks with random offset and jitter across the tail of large playlists so artists never clump.

## [0.2.0] - 2026-12-28

### Added
- **Native Taste Dashboard (`neri.ui.page`)**: Rendered natively in NeriPlayer (M3E / Miuix on mobile, native UI on Desktop) with key stats, top mood donut chart, session energy trajectory area chart, genre tag bars, and a one-tap Library top bar button (`library.top`).
- **Embedded Playlist & Player Cards (`neri.ui.card`)**: Compact cards in playlist detail pages (showing local playlist analysis coverage + quick vibe chips) and the player menu (showing current song mood/tags + one-tap vibe lock).
- **Mood Lock (Presets & Playing Song)**: Lock shuffle to preset vibes (`Energetic`, `Upbeat`, `Healing`, `Late Night`, `Nostalgic`) or lock directly to the currently playing track's vibe from the dashboard, player card, or song menu.
- **Tag & Artist Soft-Blocking (CRDT LWW)**: Tap any genre tag or artist in the dashboard to temporarily block/deprioritize or restore it without modifying playlists.
- **Dual-Mode Cross-Device Sync (`lib/sync.js`)**:
  - **Offline Sync Codes**: Zero-network compressed `NPAS2:` Base64+zlib codes via clipboard copy/paste with lossless bidirectional state merging.
  - **Optional GitHub Gist Cloud Sync**: Private Gist sync scoped strictly to `api.github.com`, with auto-discovery of existing sync Gists, manual "Sync now", and 6-hour scheduled background sync.
  - Seamless `v1 -> v2` local state migration preserving all v0.1.0 learned data.

## [0.1.0] - 2026-12-28

### Added
- Initial cross-platform `@neri 1` mod package supporting Android, iOS, and Desktop (`NeriPlayer-Desktop`).
- Compact local feature cache for NeriPlayer's `audio.analysis` (17 moods, energy/brightness coordinates, BPM, and hierarchical `Category-Subcategory` genre tags) with LRU eviction and 1 MB storage budget guard.
- Dual-layer adaptive taste learning: long-term EMA profile (with optional 4-slot circadian time buckets) + rolling short-term session drift reacting immediately to quick skips, completions, and favorites.
- Cold-start bootstrap from `neri.history` and local favorites, plus same-artist feature inference for unplayed tracks.
- Adaptive shuffle hooks (`queue.transform` and `player.beforeNext`) with Softmax temperature sampling, artist spacing, smooth mood transitions, and anti-filter-bubble exploration.
- Song menu quick feedback ("More like this vibe" / "Less like this vibe"), settings sliders/buttons, and `zh` / `en` localization.
- Automated unit test suite, offline listening simulator, and GitHub Actions CI/Release workflows using official `pack.py`.
