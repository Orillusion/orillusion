---
name: orillusion-public-assets
description: "Sample assets live in the `public` git submodule (Orillusion/assets, glb files in Git LFS) by design; how to populate it"
metadata:
  node_type: memory
  type: project
  originSessionId: 332560ef-1fa1-4494-a3e8-bfdf26243d05
  modified: 2026-12-11T03:20:34.580Z
---

In the repository, `public/` is a git submodule pointing at `git@github.com:orillusion/assets.git`. Sample models, textures and video come from there; the dev server serves `public/`, and the sample sweep falls back to `https://cdn.orillusion.com/` only for files missing locally. On 2026-12-11 the user confirmed this is the intended way to manage assets.

**Why:** the user designed it this way; an empty `public/` only means the submodule was never initialised, not that assets are missing from the project.

**How to apply:** do not propose moving assets into the main repo, replacing the submodule, or treating "missing CDN assets" as something only the user can supply. When samples report missing assets, check whether `public/` is populated first. To populate without an SSH key: `git -c url."https://github.com/".insteadOf="git@github.com:" submodule update --init --depth 1 public`. The 34 `*.glb` files are Git LFS objects (about 1.16 GB); without git-lfs installed they arrive as 132-byte pointer files, which the dev server serves as-is and which break samples that previously worked through the CDN, so fetch all of them (LFS batch API at `https://github.com/orillusion/assets.git/info/lfs/objects/batch`, verify sha256). Downloads still need the user's go-ahead. With `public/` populated (1.8 GB) the sweep ran 189 of 189 samples clean. Some files in the assets repo are absent from the CDN; syncing the CDN is the user's side. Related: [[orillusion-webgpu-roadmap]].

2026-12-14: on the work Mac the user's own `git clone --recursive` pulled `public` very slowly; the user said to re-pull on the Mac, not on another machine. Through the Mac's proxy it took about 5 minutes: `git -c http.proxy=<proxy> -c url."https://github.com/".insteadOf="git@github.com:" submodule update --init public`, git-lfs 3.8.1 (official release, sha256 checked) in `~/.local/bin`, `git lfs install --local` inside `public` only, `git lfs pull`: 34 of 34 LFS files, `git lfs fsck` OK, 1.7 GB.
