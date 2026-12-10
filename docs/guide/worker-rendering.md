# Rendering in a worker

The engine can run in a worker and draw to a canvas of the page, which keeps the page responsive while the scene is busy.

On the page:

```ts
import { InputSystem } from '@orillusion/core';

const canvas = document.querySelector('canvas')!;
const worker = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
const offscreen = canvas.transferControlToOffscreen();
worker.postMessage({ type: 'init', canvas: offscreen }, [offscreen]);

// input: the worker has no DOM events
InputSystem.forwardEvents(canvas, event => worker.postMessage({ type: 'input', event }));

// size: the worker cannot observe the element
new ResizeObserver(() => worker.postMessage({
    type: 'resize',
    width: canvas.clientWidth * devicePixelRatio,
    height: canvas.clientHeight * devicePixelRatio,
})).observe(canvas);
```

In the worker:

```ts
import { Engine3D } from '@orillusion/core';

let engine: Engine3D;
self.onmessage = async ({ data }) => {
    if (data.type === 'init') {
        engine = await Engine3D.init({ canvasConfig: { canvas: data.canvas } });
        // build the scene, engine.startRenderView(view)
    } else if (data.type === 'input') {
        engine.inputSystem.forward(data.event.type, data.event.event);
    } else if (data.type === 'resize') {
        engine.context3D.resize(data.width, data.height);
    }
};
```

What differs from the page:

* There is no `document` and no `window`. Engine code does not need them; application code and helpers that create DOM elements (GUI panels, `@orillusion/inspector`) do, and stay on the page.
* Pointer coordinates sent by `forwardEvents` are relative to the canvas.
* Pointer lock (`inputSystem.useMouseLock`) is a page feature and is not available.
