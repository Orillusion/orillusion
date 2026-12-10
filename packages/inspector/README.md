# @orillusion/inspector

A panel that shows what an engine is drawing: the scene tree, the transform, components and material of the selected object, and what every render pass costs on the GPU.

```ts
import { Inspector } from '@orillusion/inspector';

const inspector = new Inspector(engine, view);
// inspector.select(object)   select from code
// inspector.destroy()        remove the panel
```

Click a row of the scene tree to select an object. Position, rotation, scale, the `enabled` flags and the common material values (`baseColor`, `roughness`, `metallic`, ...) can be edited in place. Tick *GPU timings* to time every render graph pass with timestamp queries (`GPUProfiler` of `@orillusion/core`).
