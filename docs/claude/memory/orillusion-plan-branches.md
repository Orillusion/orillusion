---
name: orillusion-plan-branches
description: "State of the Orillusion v0.9.5 improvement plan — seven local unpushed branches, what is deferred to the user"
metadata:
  node_type: memory
  type: project
  originSessionId: 332560ef-1fa1-4494-a3e8-bfdf26243d05
  modified: 2026-12-10T09:47:02.763Z
---

As of 2026-12-10 the development-plan work lives in seven local branches, none pushed or merged: `feat/visual-regression` (base of the other six), `chore/remove-placeholders`, `feat/gltf-meshopt-instancing`, `feat/gpu-driven-draw`, `feat/ktx2`, `fix/readd-to-scene`, `chore/tree-shaking`. Each passed its own full test run and build. `integration/all` (local, unpushed) merges all six onto `feat/visual-regression` and carries later fixes that the feature branches do not have (default quad shader, GPU cull for point shadows / captures, incremental cull sync, CHANGELOG); it passes the full suite on GPU and on SwiftShader. It is the branch to review or merge.

Later on 2026-12-10 `integration/all` (head e9b8cfa) also got: reflection probes fixed and GPU-culled, `HairMaterial` compiling again, cull sync noticing in-place `materials` writes, LODGroup / water test waits widened for SwiftShader (the old "flake" was a silent 5 s timeout). Verified at that head: 90 test files pass on GPU and on SwiftShader, build passes, 257.1 KB gzip start-up (budget 265). Still undecided by the user: bundling a zstd decoder (vendoring fzstd was denied by the permission classifier — do not retry without explicit consent), glTF BLEND depth write. Known broken upstream and untouched: `GlassMaterial` constructor (never adds its colour pass), the prefab-only SSS shader (stale G-buffer outputs).

Release preparation (2026-12-10, head 65ecb8c): version set to 0.10.0, `docs/UPGRADE_0.10.md` (docs/ is gitignored, added with -f), `npm run test:samples` sweep (183 samples: 158 clean, the rest missing CDN assets as on main, plus `Sample_ExtensionTextures` exceeding 16 textures per stage on Electron 38 only), CI test limit raised to 60 min (unverified — never pushed). Spot check on Chrome 158 was clean. Not covered: Windows/D3D12, Safari, Firefox.

**Why:** the user asked for the plan to be executed goal by goal; pushing, merging and releasing stay with the user.

**How to apply:** superseded on 2026-12-13 by [[orillusion-release-1.0]]: `integration/all` and `next/webgpu-roadmap` live on as `chain/18-integration-all` and `chain/19-webgpu-roadmap`. Never merge without being asked. Still open and waiting for the user: GIS migration (user said "最后再说"), GUI port vs drop, material slot API, the package entry change to `dist/es/index.js`, hosting `packages/basis` and the meshopt decoder on their CDN. `src/index.ts` is generated (dev server start regenerates it) and conflicts between branches.
