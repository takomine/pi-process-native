# Changelog

All notable changes to this project will be documented here.

## 0.1.1 — 2026-08-16

### Fixed

- Reserved process slots and names across concurrent starts.
- Prevented pending starts from escaping session shutdown cleanup.
- Bounded `taskkill` helper execution and reported unconfirmed termination.
- Corrected discarded-byte accounting for oversized log chunks.
- Pruned completed process records immediately to the documented 32-record limit.
- Rejected fractional process-count and log-buffer configuration values.

### Added

- Concurrency cancellation for the existing Windows CI workflow.
- Regression coverage for concurrency, shutdown races, spawn failures, stop behavior, log accounting, and record pruning.

## 0.1.0 — 2026-08-15

### Added

- Session-owned background process supervision for Windows.
- Start, list, status, logs, wait, and stop actions through one model tool.
- Native executable mode and verified PowerShell 7 command mode.
- Literal output readiness detection with bounded startup waits.
- Bounded in-memory logs and Windows process-tree cleanup.
- `/processes` user command for inspection and emergency cleanup.
