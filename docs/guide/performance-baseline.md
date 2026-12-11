# Performance baseline

`npm run bench` times the benchmark samples: each runs in a 1280 × 720 window with the frame rate limit off, and after a warm-up the time between animation frames is measured. Use it before and after a change, on the same machine in the same state.

```
BENCH_WARMUP=15 BENCH_SECONDS=10 npm run bench
BENCH_FILTER=GPUCull npm run bench          # the cases whose name or sample contains it
BENCH_OUT=bench.json npm run bench
```

## One run, for orientation

2026-12-11, Apple M1 laptop, Electron 38 (Chromium, Metal), 15 s warm-up, 10 s measured, at commit `next/webgpu-roadmap` after the review fixes.

| Case | median ms | mean ms | 95th percentile ms |
| --- | --- | --- | --- |
| 20 000 meshes, CPU culling (`?gpuCull=0`) | 93.1 | 145.4 | 351.2 |
| 20 000 meshes, GPU culling | 21.6 | 49.5 | 154.7 |
| 20 000 meshes, GPU culling, draws recorded every frame (`?bundles=0`) | 57.9 | 57.6 | 81.9 |
| 20 000 meshes behind walls, CPU culling | 104.5 | 141.3 | 381.6 |
| 20 000 meshes behind walls, GPU culling with occlusion | 26.3 | 29.8 | 64.9 |
| `Sample_drawCall` | 92.2 | 91.0 | 112.4 |
| `Sample_InstancedrawCall` | 17.8 | 21.4 | 59.5 |
| `Sample_InstancedrawCall2` | 14.3 | 16.1 | 33.5 |

Cluster level of detail (`@orillusion/cluster`), same machine and day, 10 s warm-up, 10 s measured, on `feature/cluster-lod`:

| Case | median ms | mean ms | 95th percentile ms |
| --- | --- | --- | --- |
| cluster LOD, 10 000 instances of a million triangles | 59.0 | 57.4 | 201.4 |
| cluster LOD, 2 500 instances of 130 000 triangles | 20.9 | 22.6 | 58.5 |
| no LOD, 2 500 instances of 130 000 triangles (`?mode=instanced`) | 270.3 | 257.7 | 800.6 |

## Reading the numbers

* They are one machine's. A second run a few minutes earlier, with a 6 s warm-up, gave medians within a few percent for the heavy cases (99.9, 21.0, 62.7, 115.8 ms) and up to 30 % off for the light ones (14.0 and 21.4 ms for the two instanced samples): below about 20 ms a frame the noise is as large as most changes worth measuring. Run a case several times before believing a difference.
* The mean is well above the median where a few frames take very long (the 95th percentile shows them). What those frames are has not been traced. Compare medians for steady cost and the 95th percentile for hitches.
* What the table does show: on this scene GPU culling brings the median frame from 93 ms to 22 ms, cached bundles account for most of that (58 ms without them), and with occluders in the scene the frame goes from 105 ms to 26 ms.
