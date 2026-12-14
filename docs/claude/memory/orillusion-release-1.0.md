---
name: orillusion-release-1-0
description: "All local work is to be released as 1.0.0 the way 0.9.x was: chain/18..20 branches with PRs to dev, version on dev, dev -> main PR \"v1.0.0\", tag on main"
metadata:
  node_type: memory
  type: project
  originSessionId: 332560ef-1fa1-4494-a3e8-bfdf26243d05
  modified: 2026-12-13T15:19:32.220Z
---

On 2026-12-13 the user decided that all the local work is the base of the **1.0.0** release (not 0.10.0), published the same way as the previous releases, and approved the plan ("可以 按这个方案做").

How earlier releases were made (from the Orillusion/orillusion repo): feature branches open PRs to `dev`; 0.9.5 used stacked branches named `chain/NN-short-name` (05..17), each with its own PR to `dev` (#520–#527), fixes as `fix/short-name`; the version is set on `dev` ("chore: bump version"); then a PR `dev` → `main` titled with the version ("v0.9.2" #500, "release v0.8.4"), merged, tagged. 0.9.5 was tagged on `dev` and its PR #529 to `main` was never merged, so `main` is at 0.9.2. There is no branch named after a version except the old `0.9` dev line.

The 1.0.0 branches (rebuilt from the local ones; the root version bumps 0.10.0 / 0.10.0-dev.1 were dropped, sub-package bumps kept):
- `chain/18-integration-all` = old `integration/all` (35 commits over dev)
- `chain/19-webgpu-roadmap` = old `next/webgpu-roadmap` (+53)
- `chain/20-cluster-lod` = old `feature/cluster-lod` (+24, the last renames 0.10 to 1.0.0 in CHANGELOG, `docs/UPGRADE_1.0.md`, `docs/release/1.0.0-*.md` including PR drafts)
- `notes/handoff`: orphan branch with `docs/claude/` (HANDOFF.md and copies of these memory files), never merged.

Remaining steps: push (needs the user's `gh auth login` with write access), open the three PRs to `dev`, merge in order, set 1.0.0 on `dev`, PR `dev` → `main` "v1.0.0" (closes #529), tag `v1.0.0` on `main`, `npm publish`. Merging, tagging and publishing each wait for the user's word.

**Why:** the user is moving to another computer and wants the work on GitHub and released as 1.0.0.

**How to apply:** new work goes on top of `chain/20-cluster-lod` (or a new `chain/21-...`). Related: [[orillusion-plan-branches]], [[orillusion-cluster-lod]], [[orillusion-webgpu-roadmap]].

2026-12-14 decisions: glTF `BLEND` goes the way of three.js / Babylon.js ("选b 直接和其他引擎对齐"; verified in their sources: three GLTFLoader sets `transparent = true; depthWrite = false` and sorts transparents back to front; Babylon maps BLEND to `MATERIAL_ALPHABLEND`, its docs say alpha-blended meshes are not written to depth and are sorted by bounding-sphere centre). Done on the Mac in new branch `chain/21-gltf-blend` (on top of `chain/20`): the glTF converter uses `LitMaterial.alphaMode = 'BLEND'`; `EntityCollect.autoSortRenderNodes` sorts transparent renderers far to near by default (bound centre, once per `Time.frame`, `needSortOnCameraZ = false` opts out); tests `test/loader/GLTFAlphaBlend.test.ts` and two in `RenderOrder.test.ts`; CHANGELOG BREAKING, `docs/UPGRADE_1.0.md`, checklist ticked. Committed on the Mac as `1f64d40` (local only, not pushed; server copy synced by fetching from the Mac). Verified on the Mac: build + size OK, full `npm test` 117 files pass, samples 192/192 clean, pictures unchanged except timing noise. The user then said to align the rest too ("一起对齐"): commit `950ac24` on the same branch: glTF `MASK` -> `LitMaterial.alphaMode = 'MASK'` + file cutoff (it was blended and its `USE_ALPHACUT` was never on, so nothing was cut), `OPAQUE` with base colour alpha < 1 stays opaque, blended + emissive no longer `BlendMode.ADD`. Verified on the Mac: 117 test files pass, samples 192/192, pictures unchanged (a `Sample_Transparency` view change was mouse input during the sweep; a rerun matched). Left alone on purpose: `PBRLItShader` discards at `alpha <= cutoff` where glTF says `<` (changing it would touch every LitMaterial MASK user).

npm as of 2026-12-14: core 0.9.5, physics 0.4.0, physics-rapier 0.1.0 (published with rapier ^0.14; repo has ^0.19 -> needs 0.2.0), media-extention 0.4.0 (repo changed, same version -> 0.4.1), stats 0.3.0, particle 0.2.0 (repo 0.3.0 unpublished), graphic 0.3.0 (repo 0.4.0 unpublished), geometry 0.3.0 (repo 0.3.1), atmosphere 0.1.0 (repo 0.1.1), ammo 0.2.1; inspector, cluster, post never published. CDN `cdn.orillusion.com` is Aliyun CDN (`*.w.cdngslb.com`, Tengine) in front of an Aliyun OSS bucket; syncing means uploading to that bucket, which needs the user's Aliyun access. The handoff's "sRGB 开关" could not be traced in notes, code, commits or the orillusion-gis notes.

2026-12-14 later ("按照你的建议去做"): branch `chain/23-release-prep` (`f18eb5c`, on `chain/22`): glTF specular per the extension (`specularF90` private var in `BRDF_frag`, 1 unless `USE_KHR_SPECULAR`; the engine's own specular intensity unchanged), sheen/anisotropy default factor 0, `dist/orillusion.umd.cjs` for `require` (copied in `scripts/minify.mjs`; old `.js` gave 0 exports under require), physics-rapier 0.2.0, media-extention 0.4.1, inspector/cluster peer `>=1.0.0`, UPGRADE "Packages to update with the core" + "Known limits", checklist decisions, PR drafts `docs/release/1.0.0-pr-{gltf-blend,cluster-scan,release-prep}.md`. Verified on the Mac: build, size 252.5 KB, `npm test` 117 files on GPU, `npm run test:ci` 117 on SwiftShader (it runs on macOS too), samples 193/193, `npm run docs` ok (only maxAnisotropy link warnings). Note: `build:test` wipes the UMD files from `dist`; only `npm run build` makes them. Still waiting: push/PRs (Mac `gh` not installed; JingwenBai write access unchecked), CDN upload (needs the user's Aliyun OSS access), "sRGB 开关" dropped as untraceable.
