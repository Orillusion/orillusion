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
