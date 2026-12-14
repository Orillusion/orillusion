---
name: orillusion-cluster-lod
description: "Cluster level of detail (virtual geometry) for Orillusion: package @orillusion/cluster on branch feature/cluster-lod; what stage 1 did, how it deviates from the plan, what is next"
metadata:
  node_type: memory
  type: project
  originSessionId: 332560ef-1fa1-4494-a3e8-bfdf26243d05
  modified: 2026-12-12T13:56:14.697Z
---

On 2026-12-11 the user said to build the new rendering feature first ("先做那个新的渲染功能吧"), ahead of the 0.10.0-dev.1 release (which waits for the user's GitHub and npm logins). The staged plan is `docs/design/cluster-lod-plan.md` (section 8 keeps the progress). Work is on local branch `feature/cluster-lod`, on top of `next/webgpu-roadmap` (see [[orillusion-webgpu-roadmap]]); nothing is pushed.

Stage 1, first version, done the same day:
- Core: `USE_VERTEX_PULL` (the node supplies `ORI_VERTEX_PULL_DECL` with `fn ORI_PullVertex`; colour, depth, shadow, point shadow and velocity entry points) and `CameraCullHooks` (nodes called before each camera's render pass, independent of `setting.render.gpuCull`).
- Package `packages/cluster`: `ClusterBuilder` (own TypeScript clusterizer, grouping and edge-collapse simplifier: no meshoptimizer, because adding it needs a download the user has not approved), `ClusterMesh` (`.oclm`, uncompressed), `ClusterRenderer` (extends `MeshRenderer` with a per-device placeholder geometry; one compute pass per camera, one indirect draw), `clusterMeshFromGeometry` / `clusterMeshFromObject`, `@orillusion/cluster/builder`, CLI `orillusion-cluster model.glb`.
- Tests `test/graph/ClusterRenderer*.test.ts`, sample `samples/benchmark/Sample_ClusterLOD.ts`, three `npm run bench` cases, guide `docs/guide/cluster-lod.md`.
- Numbers on the M1 laptop, 1280 x 720: 2 500 instances of 130k triangles 20.9 ms median against 270 ms without LOD; 10 000 instances of 1M triangles 59 ms (10.8M triangles drawn).

Things learned that are easy to get wrong again:
- Builder quality hinges on grouping: groups of 16 (not 8), leftover small groups merged, clusters moved between groups to shorten shared outlines; otherwise outlines locked level after level stay dense and coarse levels get huge errors. Level errors add as root sum of squares.
- Pixel picking answers for the pointer position of an earlier frame: an automated click with no pointer move before it picks the old place.
- `mesh.sphere` is the tight bound for culling; `mesh.lodSphere` (around all cluster spheres, much larger) is only for the conservative prefix bound in the compute shader.
- Packages with an `exports` map resolved to `dist` in the dev server (stale builds were tested); `vite.config.js` now has `conditions: ['module:dev']` and the maps a `module:dev` entry.
- The test machine's load (other sessions) makes 60 s tests time out on SwiftShader; rerun before blaming a change.

Later on 2026-12-11 the user asked to finish the rest of stage 1 and the web loading work ("把剩下的做完 网页上加载的优化也做完"). Done:
- Several materials: a material number per triangle in the build input, one material per cluster, the picked clusters sorted by material on the GPU (`CsMain` → `found`, `CsFinish`, `CsSort` → `draws`), one indirect draw per material; `clusterModelFromObject` returns mesh and materials; the CLI keeps glTF material numbers and names.
- Normal maps needed nothing: the engine takes the tangent frame from screen derivatives in the fragment stage.
- Per instance: `setInstanceColor`, `setInstanceVisible` (instance is 20 floats, a hidden one has alpha below zero), `instanceAt(worldPos)` on the CPU after the engine's pixel pick. No G-buffer change.
- File format version 2 (`ClusterCodec.ts`): quantized, delta coded, deflate through the browser's `CompressionStream`; clusters coarse to fine and vertices in order of first use, in pages; any leading pages are a closed mesh. `ClusterMesh.stream(url)` / `fromStream` resolve after the first page; the renderer draws what is there (`loadedError`: clusters with an error below it count as the finest). `serialize` and `parse` are async now.
- A million triangles: 43 MB of arrays, 9.2 MB file, first page 25 KB.
- Tests `test/graph/ClusterRendererFeatures.test.ts`, one more in `test/components/LogDepth_Lights_Pick.test.ts`; sample `samples/benchmark/Sample_ClusterModel.ts`.

On 2026-12-12 the user said to leave the release aside and do everything that can be done ("先不用管发布 把能做的都做完"). Done:
- Occlusion culling (`renderer.occlusionCulling`, default on): the view camera tests instance and cluster boxes against the engine's `HiZPass` pyramid in two looks. `CsMain` against the previous frame's pyramid notes what is hidden in a `late` buffer; after the opaque scene, `cullLate` runs `CsLate` against this frame's pyramid and core's new `CullHooksLatePass` draws what came into view (`CameraCulled.cullLate` / `drawLate`). Off under `useLogDepth` and without `indirect-first-instance`. Test `test/graph/ClusterOcclusion.test.ts`; sample `Sample_ClusterLOD?walls=1`.
- `ClusterMesh.open(url | reader)`: on demand by level. The shader counts clusters drawn for want of finer ones (`args[3]`, `readStats().waiting`), the renderer reads it back and calls `mesh.requestMore()` (Range requests).
- `buildClusterMeshInWorker(worker, input)` and the entry `@orillusion/cluster/worker`.
- Renderers share a material: each sets a bind group of its own buffers after `bindPipeline`; the material's passes hold those of the first renderer of the frame.
- File version 3: triangles reordered per cluster (`mesh.orderTriangles()`), edge FIFO coding, parallelogram prediction of positions and uvs. A million triangles: 7.2 MB (was 9.2).
- Also in core that day: a user-set `renderOrder` is kept (`setAutoRenderOrder`), stable order of equal render orders, `Material.blendMode` moves renderers to the transparent list, `canvasConfig.requiredFeatures` / `requiredLimits`. `test/samples/bench.mjs` waits for `__benchReady === true`.

Later on 2026-12-12 the user agreed to meshoptimizer as a third-party dependency of the package, not of the core ("我们可以作为第三方库引用呀 不用写到引擎内核里", then "可以 下载吧"): npm `meshoptimizer` 1.3.0, root devDependency and dependency of `packages/cluster`. Done:
- `ClusterBuildOptions.simplifier` (`ClusterSimplifier`), entry `@orillusion/cluster/meshopt` with `meshoptSimplifier({ normalWeight = 0.1, maxErrorStep = 2 })`. The worker entry and the CLI use it (`--own-simplifier` for the other); `ClusterBuilder.build` without the option keeps the own simplifier and loads nothing.
- Learned: meshopt's default mode gets stuck on real models (seams), so `Permissive`; material lines are kept by one local vertex per material plus lock value 2. Forcing half per round made far instances cost more; taking only a quarter when half costs over `maxErrorStep` times as much cut the 10 000 x 1M scene from 10.8M to 1.3M triangles (weight 0). Weight 0 smooths rough surfaces at a distance; 0.1 looks like the own simplifier. The own simplifier under-reports its error 1.5x to 3x.
- Bench: own 16 ms / 47 ms (130k / 1M scenes), meshopt 0.1: 22 / 22 ms, build of 1M 19 s -> 8 s. `BENCH_SHOTS=<dir>` saves pictures. Comparison script: scratch `cl/cmp.ts` (true distance to the original by a grid), not in the repo.

Later still on 2026-12-12 the user said to finish what was not done ("没做的做完"). Done:
- The builder measures the error of every level against the original (`_deviation`, `ClusterDistance.ts` `TriangleGrid`): new triangle centres to the original surface, dropped places (each cluster carries its 16 farthest, `lost`) to the new surface; error = max(simplifier's, measured); a part gone as a whole counts for its size. Fixes the own simplifier's low reports and makes thin parts that fold up count. Build of 1M: meshopt 8 -> 11 s, own 19 -> 21 s.
- meshopt's clusterizer was tried (scratch `cl/clus.ts`) and not adopted: 5-10 % fewer triangles on the smooth model, up to 40 % more on hard-edged ones, slower.
- File version 4, pages by place: clusters sharing parent sphere+error are a group; a vertex is dropped in exactly one group, so it belongs to the first page (file order) that uses it and nothing is duplicated. Page 0 = coarsest groups; other pages = groups of one depth near each other (`pageTriangles` 8192), each with the pages it needs. `ClusterMesh`: `requestPages`, `pageInfo`, `sourcePage`, `isFinestLoaded`, `version`, `pageListeners`; `loadedError` is gone.
- Renderer: GPU cluster table holds only loaded clusters (20 words: + want page, own page), rebuilt per `mesh.version`; compute marks wanted pages in a feedback buffer (binding 8), read back -> `requestPages`; `_onPage` asks for the next finer pages on the CPU at once (16 instances at most).
- In place of a hierarchy: an instance with more than 256 clusters to look at notes stretches of the table behind `found`, and `CsWork` threads look at them in parallel (2M landscape with all loaded: 38 -> 11 ms). WGSL: `from` is a reserved word; no backticks in shader comments (template literal).
- `samples/benchmark/Sample_ClusterTerrain.ts`, two bench cases, `BENCH_CASE='name|target|query'`, CLI `--page-triangles`.

On 2026-12-13 ("把没做完的昨做完", then "不做了" before the 8M browser run finished): an opened mesh keeps each page's vertices/indices apart (`pageData`, `vertexAt`, `indexAt`), `memoryBudget` lets go of pages not drawn from for a second (`touchPages` from compute marks bit 2, `releasePages`, a page others need stays); GPU vertices/indices get per-page stretches of growable buffers (`Space` allocator), the passes hold a stand-in buffer and draws bind the real ones. Page unpacking measured at ~2 ms, left on the main thread. Bench: 2M landscape with 24 MB budget held ~40 MB (pages drawn within the last second stay). Branch renamed to `chain/20-cluster-lod` ([[orillusion-release-1.0]]).

Not done: validation with a real model of tens of millions of triangles (none in the repo: the largest local glb is 110k triangles; needs a download the user has to allow).

**Why:** the user wants Nanite-like rendering as an independent package with only generic hooks in core.

**How to apply:** continue from section 8 of the plan; keep "cluster" out of core names; verify with `TEST_FILTER=ClusterRenderer`, `BENCH_FILTER=LOD npm run bench`.

2026-12-14 (user approved the download, "下载一个 做下验证"): Stanford Thai Statue (`xyzrgb_statuette.ply.gz`, 10M triangles, big-endian PLY; research-only licence, kept in `~/models` on the work Mac, never in the repo or CDN). Converter `~/models/ply2oclm.mjs` (not in repo) -> `~/orillusion/scratch-models/thai_w{0.1,0}.oclm` (git-excluded locally): 72 MB, 22 levels, 161 s build. New `samples/benchmark/Sample_ClusterFile.ts` (?url=, in `no-canvas.json`), committed with plan section 8 entries for 12-13 and 12-14 on new branch `chain/22-cluster-scan` (`52c8aac`, on top of `chain/21-gltf-blend`). Results: 5.1 ms orbiting one, 8.6 ms for 100 (1e9 triangles), first picture 0.05 s; normal weight 0 vs 0.1 nearly identical on the scan (0 saves 7-8 %), so the default stays 0.1. `memoryBudget` is soft on the scan too. Gotcha: with `lightY=30` the statue was back-lit and looked black; the sample now defaults to 210.
