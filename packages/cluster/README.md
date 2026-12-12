# @orillusion/cluster

Cluster level of detail for Orillusion: detailed models, drawn many times over, without hand-made levels of detail.

A model is cut into clusters of triangles with coarser clusters of the same surface above them. Every frame the GPU picks, for each instance and each cluster, the coarsest one whose error is below a pixel.

```ts
import { ClusterBuilder, ClusterRenderer } from '@orillusion/cluster';

const mesh = ClusterBuilder.build({ positions, normals, uvs, indices });

const renderer = object.addComponent(ClusterRenderer);
renderer.clusterMesh = mesh;
renderer.material = new LitMaterial();
renderer.setInstances(matrices);      // Float32Array, 16 per instance, relative to the object
```

Build once and keep the result as a file, from the command line for a binary glTF or with `await mesh.serialize()`:

```
npx orillusion-cluster model.glb model.oclm
```

```ts
const mesh = await ClusterMesh.stream('model.oclm');   // resolves with the coarsest levels; the rest follows while it is drawn
```

A file is compressed (about 7 bytes for each triangle of the original, all levels included) and ordered from coarse to fine, so a model is on screen after its first few kilobytes. `ClusterMesh.open('model.oclm')` fetches the finer levels only when a camera comes close enough to need them.

What is hidden behind the opaque scene is left out (`renderer.occlusionCulling`), and drawn in the very frame it comes into view.

Models with several materials (`renderer.materials`, `clusterModelFromObject`), a colour and a switch for each instance (`setInstanceColor`, `setInstanceVisible`), and the instance under a picked point (`instanceAt`) are covered in the guide.

The builder alone, without the engine (Node, a worker): `import { ClusterBuilder } from '@orillusion/cluster/builder'`. To build off the main thread of a page: `buildClusterMeshInWorker(worker, input)` with a worker that runs `@orillusion/cluster/worker`.

The coarser levels are made by the builder's own simplifier, or by [meshoptimizer](https://github.com/zeux/meshoptimizer)'s, which is faster and reports its errors truthfully: `ClusterBuilder.build(input, { simplifier: await meshoptSimplifier() })` with `import { meshoptSimplifier } from '@orillusion/cluster/meshopt'`. The worker module and the command line use it; only what imports that module loads the library.

Rigid meshes with opaque or alpha-tested materials. See the guide (`docs/guide/cluster-lod.md` in the repository) for the options and the limits.
