# Cluster level of detail

`@orillusion/cluster` draws detailed models many times over without hand-made levels of detail. A model is cut into clusters of up to 128 triangles, and coarser clusters of the same surface are built above them, level by level, each with about half the triangles. Every frame the GPU picks, for each instance and each cluster, the coarsest one whose error is below a pixel. A large instance is fine where the camera is close and coarse at its far end; an instance on the horizon is one cluster.

```ts
import { ClusterBuilder, ClusterRenderer } from '@orillusion/cluster';

const mesh = ClusterBuilder.build({ positions, normals, uvs, indices });

const renderer = object.addComponent(ClusterRenderer);
renderer.clusterMesh = mesh;
renderer.material = new LitMaterial();
renderer.setInstances(matrices);      // Float32Array, 16 per instance, relative to the object
```

Nothing has to be switched on in the engine settings, and an application that does not import the package carries none of it.

## Building a mesh

`ClusterBuilder.build(input, options)` takes an indexed triangle mesh: positions, optionally normals and one set of texture coordinates, indices, and optionally a material number for each triangle. `clusterMeshFromGeometry(geometry)` takes a `GeometryBase`; `clusterMeshFromObject(root)` takes everything a loaded model draws, as one mesh for one material; `clusterModelFromObject(root)` does the same and keeps the materials:

```ts
const { mesh, materials } = clusterModelFromObject(await engine.res.loadGltf(url));
renderer.clusterMesh = mesh;
renderer.materials = materials;       // copies of the model's materials, in the order the mesh numbers them
```

The builder needs neither the engine nor a browser. Building takes time (about 8 s for a million triangles on an M1 with the simplifier of meshoptimizer, 19 s with the builder's own), so build once and keep the result as a file. In a page, build in a worker, so the page does not stand still meanwhile:

```ts
import { buildClusterMeshInWorker } from '@orillusion/cluster';
import ClusterWorker from '@orillusion/cluster/worker?worker';                                       // Vite
const worker = new ClusterWorker();
// const worker = new Worker(new URL('@orillusion/cluster/worker', import.meta.url), { type: 'module' });  // webpack 5

const mesh = await buildClusterMeshInWorker(worker, { positions, normals, uvs, indices });
worker.terminate();                                                                                  // or build the next mesh with it
```

The input is copied to the worker; `{ transfer: true }` hands its arrays over instead, and `onProgress` is called after each round. A worker that does other things too calls `serveClusterBuilds()` itself.

### The simplifier

What makes the coarser levels is a function the builder is given. Two come with the package:

* the builder's own edge collapse, used when nothing is said. It is plain TypeScript and brings nothing along.
* [meshoptimizer](https://github.com/zeux/meshoptimizer)'s, in the module `@orillusion/cluster/meshopt`. The library is a dependency of the package (WebAssembly, some 70 KB), loaded only by what imports that module: the worker module and the command line do, the renderer does not.

```ts
import { ClusterBuilder } from '@orillusion/cluster/builder';
import { meshoptSimplifier } from '@orillusion/cluster/meshopt';

const mesh = ClusterBuilder.build(input, { simplifier: await meshoptSimplifier() });
```

With meshoptimizer a build takes less than half the time, the line between two materials stays exactly where it was, and the error a level reports is close to how far it really is from the original. The builder's own reports less than the truth: the largest distance measured was up to one and a half times what it reported on a smooth model and up to three times on models of hard edges. Its coarse levels therefore come into view earlier than `errorThreshold` says, with fewer triangles on such models and more error than asked for.

`meshoptSimplifier({ normalWeight, maxErrorStep })`:

* `normalWeight` (0.1): what a turn of the normal counts for next to a move of the surface. With 0 only the shape counts. That draws the fewest triangles, and relief smaller than the error allowed goes, with the shading it gave: a rough surface turns smooth at a distance. A weight keeps it longer, at the price of triangles.
* `maxErrorStep` (2): a round takes half the triangles out of a group, unless that costs more than this many times the error of taking out a quarter; then only the quarter goes. A lower number makes more levels and a larger file, and fewer triangles from far away.

An application can pass a function of its own: it gets the triangles of a group, the vertices, which of them must stay (the outline of the group) and a number of triangles to get to, and returns the triangles left and how far they are from what went in (`ClusterSimplifier`).

From the command line, for a binary glTF:

```
npx orillusion-cluster model.glb model.oclm
```

All triangle primitives of the file become one mesh, with the transforms of their nodes applied. The mesh numbers the materials of the file and keeps their names (`mesh.materialNames`, printed by the command); the materials themselves are made by the application and given to the renderer in that order. `--one-material` makes a mesh for a single material; `--own-simplifier` builds with the builder's own simplifier in place of meshoptimizer's. Compressed files (Draco, meshopt) have to be decompressed first.

## Files and loading

```ts
const bytes = await mesh.serialize();                  // ArrayBuffer, compressed
const mesh = await ClusterMesh.parse(bytes);
const mesh = await ClusterMesh.load('model.oclm');     // all of it
const mesh = await ClusterMesh.stream('model.oclm');   // as soon as there is something to draw; the rest follows
const mesh = await ClusterMesh.open('model.oclm');     // as soon as there is something to draw; the rest when it is needed
```

A file is small and is drawn before it has arrived:

* **Size.** Positions are stored in 16 bits along the longest side of the bounding box, normals in 2 × 10 bits, texture coordinates in 14 bits (`serialize({ positionBits, normalBits, uvBits })`, or `--position-bits` and so on), each as its difference from a guess: a triangle that continues from an edge of one before it names that edge and one more vertex, and a new vertex is guessed to lie across the edge from the other triangle's third corner. The result goes through deflate (the browser's own `DecompressionStream` reads it: no decoder to ship). The model of a million triangles in the table below is 41 MB as arrays and 7.2 MB as a file, about 7 bytes for each triangle of the original, with all its levels of detail; a model with many hard edges and seams gains less (the three sample models tried come to between a fifth and a quarter of their arrays). The server need not compress the file again.
* **Order.** The clusters are stored from the coarsest to the finest, and the vertices in the order the clusters first use them, in pages. Any number of leading pages is a mesh of its own: the same surface, closed, with less detail. The first page is a few thousand triangles (21 KB for that model).

`ClusterMesh.stream(url)` resolves when the first page is there. Give the mesh to a renderer at once: it draws what has arrived, and more detail appears as pages come in, without any call. `mesh.progress` goes from 0 to 1, `mesh.complete` says whether all is there, `mesh.whenComplete` settles when it is and rejects if the request breaks off (the mesh keeps what it has and stays drawable). `ClusterMesh.fromStream(readableStream)` does the same for bytes that arrive some other way. A request is given up by the `signal` of the `RequestInit` passed as the second argument.

`ClusterMesh.open(url)` also resolves with the first page, and then fetches nothing until it is needed: a renderer that draws the mesh closer than what is there allows asks for the next pages (it counts the clusters it had to draw for want of finer ones; `readStats().waiting`), and stops asking when what is there is fine enough. A model nobody comes close to stays a download of some tens of kilobytes. The pages are fetched with requests for a range (`Range: bytes=…`), up to 256 KB together (`{ requestBytes }`); a server that ignores the range sends the whole file with the first request, which works but saves nothing. `open` also takes a function `(from, to) => Promise<Uint8Array>` in place of the address, to read from a cache or a file handle. `mesh.loadAll()` fetches the rest, `mesh.loadError` holds the error of a request that failed (the next one tries again). The levels arrive in order, each for the whole mesh: coming close to one corner of a large model fetches that level for all of it.

Reading a page takes some tens of milliseconds for 65 000 triangles, on the thread that calls it. The buffers on the GPU are made for the whole mesh when the first page arrives, and filled page by page.

Rounding moves a position by half a step at most (a 65 000th of the model's size by default); vertices at the same place stay at the same place, so no gaps open.

What the builder does: it groups the triangles into clusters by adjacency; takes neighbouring clusters sixteen at a time, simplifies them together to half their triangles while leaving the outline of the group untouched, and cuts the result into clusters again; and repeats on the result until nothing gets smaller. Since the outline of a group never changes when the group is simplified, a group drawn fine fits a neighbouring group drawn coarse without a gap. Simplification only ever drops vertices, so every level indexes the vertex buffer of the original mesh, and all levels together hold about twice its triangles.

Options: `maxTriangles` (128) per cluster, `groupSize` (16) clusters simplified together, `maxLevels` (32), `simplifier`.

## Drawing

| | |
| --- | --- |
| `clusterMesh` | the mesh |
| `material`, `materials` | opaque or alpha-tested materials built on the engine's standard vertex stage (`LitMaterial`, `UnLitMaterial`), one for each material of the mesh, in its order; see the limits below |
| `setInstances(matrices, count?)` | a `Float32Array` (16 floats each, column by column) or `Matrix4[]`, relative to the component's object |
| `setInstanceMatrix(i, matrix)` | move one instance; call `updateBounds()` afterwards if it may have left the old bound |
| `setInstanceColor(i, r, g, b, a?)` | a colour for one instance, multiplied into the base colour of its materials |
| `setInstanceVisible(i, visible)`, `isInstanceVisible(i)` | hide or show one instance |
| `instanceAt(worldPosition)` | the instance a point of the drawn surface belongs to, or -1 |
| `errorThreshold` | how far the drawn surface may be from the original, in pixels. Default 1 |
| `maxDrawnClusters` | clusters one camera can draw in a frame. Default 65 536; 16 bytes each for each of `ClusterRenderer.CULL_CAMERAS` (8) cameras |
| `occlusionCulling` | leave out what is hidden behind the opaque scene; see below. Default true |
| `readStats(camera?)` | clusters and triangles drawn in the last frame; `wanted`: more than `clusters` when `maxDrawnClusters` is too small; `occludedInstances`, `occludedClusters` and `late` (see below); `waiting`: clusters drawn for want of finer ones that have not arrived |

Moving, turning or scaling the component's object moves all instances. Changing the matrix, the colour or the visibility of an instance uploads that instance alone.

### What is hidden

For the view camera the renderer leaves out the instances, and of the others the clusters, that are hidden behind the opaque scene — walls, terrain, other meshes, and its own clusters. It tests the box around each against the engine's depth pyramid (`HiZPass`), in two looks:

1. Before the frame is drawn, against the pyramid of the frame before. What that hides is noted, not drawn.
2. Once the opaque scene of the frame is drawn and its pyramid built, the noted ones are tested against it; those in view after all are drawn then, on top (`CullHooksLatePass`).

So nothing appears a frame late, however fast the camera turns or a door opens. What the second look draws is missing from the scene color pyramid (what refraction shows) and from the z-prepass side buffer for that one frame. `readStats()` tells how many instances and clusters were left out, and how many clusters the second look drew (`late`; none in a still picture).

It is not done with `setting.render.useLogDepth` (the pyramid holds another depth), nor for shadow cameras, probes and captures, which draw everything in their frustum. The second look opens the color targets once more each frame; `occlusionCulling = false` saves that where nothing ever hides anything.

### Picking an instance

The engine picks objects; the renderer tells which of its instances it was. With pixel picking (`pick: { enable: true, mode: 'pixel' }`) and a `ColliderComponent` on the renderer's object:

```ts
view.pickFire.addEventListener(PointerEvent3D.PICK_CLICK, e => {
    if (e.target !== object) return;
    const instance = renderer.instanceAt(e.data.worldPos);
    if (instance >= 0) renderer.setInstanceColor(instance, 1, 0.3, 0.3);
});
```

`instanceAt` runs on the CPU: it looks for the instances whose bounding box holds the point and, where there are several, takes the one whose surface is nearest. `samples/benchmark/Sample_ClusterModel.ts` shows it together with materials and a file that arrives slowly.

### Materials

A mesh built with material numbers holds each material's triangles in clusters of their own; all materials share the levels of detail, so the surface stays closed where two materials meet, and the line between them is kept in place as the surface gets coarser. The picked clusters are sorted by material on the GPU, and each material is one indirect draw.

Normal maps work: the engine derives the tangent frame in the fragment stage, so the mesh needs no tangents.

For every camera that renders in a frame — the view camera, each shadow cascade, the six faces of a point light or a reflection probe, scene captures — a compute pass tests the instances against the frustum and then walks the clusters of each visible instance. It writes the picked clusters to a list, sorts them by material, and counts them into the arguments of one indirect draw for each material. Shadow cameras cull by their own frustum but pick the level of detail the view camera sees, so a shadow matches the surface that casts it.

A cluster is drawn as one instance of 384 vertices (`maxTriangles × 3`), read from storage buffers in the vertex stage; clusters with fewer triangles pad with triangles without area.

## What it costs

`samples/benchmark/Sample_ClusterLOD.ts`, measured with `npm run bench` (1280 × 720, Apple M1 laptop, 2026-12-12, one run, on a machine busy with other work: the times vary by a fifth from run to run). The sample builds in the worker of the package, with meshoptimizer's simplifier:

| Case | median frame | drawn |
| --- | --- | --- |
| 2 500 instances of a 130 000 triangle model, `ClusterRenderer` | 22 ms | 26 000 clusters, 3.1 million triangles |
| the same through `InstanceDrawComponent`, no level of detail | 180 to 270 ms | every triangle of every instance in view |
| 10 000 instances of a million triangle model, `ClusterRenderer` | 22 ms | 25 000 clusters, 2.6 million triangles |
| the same with a wall after every fourth row and the camera low (`?walls=1`) | 21 ms | 35 000 clusters, 4.0 million triangles; 1 400 instances and 1 800 clusters left out |
| that scene with `occlusionCulling = false` | 21 ms | 40 000 clusters, 4.4 million triangles |

The third scene holds ten thousand million triangles and can not be drawn the other way at all.

The simplifier decides these numbers more than anything else. The same scenes, by what built the model:

| Simplifier | 2 500 × 130 000 | 10 000 × a million | build of the million |
| --- | --- | --- | --- |
| the builder's own | 16 ms, 1.3 million triangles | 47 ms, 10.8 million | 19 s |
| meshoptimizer, `normalWeight` 0.1 (the default) | 22 ms, 3.1 million | 22 ms, 2.6 million | 8 s |
| meshoptimizer, `normalWeight` 0 | 17 ms, 1.4 million | 18 ms, 1.3 million | 8 s |
| meshoptimizer, `normalWeight` 0.2 | 32 ms, 6.2 million | 33 ms, 6.5 million | 8 s |

The model is knobbly down to the size of its triangles, which is the hard case for the weight of the normals: every triangle taken out turns some. With 0 the relief is gone from the instances at a distance and they are shaded smooth; from 0.1 on the picture is close to that of the builder's own simplifier. The builder's own draws fewer triangles of the small model close by, where it reports less error than it makes, and many more of the large one far away, where its coarse levels are held up by the outlines of their groups.

Occlusion culling pays by what it hides, and by what the hidden things cost: with the coarse levels of meshoptimizer the instances behind the walls are a few clusters each, and leaving them out is within the noise. With the builder's own simplifier the same scene took 43 ms with occlusion culling and 56 ms without. A larger `errorThreshold` trades detail for time directly.

## Limits

* The mesh is rigid: no skin, no morph targets.
* Cluster renderers can share a material; a `MeshRenderer` cannot use the material of a cluster renderer (give it a `material.clone()`). On a device without `indirect-first-instance` two renderers can share one only at the same place of their materials and with the same `maxDrawnClusters`.
* Opaque and alpha-tested materials. Blended materials are drawn, but unsorted within the renderer.
* Vertices carry a position, a normal and one set of texture coordinates: no vertex colours, no second set, no tangents (anisotropy and hair shading, which need them, are not supported; normal maps are).
* A file is read from its start, level by level: `ClusterMesh.open` stops where the detail is enough, but cannot fetch one part of a model without the rest of that level, and never lets go of what it fetched. The arrays and the GPU buffers are made for the whole mesh at once.
* On a device without `indirect-first-instance`, `maxDrawnClusters` is divided evenly among the materials, only the first camera of a frame picks its own clusters, and nothing is left out for being hidden.
* Occlusion culling tests boxes against a pyramid of the picture's depth: a cluster behind a thin or distant occluder a few pixels wide is drawn.
* The view camera's level of detail is measured with 32-bit floats: with `useRTE` or far from the origin it loses precision.
* Instances scaled differently along their axes are lit with slightly wrong normals.
* GI probes and order-independent transparency passes do not draw the clusters.

## How the engine takes part

These things in `@orillusion/core` were added for this, none specific to clusters:

* `USE_VERTEX_PULL`: with this define a pass takes its vertex from `fn ORI_PullVertex(instance, vertex) -> VertexAttributes`, declared by the node that draws (`ORI_VERTEX_PULL_DECL`), instead of from vertex buffers. The colour, depth, shadow and motion vector shaders built on the standard vertex stage honour it. Without the define their text is what it was.
* `CameraCullHooks`: a node registered with it is called before the render pass of every camera of a frame, so it can run compute passes that decide what it draws for that camera. A node with `cullLate` and `drawLate` is called again by `CullHooksLatePass`, after the opaque scene and its depth pyramid, to draw what it had left out as hidden and is not.
