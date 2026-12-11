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

`ClusterBuilder.build(input, options)` takes an indexed triangle mesh: positions, optionally normals and one set of texture coordinates, and indices. `clusterMeshFromGeometry(geometry)` takes a `GeometryBase`; `clusterMeshFromObject(root)` takes everything a loaded model draws, as one mesh.

The builder needs neither the engine nor a browser. Building takes time (about 25 s for a million triangles on an M1), so build once and keep the result:

```ts
const bytes = mesh.serialize();                      // ArrayBuffer
const mesh = ClusterMesh.parse(bytes);
const mesh = await ClusterMesh.load('model.oclm');   // fetch + parse
```

From the command line, for a binary glTF:

```
npx orillusion-cluster model.glb model.oclm
```

All triangle primitives of the file become one mesh, with the transforms of their nodes applied; materials are not kept. Compressed files (Draco, meshopt) have to be decompressed first.

What the builder does: it groups the triangles into clusters by adjacency; takes neighbouring clusters sixteen at a time, simplifies them together to half their triangles while leaving the outline of the group untouched, and cuts the result into clusters again; and repeats on the result until nothing gets smaller. Since the outline of a group never changes when the group is simplified, a group drawn fine fits a neighbouring group drawn coarse without a gap. Simplification only ever drops vertices, so every level indexes the vertex buffer of the original mesh, and all levels together hold about twice its triangles.

Options: `maxTriangles` (128) per cluster, `groupSize` (16) clusters simplified together, `maxLevels` (32).

## Drawing

| | |
| --- | --- |
| `clusterMesh` | the mesh |
| `material` | an opaque or alpha-tested material built on the engine's standard vertex stage (`LitMaterial`, `UnLitMaterial`); see the limits below |
| `setInstances(matrices, count?)` | a `Float32Array` (16 floats each, column by column) or `Matrix4[]`, relative to the component's object |
| `setInstanceMatrix(i, matrix)` | move one instance; call `updateBounds()` afterwards if it may have left the old bound |
| `errorThreshold` | how far the drawn surface may be from the original, in pixels. Default 1 |
| `maxDrawnClusters` | clusters one camera can draw in a frame. Default 65 536; 16 bytes each for each of `ClusterRenderer.CULL_CAMERAS` (8) cameras |
| `readStats(camera?)` | clusters and triangles drawn in the last frame, and `wanted`: more than `clusters` when `maxDrawnClusters` is too small |

Moving, turning or scaling the component's object moves all instances.

For every camera that renders in a frame — the view camera, each shadow cascade, the six faces of a point light or a reflection probe, scene captures — a compute pass tests the instances against the frustum and then walks the clusters of each visible instance. It writes the picked clusters to a list and counts them into the arguments of one indirect draw. Shadow cameras cull by their own frustum but pick the level of detail the view camera sees, so a shadow matches the surface that casts it.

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
* One material per renderer, and the material belongs to that renderer: it carries the renderer's buffers, so neither a `MeshRenderer` nor a second `ClusterRenderer` can use the same instance. Use `material.clone()`.
* Opaque and alpha-tested materials. Blended materials are drawn, but unsorted within the renderer.
* No tangents: normal maps on these meshes are not supported yet.
* No picking of single instances and no per-instance colour yet.
* No occlusion culling yet: what the frustum holds is drawn, at the detail its distance asks for.
* The view camera's level of detail is measured with 32-bit floats: with `useRTE` or far from the origin it loses precision.
* Instances scaled differently along their axes are lit with slightly wrong normals.
* GI probes and order-independent transparency passes do not draw the clusters.

## How the engine takes part

Two things in `@orillusion/core` were added for this, neither specific to clusters:

* `USE_VERTEX_PULL`: with this define a pass takes its vertex from `fn ORI_PullVertex(instance, vertex) -> VertexAttributes`, declared by the node that draws (`ORI_VERTEX_PULL_DECL`), instead of from vertex buffers. The colour, depth, shadow and motion vector shaders built on the standard vertex stage honour it. Without the define their text is what it was.
* `CameraCullHooks`: a node registered with it is called before the render pass of every camera of a frame, so it can run compute passes that decide what it draws for that camera.
