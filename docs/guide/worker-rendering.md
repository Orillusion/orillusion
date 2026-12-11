# Rendering in a worker

The engine can run in a worker and draw to a canvas of the page, which keeps the page responsive while the scene is busy.

On the page:

```ts
import { InputSystem } from '@orillusion/core';

const canvas = document.querySelector('canvas')!;
const size = () => ({
    width: Math.floor(canvas.clientWidth * devicePixelRatio),
    height: Math.floor(canvas.clientHeight * devicePixelRatio),
    pixelRatio: devicePixelRatio,
});
// the canvas has its size before it is handed over
Object.assign(canvas, { width: size().width, height: size().height });
const worker = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
const offscreen = canvas.transferControlToOffscreen();
worker.postMessage({ type: 'init', canvas: offscreen, pixelRatio: devicePixelRatio }, [offscreen]);

// input: the worker has no DOM events
InputSystem.forwardEvents(canvas, event => worker.postMessage({ type: 'input', event }));

// size: the worker cannot observe the element
new ResizeObserver(() => worker.postMessage({ type: 'resize', ...size() })).observe(canvas);
```

In the worker:

```ts
import { Engine3D } from '@orillusion/core';

let engine: Engine3D | undefined;
self.onmessage = async ({ data }) => {
    if (data.type === 'init') {
        engine = await Engine3D.init({ canvasConfig: { canvas: data.canvas, devicePixelRatio: data.pixelRatio } });
        // build the scene, engine.startRenderView(view)
    } else if (data.type === 'input') {
        // messages can arrive while the engine is still starting
        engine?.inputSystem.forward(data.event.type, data.event.event);
    } else if (data.type === 'resize') {
        engine?.context3D.resize(data.width, data.height, data.pixelRatio);
    }
};
```

The pixel ratio is what relates pointer positions, which are CSS pixels, to the picture: picking and `camera.screenPointToRay` need it. `context3D.clientWidth` / `clientHeight` are the canvas's size in CSS pixels on either side.

What differs from the page:

* There is no `document` and no `window`. Engine code does not need them; application code and helpers that create DOM elements (GUI panels, `@orillusion/inspector`) do, and stay on the page.
* Pointer coordinates sent by `forwardEvents` are relative to the canvas, in CSS pixels. Keys typed into a text field of the page are not forwarded.
* Pointer lock (`inputSystem.useMouseLock`) is a page feature and is not available.
