# Changelog

All notable changes to **Adaptive Shuffle for NeriPlayer** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-28

### Added
- Initial cross-platform `@neri 1` mod package supporting Android, iOS, and Desktop (`NeriPlayer-Desktop`).
- Compact local feature cache for NeriPlayer's `audio.analysis` (17 moods, energy/brightness coordinates, BPM, and hierarchical `Category-Subcategory` genre tags) with LRU eviction and 1 MB storage budget guard.
- Dual-layer adaptive taste learning: long-term EMA profile (with optional 4-slot circadian time buckets) + rolling short-term session drift reacting immediately to quick skips, completions, and favorites.
- Cold-start bootstrap from `neri.history` and local favorites, plus same-artist feature inference for unplayed tracks.
- Adaptive shuffle hooks (`queue.transform` and `player.beforeNext`) with Softmax temperature sampling, artist spacing, smooth mood transitions, and anti-filter-bubble exploration.
- Song menu quick feedback ("More like this vibe" / "Less like this vibe"), settings sliders/buttons, and `zh` / `en` localization.
- Automated unit test suite, offline listening simulator, and GitHub Actions CI/Release workflows using official `pack.py`.
