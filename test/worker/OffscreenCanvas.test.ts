import { test, expect, end } from '../util'
import { Engine3D, InputSystem } from '@orillusion/core';
import { buildScene, captureGrid, frames, Grid } from './scene';

// The engine renders to an OffscreenCanvas in a worker: no document, no window, input and
// size sent over by the page. The picture has to be the one the page itself renders.

const W = 320, H = 180;

function difference(a: Grid, b: Grid): number {
    let max = 0;
    for (let i = 0; i < a.grid.length; i++) max = Math.max(max, Math.abs(a.grid[i] - b.grid[i]));
    return max;
}

const canvas = document.createElement('canvas');
canvas.width = W; canvas.height = H;
canvas.style.cssText = `position:absolute;left:0;top:0;width:${W}px;height:${H}px`;
document.body.appendChild(canvas);
const worker = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
// A worker whose modules fail to load reports that on the Worker object only.
let loadError = '';
worker.addEventListener('error', e => { loadError = `${e.message} (${(e.filename || '').split('/').slice(-3).join('/')}:${e.lineno})`; });
const next = (type: string) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the worker did not answer '${type}'${loadError ? ': ' + loadError : ''}`)), 30000);
    const listener = (e: MessageEvent) => {
        if (e.data.type !== type && e.data.type !== 'error') return;
        worker.removeEventListener('message', listener);
        clearTimeout(timer);
        if (e.data.type === 'error') reject(new Error(`worker: ${e.data.message}`));
        else resolve(e.data);
    };
    worker.addEventListener('message', listener);
});

let ready: any;
await test('the engine starts and renders in a worker, without a document', async () => {
    const offscreen = canvas.transferControlToOffscreen();
    const answer = next('ready');
    worker.postMessage({ type: 'init', canvas: offscreen }, [offscreen]);
    ready = await answer;
    expect(ready.hasDocument).tobe(false);
    if (ready.errors.length) throw new Error(`GPU error in the worker: ${ready.errors[0]}`);
    expect(ready.grid.width).tobe(W);
    expect(ready.grid.height).tobe(H);
    const range = Math.max(...ready.grid.grid) - Math.min(...ready.grid.grid);
    if (range < 0.2) throw new Error(`flat picture (range ${range.toFixed(3)})`);
})

await test('the worker renders the picture the page renders', async () => {
    const own = document.createElement('canvas');
    own.width = W; own.height = H;
    own.style.cssText = `position:absolute;left:0;top:${H}px;width:${W}px;height:${H}px`;
    document.body.appendChild(own);
    const engine = await Engine3D.init({ canvasConfig: { canvas: own, devicePixelRatio: 1 }, setting: { shadow: { enable: true } } as any });
    try {
        const view = buildScene(engine, W / H);
        await frames(engine, 10);
        const d = difference(await captureGrid(engine, view), ready.grid);
        if (d > 0.02) throw new Error(`the pictures differ: max ${d.toFixed(4)}`);
    } finally {
        engine.dispose();
        own.remove();
    }
})

await test('input events forwarded from the page reach the worker\'s input system', async () => {
    const stop = InputSystem.forwardEvents(canvas, event => worker.postMessage({ type: 'input', event }));
    const rect = canvas.getBoundingClientRect();
    const at = (type: string, x: number, y: number) => canvas.dispatchEvent(new PointerEvent(type, { clientX: rect.left + x, clientY: rect.top + y, pointerId: 1, button: 0, bubbles: true }));
    at('pointermove', 100, 40);
    at('pointerdown', 120, 60);
    at('pointerup', 120, 60);
    stop();
    at('pointerdown', 10, 10);       // no longer forwarded
    const answer = next('state');
    worker.postMessage({ type: 'state' });
    const state = await answer;
    expect(state.mouseX).tobe(120);
    expect(state.mouseY).tobe(60);
    expect(state.downs).tobe(1);
})

await test('a size sent by the page resizes the worker\'s targets', async () => {
    worker.postMessage({ type: 'resize', width: 200, height: 120 });
    const answer = next('state');
    worker.postMessage({ type: 'state' });
    const state = await answer;
    expect(state.width).tobe(200);
    expect(state.height).tobe(120);
    expect(state.grid.width).tobe(200);
    expect(state.grid.height).tobe(120);
    if (state.errors.length) throw new Error(`GPU error in the worker: ${state.errors[0]}`);
    const range = Math.max(...state.grid.grid) - Math.min(...state.grid.grid);
    if (range < 0.2) throw new Error(`flat picture after the resize (range ${range.toFixed(3)})`);
})

await test('with the page\'s pixel ratio the worker knows the canvas in CSS pixels', async () => {
    // A 200 x 120 canvas on a screen with two physical pixels per CSS pixel.
    worker.postMessage({ type: 'resize', width: 400, height: 240, pixelRatio: 2 });
    const answer = next('state');
    worker.postMessage({ type: 'state' });
    const state = await answer;
    expect(state.width).tobe(400);
    expect(state.height).tobe(240);
    expect(state.clientWidth).tobe(200);
    expect(state.clientHeight).tobe(120);
    expect(state.pixelRatio).tobe(2);
    // Screen points are CSS pixels: the middle of the canvas is the middle of the view.
    if (!(Math.abs(state.centre) > 0.999)) throw new Error(`the ray through the middle of the canvas is off the view direction (dot ${state.centre})`);
    if (state.errors.length) throw new Error(`GPU error in the worker: ${state.errors[0]}`);
})

await test('setPixelRatio changes the resolution of an OffscreenCanvas, not its size on the page', async () => {
    worker.postMessage({ type: 'ratio', ratio: 1 });
    const answer = next('state');
    worker.postMessage({ type: 'state' });
    const state = await answer;
    expect(state.width).tobe(200);
    expect(state.height).tobe(120);
    expect(state.clientWidth).tobe(200);
    expect(state.pixelRatio).tobe(1);
    expect(state.grid.width).tobe(200);
    if (!(Math.abs(state.centre) > 0.999)) throw new Error(`the ray through the middle of the canvas is off the view direction (dot ${state.centre})`);
    if (state.errors.length) throw new Error(`GPU error in the worker: ${state.errors[0]}`);
})

worker.terminate();
canvas.remove();
setTimeout(end, 500)
