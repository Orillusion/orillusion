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

Build once and keep the result: `mesh.serialize()` / `ClusterMesh.parse(bytes)` / `ClusterMesh.load(url)`, or from the command line for a binary glTF:

```
npx orillusion-cluster model.glb model.oclm
```

The builder alone, without the engine (Node, a worker): `import { ClusterBuilder } from '@orillusion/cluster/builder'`.

Rigid meshes with one opaque or alpha-tested material; the material belongs to one renderer. See the guide (`docs/guide/cluster-lod.md` in the repository) for the options and the limits.
