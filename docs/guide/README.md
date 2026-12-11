# Guides

Short, task-oriented pages for the parts of the engine that have no obvious starting point in the API reference.

| Guide | What it covers |
| --- | --- |
| [Custom shading with shader slots](shader-slots.md) | Changing how `LitMaterial` and `UnLitMaterial` look and move without writing a shader |
| [Large scenes: GPU culling](gpu-culling.md) | `setting.render.gpuCull`, occlusion culling, what is and is not culled |
| [Profiling and the inspector](profiling.md) | `GPUProfiler`, `@orillusion/inspector` |
| [Rendering in a worker](worker-rendering.md) | `OffscreenCanvas`, forwarding input and size |
| [HDR output](hdr-output.md) | `canvasConfig.hdr`, tone mapping |
| [Quality levels and adaptive resolution](quality.md) | `Quality`, `AdaptiveResolution` |
| [Baked lighting](light-maps.md) | `LitMaterial.lightMap` |
| [Cluster level of detail](cluster-lod.md) | `@orillusion/cluster`: `ClusterBuilder`, `ClusterRenderer` |
| [Compressed assets](compressed-assets.md) | KTX2 textures, meshopt and instanced glTF |
| [Testing](testing.md) | The test suite, screenshot baselines, smoke tests, the sample sweep |
| [Performance baseline](performance-baseline.md) | `npm run bench`, and one machine's numbers |

Upgrading from 0.9.5: see [UPGRADE_0.10.md](../UPGRADE_0.10.md).
