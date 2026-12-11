# Large scenes: GPU culling

With `setting.render.gpuCull` the engine decides on the GPU which meshes are drawn. A compute pass tests every mesh against the camera's frustum and writes one indirect draw command per mesh; the render passes replay these commands from cached render bundles. A mesh that is culled costs no vertex work, and a scene that does not change costs almost no CPU time per mesh.

```ts
const engine = await Engine3D.init({
    setting: { render: { gpuCull: true, gpuCullOcclusion: true } },
});
```

Set it before `startRenderView`: the passes are chosen when the view starts.

The cull system is fetched when the setting is on: set it in `Engine3D.init` as above, or `await OptionalPasses.load('gpuCull')` before `startRenderView` when it is switched on later.

## What to expect

Measured on an Apple M-series GPU, camera in the middle of a field of objects, about a tenth of them in view (16.6 ms is the display's limit):

| Scene | off | on |
| --- | --- | --- |
| 20 000 boxes | about 47 ms | 17–22 ms |
| 20 000 spheres of 4 600 triangles | about 107 ms | 17–24 ms |
| 60 000 boxes | about 133 ms | 45–50 ms |
| 20 000 boxes with cascaded shadows | about 81 ms | 21–25 ms |

It pays off with thousands of separate meshes. A scene of a few hundred meshes gains nothing.

## Options

| Setting | Default | Effect |
| --- | --- | --- |
| `gpuCull` | `false` | Frustum culling on the GPU, indirect draws |
| `gpuCullOcclusion` | `false` | Also culls meshes hidden behind the opaque scene, using the depth pyramid. Meshes that come into view are drawn in the same frame. Ignored with `useLogDepth` |
| `gpuCullBundles` | `true` | Replays the draws from cached render bundles instead of recording them every frame |

A single mesh opts out with `renderer.gpuCull = false`.

## What is culled

* `MeshRenderer` meshes, in the depth prepass, the colour pass, the transparent passes and the shadow passes. Shadow maps, point light shadow faces, reflection probe faces and scene captures are culled for their own cameras.
* The instances of an `InstanceDrawComponent` group (including glTF `EXT_mesh_gpu_instancing`), one by one, for every camera that draws them: the view camera, the shadow cameras of directional, spot and point lights, reflection probe faces and scene captures. 40 000 instanced spheres with about a tenth in view went from about 93 ms to 26 ms per frame, and with cascaded shadows from about 101 ms to 33 ms. A group keeps room for 16 cameras per frame (`InstanceDrawComponent.CULL_CAMERAS`, four bytes per instance each; set it before the groups are created); cameras beyond that draw every instance.
* Skinned meshes (`SkinnedMeshRenderer2`), by a box that follows the pose: each joint carries the box of the vertices it moves. It is close to the mesh but not exact, since a vertex between two joints is counted at both.
* Meshes with morph targets, by their box moved and grown by what the current influences add on each axis. A mesh that is skinned as well gets a margin on every side.
* Not culled on the GPU: sprites, water and other renderers of their own. They are drawn as before.

## Status

Off by default. It has been measured on one machine and tested on Chromium with Metal and with a software rasterizer. Try it on your target devices.
