# bench-esp: ESP simulation speed, base vs new, in one call

Compares two iter-builder trees (an engine bump, a shim change, ...) on the same ESP32 fixtures and tells you how much faster `new` is and whether anything observable changed.

```
node scripts/bench-esp/compare.mjs --base <ref|path> --new <ref|path> [options]
npm run bench:esp -- --base dev --new agent/shim-waiti --profile snake
```

`<ref>` is any commit of this repository (`dev`, `40fa65e`, `HEAD~1`); a detached worktree is created under the run directory and removed at the end. `<path>` is an existing iter-builder tree (needs `src/index.mjs`); it is used as is, with uncommitted changes, and never deleted.

| option | default | meaning |
|---|---|---|
| `--fixtures` | `c3/idle,c3/heartband,c3/plant,c3/clock,c3/snake,s3/idle,s3/heartband` | `<chip>/<name>` from `scripts/bench-e7/fixtures.mjs`; chips `c3`, `s3` |
| `--rounds` | 3 | interleaved rounds; the table shows the median wall time |
| `--virtual-ms` | 5000 | virtual time per run (the fixture scenarios are written on 0-5000 ms) |
| `--profile` | none | fixtures to profile after the timed rounds (`snake` = every selected chip, `s3/heartband` = one) |
| `--allow` | none | differences you expect: `serial`, `events`, `checks`, `shift` |
| `--max-shift-us` | no limit | fail if event timestamps move by more than this (content must match regardless) |
| `--work` | `<tmpdir>/iterb-bench-esp` | run directory parent; JSON and .md land here unless `--out` |
| `--out` | `<work>/compare-<time>.json` | full data; the table is also written next to it as `.md` |
| `--home` | `ITERB_HOME` or `~/.iterb` | installed packages/libraries to share (read through junctions) |
| `--lock` | `<tmpdir>/bench.lock` | machine-wide lock shared with other heavy ESP runs |
| `--min-free-gb` | 3 | refuse to start (after taking the lock) with less free physical memory |
| `--platform` | 3.3.11 | esp32 platform version the fixtures are built with |
| `--keep` | off | keep the run directory (builds, caches, per-run JSON) for inspection |

What it does, in order:

1. Resolves both sides; for refs adds worktrees at `run/trees/a` and `run/trees/b` (equal-length paths, since the shim source path is compiled into the firmware).
2. Builds a run-only `ITERB_HOME`: `packages`, `libraries`, `indexes`, `downloads` are junctions to `--home`; `cache/` is separate per side (`run/caches/base|new`, renamed into `run/home/cache` while that side runs), so object/core/discovery caches never cross. Both sides see the same `ITERB_HOME` path and the same sketch directory.
3. Takes the lock (`mkdir`; if it exists, prints `owner.txt` and polls every 30 s), writes `owner.txt`, checks free memory.
4. Builds every fixture once per tree, then runs `rounds` rounds; within a round each fixture runs on both sides back to back (odd rounds base first, even rounds new first), each run in a fresh `node` process (`side.mjs`). Only the `simulate` call is timed.
5. Optional profile per side (PC of core 0 after each `run_until` batch, weighted by cycles: idle share and top functions). Idle = the FreeRTOS idle task or, on RISC-V, a core stopped right after a `wfi` (this includes the shim waiting for a host reply, which `run_until` fast-forwards; the top list still names the function holding that `wfi`). The whole batch is credited to where it ended, so a firmware that does a host round trip every batch shows as nearly all idle although the round trip's own instructions are where its wall time goes (c3/snake: ~1000-1300 executed cycles of 4000 per batch, measured by single-stepping). Not part of the medians.
6. Releases the lock, compares, prints the table, writes JSON and .md, removes worktrees, unlinks junctions (link only, never the target) and deletes the run directory.

Correctness columns, per fixture (base and new first-round results):

- serial identical: the exact serial bytes.
- events identical / max shift: event content without timestamps must match one by one; if it does, the largest timestamp difference is shown. Timestamps are every numeric `us` field: the event's own and the instants carried in its data (a `text` event's `data.us`, a `text-shown` event's `runs[].us`).
- checks: the `ok` vector of the scenario's assertions.
- overshoots: runs that the engine stopped with `SIM_UNSUPPORTED` / `deadline-overshoot`; must be 0 on both sides.
- Also fails on any other simulation error, and when one tree's rounds disagree with each other (non-determinism). Other fields (probes, device state, boot, ...) are listed as "reported only".

Exit code: 0 all identical (or allowed), 1 an unallowed correctness difference, 2 usage, 3 could not complete (lock, memory, build, child process).
