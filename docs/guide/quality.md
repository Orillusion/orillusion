# Quality levels and adaptive resolution

## Quality

```ts
import { Engine3D, Quality } from '@orillusion/core';

const level = await Quality.detect();            // 'low' | 'medium' | 'high'
const engine = await Engine3D.init({
    canvasConfig: Quality.canvasConfig(level),
    setting: Quality.settings(level),
});
```

`detect` classifies the device from the WebGPU adapter and what the browser tells about the device:

| Device | Level |
| --- | --- |
| Software rasterizer | low |
| Phone or tablet | low; medium with 8 GB of memory or more |
| 4 GB of memory or less, or textures limited to under 8192 | low |
| Intel integrated graphics | medium |
| Everything else | high |

The levels set what the engine sets up itself:

| | low | medium | high |
| --- | --- | --- | --- |
| Shadow map | 1024, hard | 2048, PCF | 4096, soft |
| Shadow cascades | 2 | 3 | 4 |
| Point shadow map | 512 | 1024 | 1024 |
| Reflection probe | 128 | 256 | 256 |
| MSAA | off | off | 4× |
| Pixel ratio, at most | 1 | 1.5 | 2 |

Post effects are added by the application; ask `detect` whether to add them. The rule is a starting point: `Quality.classify(hints)` is public, and nothing stops an application from offering the choice to its users.

## AdaptiveResolution

Holds a frame time by changing the resolution the scene is rendered at. The canvas keeps its size on the page.

```ts
let adaptive: AdaptiveResolution;
const engine = await Engine3D.init({ lateRender: () => adaptive?.update(Time.delta) });
adaptive = new AdaptiveResolution(engine, { targetMs: 1000 / 60, min: 0.6 });
```

The resolution drops a step when the average frame took over 15 % longer than the target and rises again when frames hold it. A resolution that proved too expensive is not tried again for a while. `Context3D.setPixelRatio(ratio)` is the underlying call.

The ratio stays between 0.25 and 2. With `engine.frameRate` set below the target, the cap is the target: capped frames are not slow frames. A display that refreshes slower than the target, or a tab the browser throttles, looks like a slow scene; set `targetMs` to what the display can show. It works the same for an engine in a worker.
