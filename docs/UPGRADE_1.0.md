# Upgrading from 0.9.5 to 1.0

The full list of changes is in [CHANGELOG.md](../CHANGELOG.md). This page covers what an application has to change, and how to use what is new.

## What can break

### The package entry for bundlers

`import ... from '@orillusion/core'` now resolves to per-module files in `dist/es`, and the package is marked `"sideEffects": false`, so a bundler keeps only what the application uses. A scene with a lit mesh, a light and the sky is about 257 KB gzipped at start-up; the model loaders and the OIT passes are fetched when they are first needed.

Four things are no longer set up behind the application's back:

| If the application | it now has to |
| --- | --- |
| passes shaders written in GLSL | call `ShaderConverter.enable()` once at start-up |
| uses order-independent transparency | set `setting.render.useOIT` in `Engine3D.init`, or `await OptionalPasses.load('useOIT')` before `startRenderView` |
| uses GPU culling | set `setting.render.gpuCull` in `Engine3D.init`, or `await OptionalPasses.load('gpuCull')` before `startRenderView` |
| uses water, fluid, decals or GI | nothing, as long as it uses `WaterRenderer`, `FluidRenderer`, `DecalComponent`, `GlobalIlluminationComponent`: their passes come with the component |

Applications that load the single-file builds (`dist/orillusion.es.js`, `dist/orillusion.umd.js`, a `<script>` tag or an import map) are not affected.

`require('@orillusion/core')` works now: it gets `dist/orillusion.umd.cjs`, the UMD build under a name Node reads as CommonJS (the package is `"type": "module"`, so the `.js` file was taken for an ES module and failed).

### Packages to update with the core

Install these together with `@orillusion/core` 1.0.0:

| Package | Version | Why |
| --- | --- | --- |
| `@orillusion/geometry` | 0.3.1 | 0.3.0's grass shader samples `prefilterMap`, which is gone (see below): it does not compile against 1.0 |
| `@orillusion/atmosphere` | 0.1.1 | its lookup tables were read upside down |
| `@orillusion/particle` | 0.3.0 | textures decoded from sRGB as elsewhere |
| `@orillusion/media-extention` | 0.4.1 | the same for video |
| `@orillusion/graphic` | 0.4.0 | an `exports` map |
| `@orillusion/physics-rapier` | 0.2.0 | Rapier 0.19, `Physics.stepCount` |

New: `@orillusion/inspector` 0.1.0 and `@orillusion/cluster` 0.1.0, both for core 1.0.0 and later.

### Removed exports

`DeferredRendererJob`, `VoxelConeTracingGI`, `GPUParticleSystem` and `SkinMaterial` were skeletons without a working implementation. Use `RendererJob` with `graph.add(...)`, `@orillusion/particle`, and `LitMaterial` instead. The empty `@orillusion/post` package is gone; post effects are part of `@orillusion/core`.

`ColorLitMaterial`, `GlassMaterial` and the legacy `SSGIPost` could not render and are removed: use `LitMaterial` (with `transmissionFactor` for glass) and `SSGIPost2`.

### Custom shaders that include `EnvMap_frag`

The environment cube map is bound once, as `envMap` / `envMapSampler`. The second binding, `prefilterMap`, always held the same texture and is gone; sample `envMap` instead.

### glTF alpha modes and the order of transparent renderers

glTF materials with `alphaMode: BLEND` no longer write depth, as in three.js and Babylon.js: a blended surface no longer hides another blended surface behind it (glass behind glass, hair cards, leaves). They are set up with `LitMaterial.alphaMode = 'BLEND'`, the same as a material made in code.

The other alpha modes follow the file the same way:

* `MASK` is opaque and writes depth; what is below `alphaCutoff` (0.5 when the file gives none) is cut away (`LitMaterial.alphaMode = 'MASK'`). It used to be blended, without the cut.
* `OPAQUE` is opaque even when the base colour's alpha is below 1; such materials used to be blended. To see through one, set `material.alphaMode = 'BLEND'` after loading.
* A blended material with an emissive colour is blended normally; it used to be added onto what is behind it, which made it brighter.

Blended renderers of equal `renderOrder` are now drawn from far to near, measured from the view's camera at the centre of their bound, and sorted again every frame. A renderer that has to keep its place among equal orders (stacked sprites drawn in the order they were added, for example) sets

```ts
renderer.needSortOnCameraZ = false;
```

An explicit `renderOrder` still comes first. A material that should write depth while blended sets `material.depthWriteEnabled = true` after loading.

### glTF material extensions as they are defined

* `KHR_materials_specular`: the weight (`specularFactor` times the alpha of `specularTexture`) scales the reflectance of dielectrics, head-on and at grazing angles, under every light; metals keep theirs. It used to scale only the reflection of the environment, metals included. Such materials get the `USE_KHR_SPECULAR` define; the engine's own specular intensity (the same uniform, on materials made in code) keeps its old meaning.
* `KHR_materials_sheen`, `KHR_materials_anisotropy`: a factor the file leaves out is the extension's default, 0, also when a texture is given (the texture multiplies the factor). The engine used to take 1 in that case. Exporters write the factor together with a texture, so few files see a difference.

### Known limits

* The textures of the sheen, iridescence, specular and anisotropy extensions are sampled with the first UV set as it is: the base colour texture's offset and tiling, and a `KHR_texture_transform` of their own, do not apply to them.
* GPU culling (`gpuCull`) with two views that draw the same scene: the view that synced last owns the culling data. One view per scene works.
* `Raycaster` tests a renderer that moves its vertices in the shader (graphic meshes, grass, water waves) against its geometry as it is on the CPU, as three.js and Babylon.js do. Use pixel picking for those.
* KTX2 textures with Zstandard supercompression load where the browser decompresses `zstd` (`DecompressionStream`); elsewhere set `KTX2Loader.zstdDecoder`. Basis Universal textures do not need it.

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

The instances of an `InstanceDrawComponent` group are culled one by one (40 000 instanced spheres: about 93 ms to 26 ms per frame), skinned meshes by a box that follows their pose, and meshes with morph targets by a box that follows their influences. Details: [Large scenes: GPU culling](guide/gpu-culling.md).

It is off by default. It has been measured on one machine and tested on Chromium with Metal and with a software rasterizer only; try it on your target devices before shipping with it. A single mesh can opt out with `renderer.gpuCull = false`.

### Shader slots

```ts
material.setShaderSlots({
    vertex: `vertexPosition.x += sin(globalUniform.time * 0.002 + vertexPosition.y * 2.0) * 0.1;`,
    surface: `
        let stripe = step(0.5, fract(ORI_VertexVarying.vWorldPos.y * materialUniform.slotParam0.x));
        ORI_ShadingInput.BaseColor = vec4f(mix(ORI_ShadingInput.BaseColor.rgb, materialUniform.slotParam1.rgb, stripe), ORI_ShadingInput.BaseColor.a);`,
});
material.setSlotParam(0, new Vector4(4, 0, 0, 0));       // stripes per unit
material.setSlotParam(1, new Vector4(1, 0.2, 0.1, 0));   // stripe colour
```

WGSL put into `LitMaterial` and `UnLitMaterial` without writing a shader. The vertex slot also runs in the depth prepass, the shadow maps and the motion vectors, so what it moves casts the right shadow. See [Custom shading with shader slots](guide/shader-slots.md).

### Baked lighting

```ts
material.lightMap = await engine.res.loadTexture('bake/room_lightmap.png');   // mapped with the second UV set
material.lightMapIntensity = 1;
```

See [Baked lighting](guide/light-maps.md).

### HDR output

```ts
const engine = await Engine3D.init({ canvasConfig: { hdr: true } });
```

Presents through an `rgba16float` canvas with extended tone mapping, so colours above white reach an HDR display; `engine.context3D.hdrOutput` tells whether it took effect. See [HDR output](guide/hdr-output.md).

### Pictures that change

A few fixes change what existing scenes look like:

* A base colour texture in an sRGB format (`res.loadTexture(url, null, false, 'srgb')`, `new BitmapTexture2D(true, ctx, 'srgb')`, a KTX2 file that says sRGB) was decoded twice and came out too dark. It is decoded once now: such surfaces are brighter. `LitMaterial.baseMap` sets the `USE_SRGB_ALBEDO` define from the texture's format.
* `@orillusion/atmosphere`: the sky is a little brighter and bluer near the ground; two of its lookup tables were read upside down.
* Anisotropic highlights above a roughness of about 0.54 fade out instead of turning sideways.
* `ColorGradingPost` added before `startRenderView` now grades the tone-mapped picture, as it always did when added later.
* glTF files with `COLOR_0`: the vertex colours are shown (they were ignored).
* `BitmapTexture2D.load` and `res.loadTexture` reject when the file cannot be fetched or decoded. Code that did not await or catch them now sees an unhandled rejection where it used to wait for ever.
* glTF files with `EXT_mesh_gpu_instancing` or `KHR_materials_variants`: double-sided, blended and transmissive materials are drawn as such (clones used to lose that).

### glTF material defaults

Nothing changes by default: a material that leaves out `roughnessFactor` gets 0.5, and one without a `pbrMetallicRoughness` block is a non-metal, as before. glTF 2.0 defines both factors as 1, which is what other viewers show (and darker without an environment map). To read files that way, before loading:

```ts
GLTFParser.materialDefaults = { metallicFactor: 1, roughnessFactor: 1 };
```

### Rendering in a worker

The engine runs in a worker on an `OffscreenCanvas` passed as `canvasConfig.canvas`. The page forwards input with `InputSystem.forwardEvents` and its size and pixel ratio with `Context3D.resize(width, height, pixelRatio)`. See [Rendering in a worker](guide/worker-rendering.md).

### Quality levels

```ts
const level = await Quality.detect();            // 'low' | 'medium' | 'high'
let adaptive: AdaptiveResolution;
const engine = await Engine3D.init({
    canvasConfig: Quality.canvasConfig(level),
    setting: Quality.settings(level),
    lateRender: () => adaptive?.update(Time.delta),
});
// holds the frame time by changing the resolution the scene is rendered at
adaptive = new AdaptiveResolution(engine, { targetMs: 1000 / 60, min: 0.6 });
```

See [Quality levels and adaptive resolution](guide/quality.md).

### Cascade count

`setting.shadow.maxCascades` (1 to 4, default 4) now works, and is each engine's own. Directional lights use it as their cascade count; `light.cascadeNum` can lower it per light.

### Profiling and the inspector

```ts
const profiler = GPUProfiler.of(engine.context3D);     // GPU time of every render graph pass
profiler.enabled = true;
// some frames later
console.log(profiler.format());

import { Inspector } from '@orillusion/inspector';
new Inspector(engine, view);                            // scene tree, transform, components, material, pass timings
```

See [Profiling and the inspector](guide/profiling.md).

### Smaller additions

* Reflection probes (`SphereReflection`) work again.
* An object removed from the scene and added back is drawn again.
* Screenshot regression tests (`npm run test:visual`) and a sweep that loads every sample (`npm run test:samples`).

Guides for the individual features are in [docs/guide](guide/README.md).
