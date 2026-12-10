# Upgrading from 0.9.5 to 0.10

The full list of changes is in [CHANGELOG.md](../CHANGELOG.md). This page covers what an application has to change, and how to use what is new.

## What can break

### The package entry for bundlers

`import ... from '@orillusion/core'` now resolves to per-module files in `dist/es`, and the package is marked `"sideEffects": false`, so a bundler keeps only what the application uses. A scene with a lit mesh, a light and the sky is about 257 KB gzipped at start-up; the model loaders and the OIT passes are fetched when they are first needed.

Three things are no longer set up behind the application's back:

| If the application | it now has to |
| --- | --- |
| passes shaders written in GLSL | call `ShaderConverter.enable()` once at start-up |
| uses order-independent transparency | set `setting.render.useOIT` in `Engine3D.init`, or `await OptionalPasses.load('useOIT')` before `startRenderView` |
| uses water, fluid, decals or GI | nothing, as long as it uses `WaterRenderer`, `FluidRenderer`, `DecalComponent`, `GlobalIlluminationComponent`: their passes come with the component |

Applications that load the single-file builds (`dist/orillusion.es.js`, `dist/orillusion.umd.js`, a `<script>` tag or an import map) are not affected.

### Removed exports

`DeferredRendererJob`, `VoxelConeTracingGI`, `GPUParticleSystem` and `SkinMaterial` were skeletons without a working implementation. Use `RendererJob` with `graph.add(...)`, `@orillusion/particle`, and `LitMaterial` instead. The empty `@orillusion/post` package is gone; post effects are part of `@orillusion/core`.

`ColorLitMaterial`, `GlassMaterial` and the legacy `SSGIPost` could not render and are removed: use `LitMaterial` (with `transmissionFactor` for glass) and `SSGIPost2`.

### Custom shaders that include `EnvMap_frag`

The environment cube map is bound once, as `envMap` / `envMapSampler`. The second binding, `prefilterMap`, always held the same texture and is gone; sample `envMap` instead.

## What is new

### KTX2 textures

```ts
const texture = await engine.res.loadKTX2Texture('textures/albedo.ktx2');
material.baseMap = texture;
```

Basis Universal payloads (ETC1S and UASTC) are transcoded to ASTC, BC7 or ETC2, whichever the device supports, with RGBA8 as the fallback. Files that store a GPU format directly are uploaded as they are. 2D textures, cube maps, 2D arrays and cube arrays are supported, and glTF files using `KHR_texture_basisu` load without further setup.

The Basis transcoder is fetched from a public CDN by default. To serve it yourself, host the two files of `packages/basis` and set the folder:

```ts
BasisTranscoder.transcoderPath = '/libs/basis/';
```

Files that store a GPU format with Zstandard supercompression need a decoder where the browser has none (`DecompressionStream('zstd')`); plug one in with `KTX2Loader.zstdDecoder`. Basis payloads do not need it.

### Compressed and instanced glTF

`EXT_meshopt_compression` and `EXT_mesh_gpu_instancing` load without setup. The meshopt decoder is fetched from a public CDN by default; to serve it yourself:

```ts
EXT_meshopt_compression.decoderPath = '/libs/meshopt_decoder.js';
```

### GPU-driven culling (experimental)

```ts
const engine = await Engine3D.init();
engine.setting.render.gpuCull = true;            // before startRenderView
engine.setting.render.gpuCullOcclusion = true;   // optional: also cull what is hidden behind the opaque scene
```

Frustum culling runs in a compute pass and the meshes are drawn with indirect draws replayed from cached render bundles. This pays off in scenes with many separate meshes: on an Apple M-series GPU, 20 000 boxes went from about 47 ms to 17–22 ms per frame, and the same scene with cascaded shadows from about 81 ms to 21–25 ms. Shadow maps, point light shadows, reflection probes and scene captures are culled for their own cameras.

It is off by default. It has been measured on one machine and tested on Chromium with Metal and with a software rasterizer only; try it on your target devices before shipping with it. A single mesh can opt out with `renderer.gpuCull = false`.

### Smaller additions

* Reflection probes (`SphereReflection`) work again.
* An object removed from the scene and added back is drawn again.
* Screenshot regression tests (`npm run test:visual`) and a sweep that loads every sample (`npm run test:samples`).

Guides for the individual features are in [docs/guide](guide/README.md).
