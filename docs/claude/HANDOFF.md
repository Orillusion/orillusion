# 交接：换电脑后继续用 Claude Code 干活

写于 2026-12-13，2026-12-14 更新。这个分支（`notes/handoff`）只放工作笔记，不合并进任何分支。

## 在新电脑上恢复

```bash
git clone https://github.com/Orillusion/orillusion.git
cd orillusion
git checkout chain/23-release-prep           # 最新的代码（1.0.0 的最后一层）
git submodule update --init public           # 示例资源（Git LFS，约 1.7 GB，要装 git-lfs）
pnpm install                                 # pnpm 10 会跳过 electron 的安装脚本，再执行下一行
node node_modules/electron/install.js
```

让 Claude 记起之前的工作：把这个分支里 `docs/claude/memory/` 的文件放进新电脑的 Claude 记忆目录。目录名是项目路径把 `/` 换成 `-`，例如项目在 `/Users/<你>/orillusion` 时：

```bash
git show origin/notes/handoff:docs/claude/HANDOFF.md            # 这份说明
mkdir -p ~/.claude/projects/-Users-<你>-orillusion/memory
git archive origin/notes/handoff docs/claude/memory | tar -x --strip-components=3 -C ~/.claude/projects/-Users-<你>-orillusion/memory
```

也可以在新会话里直接说：“先读 notes/handoff 分支里的 docs/claude/HANDOFF.md 和 docs/claude/memory/”。

Windows 上：仓库的构建脚本用了 `find`、`mv`、`rm -rf`，在 Git Bash 里执行 npm 命令，或者先 `npm config set script-shell "C:\\Program Files\\Git\\bin\\bash.exe"`（按 Git 的安装位置改）。

## 1.0.0 的分支

照 0.9.5 的做法，一层叠一层，都向 `dev` 开 PR，按顺序合并。七个都已推到 GitHub：

| 分支 | 内容 | PR 说明草稿 |
| --- | --- | --- |
| `chain/18-integration-all` | 截图回归测试、GPU 剔除、KTX2、glTF meshopt 与实例化、可摇树构建、后续修复（比 `dev` 多 35 个提交） | `docs/release/1.0.0-pr-integration-all.md` |
| `chain/19-webgpu-roadmap` | HDR 输出、Worker 渲染、着色器插槽、光照贴图、质量分级、Profiler、Inspector 等（再多 53 个） | `1.0.0-pr-webgpu-roadmap.md` |
| `chain/20-cluster-lod` | 新包 `@orillusion/cluster`（集群 LOD）和它需要的核心钩子（再多 24 个） | `1.0.0-pr-cluster-lod.md` |
| `chain/21-gltf-blend` | glTF 的 BLEND / MASK / OPAQUE 按 three.js、Babylon.js 的方式读；半透明物体按远近排序 | `1.0.0-pr-gltf-blend.md` |
| `chain/22-cluster-scan` | `Sample_ClusterFile`（按 URL 打开 .oclm）；用 1000 万面的真实扫描模型验证过 | `1.0.0-pr-cluster-scan.md` |
| `chain/23-release-prep` | glTF specular / sheen / anisotropy 按扩展规范；`require()` 可用（`.cjs`）；子包版本号；升级说明和发布清单；Windows 上测出并修好的两处（测试工具起不来、实例化缓冲过大） | `1.0.0-pr-release-prep.md` |
| `chain/24-flames` | 两个火焰示例做成真的火：`Sample_CandleFlame`（烛火）、`Sample_Flame`（人物着火）；修了它们背后的两个问题：粒子被放进不透明队列看不见（1.0 的回退）、粒子位移没乘帧间隔（粒子包的老问题） | 还没写 |

之后的步骤见 `docs/release/1.0.0-checklist.md`（在 `chain/23-release-prep` 上）：六个 PR 合进 `dev` → 在 `dev` 上把版本改成 1.0.0 → PR `dev → main`，标题 “v1.0.0” → 合并 → 在 `main` 上打标签 `v1.0.0` → `npm publish`（要发的包和版本号在清单里）。开 PR、合并、打标签、发布都等用户说了再做。

## 测试的状态（2026-12-14，`chain/24-flames` 在 `e43c572`）

在一台 Apple M3 的 MacBook Pro 上（Node 26，Electron 38）全部通过：`npm run build`、`build:test` 加体积检查（启动包 252.5 KB gzip，上限 265）、`npm test`（真 GPU，117 个文件）、`npm run test:ci`（SwiftShader，117 个文件）、`npm run test:samples`（193 个示例全部通过，`public` 已拉全）、`npm run docs`。

Windows 11、NVIDIA RTX 3060 笔记本（6 GB，D3D12，Electron 38）：`npm test` 117 个文件全部通过；示例扫描 193 个里 189 个一次通过，另外 4 个单独重跑：3 个通过（偶发的进程启动失败），`Sample_GI` 在 Windows 上要约 8 秒才出第一帧（D3D12 编译着色器），超过扫描给的 7 秒，之后画面正常。

Windows 上最后一轮（最新代码）：`npm test` 117 个文件全部通过；示例扫描每个 15 秒、判定加严（GPU 设备丢失或引擎停止提交命令也算失败），193 个全部通过（其中视频示例是在那台电脑恢复网络后通过的）；193 张截图和 Mac 逐张对比，效果一致，不同的只有随机、动画类示例。Windows 首帧更慢：`Sample_GI`、`Sample_InstancedrawCall2` 要 8–10 秒。`chain/24` 的两个火焰示例在 Mac（约 90 FPS）和 Windows（约 370 FPS）上效果一致。

在 Windows 上测出并修好（都在 `chain/23`）：
- 测试工具在 Windows 上起不来：`spawn('npx')` 在 Windows 上失败，改成 `test/viteProcess.mjs` 用 Electron 自己跑 Vite。
- `InstanceDrawComponent` 每个分组的缓冲按整个组件的物体数 × 17 申请（12-10 加实例级 GPU 剔除时引入），`Sample_InstancedrawCall2` 要约 6.8 GB，6 GB 显存的卡上设备被移除、全黑；改成按组的大小，降到 572 MB。

Windows 上要注意：双显卡笔记本上 Electron 申请 `high-performance` 仍拿到核显，测试时给 `electron.exe` 加 `--force_high_performance_gpu`；npm 脚本要用 Git Bash 跑。示例扫描的“通过”只说明页面的刷新循环在走，GPU 报错和设备丢失它看不出来（`Sample_InstancedrawCall2` 全黑时也判了通过），以后可以改进。

没测过：Windows 上的 Chrome 本身、Safari、Firefox、手机、HDR 显示器。GitHub 上的 CI 还没跑过这些分支（开 PR 时才会跑；`test` 任务限时 60 分钟，在 GitHub 的机器上够不够还不知道）。

## 用户已经定了的（2026-12-14）

- glTF 透明模式、specular、sheen、各向异性都和其他引擎 / 规范对齐（已做，`chain/21`、`chain/23`）。
- KTX2 的 zstd：1.0.0 不带解码器，浏览器不支持时报错，可以用 `KTX2Loader.zstdDecoder` 接入。
- 包入口用按模块拆分的 `dist/es`；`require` 走 `dist/orillusion.umd.cjs`。
- `@orillusion/cluster` 0.1.0 随 1.0.0 一起发；meshoptimizer 简化器的法线权重保持 0.1。
- 交接里原来的“sRGB 开关”查不到出处，去掉了。

## 还没做的

- 开六个 PR、等 CI、按顺序合并、改版本号、`dev → main`、打标签、`npm publish`（都等用户说）。
- CDN 同步：16 个示例要用的 29 个文件在 `Orillusion/assets` 里有、`cdn.orillusion.com` 上没有。CDN 是阿里云 CDN 加 OSS，要用户的阿里云权限上传。不影响发版：会挡合并的 CI 任务不用这些文件，示例扫描任务缺资源不算失败。
- 1.0 之后：扩展贴图的 UV 变换（`KHR_texture_transform`）；两个视图共用一个场景时的 GPU 剔除；页面解包移出主线程。
- GitHub 提示 `main` 上 Dependabot 报了 89 个依赖漏洞，还没看。
