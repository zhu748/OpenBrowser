# Workspace catalog exact-read proof microbenchmark

## What changed

Before, every `Catalog.Read(ids)` performed exact file proof but materialized
and discarded the full SQLite image via `io.ReadAll`. The proof-only path now
hashes **all** bytes through a fixed 32 KiB buffer. Opening and actual SQLite
mutation transactions continue retaining verified original bytes. All path,
root and lock identity checks, layout checks before/after, private regular
file/single-link/volume/ACL checks, size/modtime/visible file identity checks,
digest comparison and existing publication reconciliation remain in the
same shared proof implementation. No cached digest shortcut, mtime-only
check, skipped file access, or relaxed validation. Other proof-only stage
and publication checks use the same bounded streaming path. This benchmark
measures **read operations only**, not mutation performance.

## Exact comparison and reproduction

- Baseline production code: branch checkout at
  tree `53e9f3221beaa72066471abc90a0b5ad04c2deee` (published in [25c3d0af](https://github.com/zhu748/OpenBrowser/commit/25c3d0affb489f17a5f78945e94c73db142b9294)), before the stream edit.
  Its `disk.go` SHA-256 was
  `ae3f6b0eff43290e11a65fa85d0d047de1357533ad821c51c6de72116c6fc590`;
  `catalog.go` SHA-256 was
  `8eee3ad9116890eb866b3eb565baca1c7599cd7f2bd844efbf3fc814ba7277ce`.
  We added the exact same opt-in benchmark test (without a production
  edit), ran it, then changed the proof implementation and reran it
  on the same machine. Each fixture is deterministic and the actual
  serialized SHA-256 was identical across pre/post runs.
- Go 1.27.5 linux/amd64; Linux 6.18.64 x86_64; modernc.org/sqlite v1.64.0.
  Host-reported CPU model Intel Xeon Platinum 8573C, 9 logical CPUs visible,
  ~9.73 GiB visible memory; benchmark explicitly GOMAXPROCS=2. Shared cloud
  environment, not dedicated CPU or controlled IO isolation; sequential
  runs with warm reads, normal GC for timing, no race instrumentation.
- Reproduce on each checkout (for baseline, copy only the exact
  `read_proof_bench_test.go` from this change to a detached checkout):
  ```sh
  cd desktop
  OPENBROWSER_WORKSPACE_READ_BENCH=1 GOMAXPROCS=2 go test -v -count=1 \
    -run '^TestWorkspaceCatalogReadProofBenchmark$' -benchtime=300ms ./internal/workspacecatalog
  ```
- Real SQLite fixtures, synthetic predictable IDs/tags/timestamp, one
  transaction and actual serialization/publication before measurement.
  No real user data, no HTTP, no DB seed/mutation inside measured reads.
  All results include the full `Catalog.Read` path (mutex, IDs, proof,
  and cloned response map/slices). One warm-up read per query. Three
  independent benchmark calibrations per query, and three single-call
  observations after forced GC with GC disabled through that call.
- The following sizes and SHA-256s matched exactly in both invocations:

  | Profiles | Total tags | UTF-8 bytes/tag | SQLite bytes | Synthetic SQLite SHA-256 |
  |---:|---:|---:|---:|---|
  | 1,000 | 2,000 | 16 | 200,704 | `6552287b38261b4189f83aef34290417d0b024080140ab4e61de559bcacca283` |
  | 4,000 | 48,000 | 80 | 6,918,144 | `185ed857e39a268d86a62ea502b74fb4ec597c3f5e5a672a9616d8504e81805a` |

## Observed summary

Medians of three ordinary benchmark samples; incremental Go heap high-water
proxy is the **maximum of three** isolated before/after `HeapAlloc` deltas
while GC was disabled. In those single-call samples the recorded
`TotalAlloc` delta exactly matched `HeapAlloc` delta, meaning the transient
Go allocation did not disappear through GC before the end-of-call snapshot.
This is **not** a sampled whole-process peak or RSS, and excludes native
memory/OS page cache. Timing spread below is real (shared-host load,
allocation/GC, and warm IO); make no global speed guarantee.

| Fixture/query | Alloc B/op baseline → streaming | Allocations/op baseline → streaming | Elapsed ms/op baseline → streaming | Observed no-GC heap increment maximum B |
|---|---:|---:|---:|---:|
| 1,000 / one | 475,955 → 50,572 | 211 → 195 | 0.692 → 0.298 | 484,048 → 59,360 |
| 1,000 / all | 764,287 → 338,863 | 1,235 → 1,218 | 3.169 → 0.880 | 771,720 → 347,048 |
| 4,000 / one | 15,621,014 → 50,848 | 226 → 195 | 27.683 → 7.646 | 15,623,904 → 59,520 |
| 4,000 / all | 17,416,132 → 1,845,679 | 4,289 → 4,257 | 49.315 → 11.947 | 17,417,688 → 1,853,304 |

For the 4,000-row fixture, requested one-row allocation shrank ~99.67% and
all-row allocation ~89.4%. The all-row result still allocates response data;
the proof's incremental heap no longer grows with SQLite image size.
The hash must still process all bytes, so CPU and IO duration scale with
the image. No comparison to Electron, Wails as a whole, Windows/macOS or
overall application memory is made.

## Unrounded raw samples

Each row lists the independent no-GC single-call sample and ordinary
benchmark calibration of the corresponding index; they are separate
measurement calls, not a paired execution. Duration units are as reported
by Go, ordinary bench time is ns/op. No-GC `TotalAlloc` delta and
`HeapAlloc` increment are both included.

| Build | Rows | Query | Sample | Heap Δ B | TotalAlloc Δ B | One call | Benchmark N | ns/op | B/op | allocs/op |
|---|---:|---|---:|---:|---:|---|---:|---:|---:|---:|
| baseline | 1000 | one | 1 | 475720 | 475720 | 3.108112ms | 525 | 868273 | 475882 | 211 |
| baseline | 1000 | one | 2 | 484048 | 484048 | 1.049082ms | 718 | 632249 | 476046 | 212 |
| baseline | 1000 | one | 3 | 475720 | 475720 | 356.913µs | 518 | 692379 | 475955 | 211 |
| baseline | 1000 | all | 1 | 771720 | 771720 | 918.87µs | 271 | 2468686 | 764416 | 1235 |
| baseline | 1000 | all | 2 | 771720 | 771720 | 939.482µs | 100 | 3168870 | 764287 | 1235 |
| baseline | 1000 | all | 3 | 763408 | 763408 | 719.639µs | 100 | 3670691 | 764199 | 1235 |
| baseline | 4000 | one | 1 | 15615688 | 15615688 | 23.442261ms | 32 | 27683106 | 15621014 | 226 |
| baseline | 4000 | one | 2 | 15623904 | 15623904 | 10.0409ms | 18 | 58349229 | 15620628 | 226 |
| baseline | 4000 | one | 3 | 15623904 | 15623904 | 11.249877ms | 13 | 25562016 | 15621292 | 226 |
| baseline | 4000 | all | 1 | 17417688 | 17417688 | 24.670565ms | 10 | 39841852 | 17415430 | 4289 |
| baseline | 4000 | all | 2 | 17417688 | 17417688 | 37.674663ms | 4 | 84539530 | 17417790 | 4289 |
| baseline | 4000 | all | 3 | 17417688 | 17417688 | 40.012299ms | 10 | 49314814 | 17416132 | 4289 |
| stream | 1000 | one | 1 | 51048 | 51048 | 415.505µs | 1116 | 298190 | 50572 | 195 |
| stream | 1000 | one | 2 | 59360 | 59360 | 307.705µs | 1074 | 327672 | 50567 | 195 |
| stream | 1000 | one | 3 | 51064 | 51064 | 283.883µs | 1239 | 281723 | 50580 | 195 |
| stream | 1000 | all | 1 | 338736 | 338736 | 1.529376ms | 342 | 949144 | 338863 | 1218 |
| stream | 1000 | all | 2 | 347048 | 347048 | 713.789µs | 368 | 837554 | 338931 | 1218 |
| stream | 1000 | all | 3 | 338736 | 338736 | 768.666µs | 396 | 879562 | 338842 | 1218 |
| stream | 4000 | one | 1 | 59520 | 59520 | 7.236226ms | 27 | 11595298 | 50999 | 195 |
| stream | 4000 | one | 2 | 51208 | 51208 | 6.560856ms | 50 | 7646179 | 50848 | 195 |
| stream | 4000 | one | 3 | 59520 | 59520 | 8.244488ms | 55 | 7034336 | 50832 | 195 |
| stream | 4000 | all | 1 | 1844992 | 1844992 | 8.949894ms | 25 | 14764674 | 1845621 | 4257 |
| stream | 4000 | all | 2 | 1853304 | 1853304 | 12.941115ms | 32 | 10651500 | 1845679 | 4257 |
| stream | 4000 | all | 3 | 1844992 | 1844992 | 18.7575ms | 32 | 11947106 | 1846179 | 4257 |

Benchmark commands both exited successfully. The complete baseline test took
9.805 s and the streaming test 6.122 s (includes fixture setup, GC and
benchmark calibration, not itself a read-speed measurement).
