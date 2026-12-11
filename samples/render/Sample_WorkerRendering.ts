import { InputSystem } from '@orillusion/core';

/**
 * Rendering in a worker.
 *
 * The page creates the canvas and hands it to a worker (`transferControlToOffscreen`); the
 * engine, the scene and the render loop live in `_RenderWorker.ts`. The page forwards input
 * (`InputSystem.forwardEvents`) and the canvas size. The counter on the left keeps the page's
 * main thread busy on purpose: the scene keeps its frame rate while the page stutters. Drag to
 * orbit.
 */
class Sample_WorkerRendering {
    async run() {
        const canvas = document.createElement('canvas');
        canvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;touch-action:none';
        document.body.appendChild(canvas);
        const size = () => ({ width: Math.max(1, Math.floor(canvas.clientWidth * devicePixelRatio)), height: Math.max(1, Math.floor(canvas.clientHeight * devicePixelRatio)), pixelRatio: devicePixelRatio });
        Object.assign(canvas, { width: size().width, height: size().height });

        const worker = new Worker(new URL('./_RenderWorker.ts', import.meta.url), { type: 'module' });
        const offscreen = canvas.transferControlToOffscreen();
        worker.postMessage({ type: 'init', canvas: offscreen, pixelRatio: devicePixelRatio }, [offscreen]);
        InputSystem.forwardEvents(canvas, event => worker.postMessage({ type: 'input', event }));
        new ResizeObserver(() => worker.postMessage({ type: 'resize', ...size() })).observe(canvas);

        const panel = document.createElement('div');
        panel.style.cssText = 'position:fixed;left:12px;top:12px;color:#fff;font:13px/1.6 sans-serif;background:rgba(0,0,0,.55);padding:8px 12px';
        const stats = document.createElement('div');
        stats.textContent = 'worker: starting';
        const label = document.createElement('label');
        const busy = document.createElement('input');
        busy.type = 'checkbox';
        label.append(busy, ' block the page 150 ms out of every 200');
        panel.append(stats, label);
        document.body.appendChild(panel);

        // The page's own frame counter starts with the worker's first report, and stutters
        // when the page is blocked, next to the worker's steady one.
        let workerText = '', pageFrames = 0, pageFps = 0, since = performance.now();
        const tick = () => {
            pageFrames++;
            const now = performance.now();
            if (now - since >= 500) { pageFps = Math.round(pageFrames * 1000 / (now - since)); pageFrames = 0; since = now; }
            stats.textContent = `${workerText} · page: ${pageFps} fps`;
            requestAnimationFrame(tick);
        };
        worker.onmessage = ({ data }) => {
            if (data.type !== 'stats') return;
            if (!workerText) requestAnimationFrame(tick);
            workerText = `worker: ${data.fps} fps at ${data.size[0]}×${data.size[1]}`;
        };
        worker.onerror = e => console.error(`render worker: ${e.message}`);
        setInterval(() => {
            if (!busy.checked) return;
            const until = performance.now() + 150;
            while (performance.now() < until) { /* a page with too much to do */ }
        }, 200);
    }
}

new Sample_WorkerRendering().run();
