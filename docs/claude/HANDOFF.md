# 交接：换电脑后继续用 Claude Code 干活

写于 2026-12-13。这个分支（`notes/handoff`）只放工作笔记，不合并进任何分支。

## 在新电脑上恢复

```bash
git clone https://github.com/Orillusion/orillusion.git
cd orillusion
git checkout chain/20-cluster-lod            # 最新的代码
git submodule update --init public           # 示例资源（Git LFS，约 1.8 GB）
pnpm install
```

让 Claude 记起之前的工作：把这个分支里 `docs/claude/memory/` 的文件放进新电脑的 Claude 记忆目录。目录名是项目路径把 `/` 换成 `-`，例如项目在 `/Users/<你>/orillusion` 时：

```bash
git show notes/handoff:docs/claude/HANDOFF.md            # 这份说明
mkdir -p ~/.claude/projects/-Users-<你>-orillusion/memory
git archive notes/handoff docs/claude/memory | tar -x --strip-components=3 -C ~/.claude/projects/-Users-<你>-orillusion/memory
```

也可以在新会话里直接说：“先读 notes/handoff 分支里的 docs/claude/HANDOFF.md 和 docs/claude/memory/”。

## 1.0.0 的分支

照 0.9.5 的做法，一层叠一层，都向 `dev` 开 PR，按顺序合并：

| 分支 | 内容 |
| --- | --- |
| `chain/18-integration-all` | 截图回归测试、GPU 剔除、KTX2、glTF meshopt 与实例化、可摇树构建、后续修复（比 `dev` 多 35 个提交） |
| `chain/19-webgpu-roadmap` | HDR 输出、Worker 渲染、着色器插槽、光照贴图、质量分级、Profiler、Inspector 等（再多 53 个） |
| `chain/20-cluster-lod` | 新包 `@orillusion/cluster`（集群 LOD）和它需要的核心钩子；最后一个提交把文档里的 0.10 改成 1.0.0（再多 24 个） |

之后的步骤见 `docs/release/1.0.0-checklist.md`（在 `chain/20-cluster-lod` 上）：三个 PR 合进 `dev` → 在 `dev` 上把版本改成 1.0.0 → PR `dev → main`，标题 “v1.0.0” → 合并 → 在 `main` 上打标签 `v1.0.0` → `npm publish`。合并、打标签、发布都等你说了再做。

旧的本地分支名（`integration/all`、`next/webgpu-roadmap`、`feature/cluster-lod`、六个功能分支、`backup/next-before-regroup`）只在旧电脑上，没有推送，内容都已经在三个 chain 分支里。

## 文档（在 chain 分支上）

- 集群 LOD 方案和逐日进展：`docs/design/cluster-lod-plan.md`（第 8 节）；使用说明：`docs/guide/cluster-lod.md`
- 1.0 升级说明：`docs/UPGRADE_1.0.md`；发布清单和三份 PR 说明：`docs/release/1.0.0-*.md`
- `docs/` 在 `.gitignore` 里，往里加文件要用 `git add -f`

## 测试的状态

- `chain/20-cluster-lod` 的最后两个功能提交（按页存放和释放、并行扫描之后的那个）：集群测试在真机 GPU 上通过；推送前又跑了一遍全量测试，结果见推送时的说明。
- 只在 macOS 的 Chromium 上测过；Windows、Safari、Firefox、手机都没测。

## 等你决定的事

- 1.0.0 的合并、版本号、标签、npm 发布；`@orillusion/cluster` 是否一起发
- 集群 LOD：meshoptimizer 简化器默认法线权重 0.1 还是 0；要不要下载一个真实的千万面扫描模型做验证
- 之前留下的：sRGB 开关、zstd 解码器（需要下载）、混合物体自动深度排序、发布清单里的 7 处偏差
- CDN 同步：13 个示例需要的文件在 `Orillusion/assets` 里有、CDN 上没有（清单在发布清单的 Assets 一节）
