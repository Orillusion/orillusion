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

The builder needs neither the engine nor a browser. Building takes time (about 25 s for a million triangles on an M1), so build once and keep the result as a file. From the command line, for a binary glTF:

```
npx orillusion-cluster model.glb model.oclm
```

All triangle primitives of the file become one mesh, with the transforms of their nodes applied. The mesh numbers the materials of the file and keeps their names (`mesh.materialNames`, printed by the command); the materials themselves are made by the application and given to the renderer in that order. `--one-material` makes a mesh for a single material. Compressed files (Draco, meshopt) have to be decompressed first.

## Files and loading

```ts
const bytes = await mesh.serialize();                  // ArrayBuffer, compressed
const mesh = await ClusterMesh.parse(bytes);
const mesh = await ClusterMesh.load('model.oclm');     // all of it
const mesh = await ClusterMesh.stream('model.oclm');   // as soon as there is something to draw
```

A file is small and is drawn before it has arrived:

* **Size.** Positions are stored in 16 bits along the longest side of the bounding box, normals in 2 × 10 bits, texture coordinates in 14 bits (`serialize({ positionBits, normalBits, uvBits })`, or `--position-bits` and so on), each as its difference from the one before, and the result goes through deflate (the browser's own `DecompressionStream` reads it: no decoder to ship). The model of a million triangles in the table below is 43 MB as arrays and 9.2 MB as a file, about 9 bytes for each triangle of the original, with all its levels of detail. The server need not compress the file again.
* **Order.** The clusters are stored from the coarsest to the finest, and the vertices in the order the clusters first use them, in pages. Any number of leading pages is a mesh of its own: the same surface, closed, with less detail. The first page is a few thousand triangles (25 KB for that model).

`ClusterMesh.stream(url)` resolves when the first page is there. Give the mesh to a renderer at once: it draws what has arrived, and more detail appears as pages come in, without any call. `mesh.progress` goes from 0 to 1, `mesh.complete` says whether all is there, `mesh.whenComplete` settles when it is and rejects if the request breaks off (the mesh keeps what it has and stays drawable). `ClusterMesh.fromStream(readableStream)` does the same for bytes that arrive some other way. A request is given up by the `signal` of the `RequestInit` passed as the second argument.

Reading a page takes some tens of milliseconds for 65 000 triangles, on the thread that calls it. The buffers on the GPU are made for the whole mesh when the first page arrives, and filled page by page.

Rounding moves a position by half a step at most (a 65 000th of the model's size by default); vertices at the same place stay at the same place, so no gaps open.

What the builder does: it groups the triangles into clusters by adjacency; takes neighbouring clusters sixteen at a time, simplifies them together to half their triangles while leaving the outline of the group untouched, and cuts the result into clusters again; and repeats on the result until nothing gets smaller. Since the outline of a group never changes when the group is simplified, a group drawn fine fits a neighbouring group drawn coarse without a gap. Simplification only ever drops vertices, so every level indexes the vertex buffer of the original mesh, and all levels together hold about twice its triangles.

Options: `maxTriangles` (128) per cluster, `groupSize` (16) clusters simplified together, `maxLevels` (32).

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
| `readStats(camera?)` | clusters and triangles drawn in the last frame, and `wanted`: more than `clusters` when `maxDrawnClusters` is too small |

Moving, turning or scaling the component's object moves all instances. Changing the matrix, the colour or the visibility of an instance uploads that instance alone.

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

`samples/benchmark/Sample_ClusterLOD.ts`, measured with `npm run bench` (1280 × 720, Apple M1 laptop, 2026-12-11, one run):

| Case | median frame | drawn |
| --- | --- | --- |
| 2 500 instances of a 130 000 triangle model, `ClusterRenderer` | 20.9 ms | 10 700 clusters, 1.3 million triangles |
| the same through `InstanceDrawComponent`, no level of detail | 270 ms | every triangle of every instance in view |
| 10 000 instances of a million triangle model, `ClusterRenderer` | 59 ms | 91 000 clusters, 10.8 million triangles |

The third scene holds ten thousand million triangles and can not be drawn the other way at all. Its frame is the price of 10.8 million triangles: the model is knobbly down to the size of its triangles, and the builder's simplifier is a plain one, so its coarse levels carry larger errors than a better simplifier would give them and are left later. A larger `errorThreshold` trades detail for time directly.

## Limits

* The mesh is rigid: no skin, no morph targets.
* A material belongs to one renderer: it carries the renderer's buffers, so neither a `MeshRenderer` nor a second `ClusterRenderer` can use the same instance. Use `material.clone()`.
* Opaque and alpha-tested materials. Blended materials are drawn, but unsorted within the renderer.
* Vertices carry a position, a normal and one set of texture coordinates: no vertex colours, no second set, no tangents (anisotropy and hair shading, which need them, are not supported; normal maps are).
* A file is read from its start: the finest levels of a model are downloaded even if no camera ever comes close enough to need them, and the whole mesh stays in memory, on the CPU and on the GPU.
* On a device without `indirect-first-instance`, `maxDrawnClusters` is divided evenly among the materials, and only the first camera of a frame picks its own clusters.
* No occlusion culling yet: what the frustum holds is drawn, at the detail its distance asks for.
* The view camera's level of detail is measured with 32-bit floats: with `useRTE` or far from the origin it loses precision.
* Instances scaled differently along their axes are lit with slightly wrong normals.
* GI probes and order-independent transparency passes do not draw the clusters.

## How the engine takes part

Two things in `@orillusion/core` were added for this, neither specific to clusters:

* `USE_VERTEX_PULL`: with this define a pass takes its vertex from `fn ORI_PullVertex(instance, vertex) -> VertexAttributes`, declared by the node that draws (`ORI_VERTEX_PULL_DECL`), instead of from vertex buffers. The colour, depth, shadow and motion vector shaders built on the standard vertex stage honour it. Without the define their text is what it was.
* `CameraCullHooks`: a node registered with it is called before the render pass of every camera of a frame, so it can run compute passes that decide what it draws for that camera.
