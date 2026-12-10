# Profiling and the inspector

## GPUProfiler

Times every render graph pass on the GPU with timestamp queries.

```ts
const profiler = GPUProfiler.of(engine.context3D);
profiler.enabled = true;
// some frames later
console.log(profiler.format());
```

```
pass                gpu ms  cpu ms  passes
ColorPass             2.31    0.42       1
ShadowPass            0.80    0.15       4
PostPass              0.40    0.08       2
total                 3.51    0.65
```

`results` holds one entry per pass (`gpuMs` and `cpuMs` averaged over the last frames, `lastGpuMs`, `passes`), `frameGpuMs` their sum, and `onResults` is called whenever a frame has been read back. Results arrive a few frames late; nothing blocks.

Things to know:

* It needs the `timestamp-query` feature (`profiler.supported`). Without it only the CPU times are filled.
* Browsers round timestamps, Chrome to 0.1 ms, so short passes read 0 or 0.1.
* A pass is charged the GPU render and compute passes it begins. Copies and uploads between them are not measured.
* It costs nothing while `enabled` is false.

## The inspector

`@orillusion/inspector` is a panel for the page:

```ts
import { Inspector } from '@orillusion/inspector';
const inspector = new Inspector(engine, view);
```

It shows the scene tree, the transform, components and material of the selected object, all editable in place, and the list of render passes with their timings once *GPU timings* is ticked. `inspector.destroy()` removes it.
