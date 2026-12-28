# Changelog

All notable changes to **Adaptive Shuffle for NeriPlayer** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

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
