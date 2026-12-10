import { Engine3D, PointerEvent3D, View3D } from '@orillusion/core';
import { buildScene, captureGrid, frames } from './scene';

// The engine on an OffscreenCanvas in a worker. The page drives it with messages:
//   { type: 'init', canvas }            -> { type: 'ready', grid, format, hasDocument }
//   { type: 'input', event: {type, event} } (as InputSystem.forwardEvents posts them)
//   { type: 'state' }                   -> { type: 'state', mouseX, mouseY, downs, width, height, grid }
//   { type: 'resize', width, height }

let engine: Engine3D, view: View3D;
let downs = 0;
const errors: string[] = [];
const fail = (e: any) => (self as any).postMessage({ type: 'error', message: String(e && (e.stack || e.message) || e) });
self.addEventListener('error', e => fail((e as ErrorEvent).message));
self.addEventListener('unhandledrejection', e => fail((e as PromiseRejectionEvent).reason));

self.onmessage = async (message: MessageEvent) => {
    const data = message.data;
    try {
        if (data.type === 'init') {
            const canvas: OffscreenCanvas = data.canvas;
            engine = await Engine3D.init({ canvasConfig: { canvas, devicePixelRatio: 1 }, setting: { shadow: { enable: true } } as any });
            (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300)));
            view = buildScene(engine, canvas.width / canvas.height);
            engine.inputSystem.addEventListener(PointerEvent3D.POINTER_DOWN, () => downs++, null);
            await frames(engine, 10);
            (self as any).postMessage({ type: 'ready', grid: await captureGrid(engine, view), format: engine.context3D.presentationFormat, hasDocument: typeof document !== 'undefined', errors });
        } else if (data.type === 'input') {
            engine.inputSystem.forward(data.event.type, data.event.event);
        } else if (data.type === 'resize') {
            engine.context3D.resize(data.width, data.height);
        } else if (data.type === 'state') {
            await frames(engine, 4);
            (self as any).postMessage({
                type: 'state', mouseX: engine.inputSystem.mouseX, mouseY: engine.inputSystem.mouseY, downs,
                width: engine.context3D.windowWidth, height: engine.context3D.windowHeight, grid: await captureGrid(engine, view), errors,
            });
        }
    } catch (e) {
        fail(e);
    }
};
