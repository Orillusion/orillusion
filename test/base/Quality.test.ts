import { test, expect, end } from '../util'
import { AdaptiveResolution, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, LitMaterial, MeshRenderer, Object3D, Quality, QualityLevel, Scene3D, Vector3, View3D } from '@orillusion/core';
import { captureGrid } from '../visual/VisualHarness';

// Quality: settings by device class. AdaptiveResolution: resolution that follows the frame time.

await test('classify: software and phones are low, PC integrated graphics medium, the rest high', async () => {
    expect(Quality.classify({ software: true, vendor: 'google' })).tobe('low');
    expect(Quality.classify({ mobile: true })).tobe('low');
    expect(Quality.classify({ mobile: true, memory: 8, vendor: 'qualcomm' })).tobe('medium');
    expect(Quality.classify({ memory: 4, vendor: 'nvidia' })).tobe('low');
    expect(Quality.classify({ maxTextureSize: 4096 })).tobe('low');
    expect(Quality.classify({ vendor: 'intel', memory: 8, maxTextureSize: 16384 })).tobe('medium');
    expect(Quality.classify({ vendor: 'apple', memory: 8, maxTextureSize: 16384 })).tobe('high');
    expect(Quality.classify({ vendor: 'nvidia' })).tobe('high');
    expect(Quality.classify({})).tobe('high');
    const detected = await Quality.detect();
    expect(['low', 'medium', 'high'].includes(detected)).tobe(true);
})

await test('canvasConfig caps the pixel ratio of the level', async () => {
    expect(Quality.canvasConfig('low', { devicePixelRatio: 3 }).devicePixelRatio).tobe(1);
    expect(Quality.canvasConfig('medium', { devicePixelRatio: 3 }).devicePixelRatio).tobe(1.5);
    expect(Quality.canvasConfig('high', { devicePixelRatio: 3 }).devicePixelRatio).tobe(2);
    expect(Quality.canvasConfig('high', { devicePixelRatio: 1, alpha: true }).devicePixelRatio).tobe(1);
    expect(Quality.canvasConfig('high', { devicePixelRatio: 1, alpha: true }).alpha).tobe(true);
})

async function start(level: QualityLevel) {
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 180;
    canvas.style.cssText = 'position:absolute;left:0;top:0;width:320px;height:180px';
    document.body.appendChild(canvas);
    const engine = await Engine3D.init({ canvasConfig: Quality.canvasConfig(level, { canvas, devicePixelRatio: 1 }), setting: Quality.settings(level) as any });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 200);
    camera.lookAt(new Vector3(0, 4, 9), new Vector3(0, 1, 0));
    const view = new View3D();
    view.scene = scene; view.camera = camera;
    const lightObj = new Object3D();
    lightObj.rotationX = 50; lightObj.rotationY = 160;
    const light = lightObj.addComponent(DirectLight);
    light.intensity = 3; light.castShadow = true;
    scene.addChild(lightObj);
    for (const [size, y, color] of [[[30, 0.2, 30], -0.1, 0.7], [[2, 2, 2], 1, 0.4]] as any[]) {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = new BoxGeometry(size[0], size[1], size[2]);
        const m = new LitMaterial();
        m.baseColor = new Color(color, color, 0.8, 1);
        mr.material = m;
        o.y = y;
        scene.addChild(o);
    }
    engine.startRenderView(view);
    const frames = async (n: number) => { const until = engine.frameCount + n; while (engine.frameCount < until) await new Promise(r => setTimeout(r, 15)); };
    await frames(8);
    return { engine, view, errors, frames, canvas };
}

for (const level of ['low', 'medium', 'high'] as QualityLevel[]) {
    await test(`the ${level} settings start an engine that renders with shadows`, async () => {
        const { engine, view, errors, canvas } = await start(level);
        try {
            if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
            const expected = Quality.settings(level);
            expect(engine.setting.shadow.shadowSize).tobe(expected.shadow.shadowSize);
            expect(engine.setting.shadow.type).tobe(expected.shadow.type);
            expect(engine.setting.render.msaa).tobe(expected.render.msaa);
            const grid = await captureGrid(engine, view);
            const range = Math.max(...grid.grid) - Math.min(...grid.grid);
            if (range < 0.2) throw new Error(`flat picture (range ${range.toFixed(3)})`);
        } finally {
            engine.dispose();
            canvas.remove();
        }
    })
}

await test('setPixelRatio changes the render resolution, not the canvas on the page', async () => {
    const { engine, view, errors, frames, canvas } = await start('medium');
    try {
        expect(engine.context3D.windowWidth).tobe(320);
        const before = await captureGrid(engine, view);
        engine.context3D.setPixelRatio(0.5);
        await frames(8);
        expect(engine.context3D.pixelRatio).tobe(0.5);
        expect(engine.context3D.windowWidth).tobe(160);
        expect(engine.context3D.windowHeight).tobe(90);
        expect(canvas.style.width).tobe('320px');
        const half = await captureGrid(engine, view);
        if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
        // the same picture, coarser
        let max = 0;
        for (let i = 0; i < before.grid.length; i++) max = Math.max(max, Math.abs(before.grid[i] - half.grid[i]));
        if (max > 0.12) throw new Error(`the picture changed: max ${max.toFixed(3)}`);
        engine.context3D.setPixelRatio(9);
        expect(engine.context3D.canvasConfig.devicePixelRatio).tobe(2);
    } finally {
        engine.dispose();
        canvas.remove();
    }
})

await test('AdaptiveResolution lowers the resolution while frames are slow and raises it when they are not', async () => {
    const { engine, frames, canvas } = await start('medium');
    try {
        const adaptive = new AdaptiveResolution(engine, { targetMs: 16.7, min: 0.5, max: 1, step: 0.25, window: 4 });
        const run = async (ms: number, windows: number) => {
            for (let w = 0; w < windows; w++) {
                for (let i = 0; i < 4; i++) adaptive.update(ms);
                await frames(3);        // let a resize take effect
            }
        };
        expect(adaptive.ratio).tobe(1);
        await run(16.7, 4);
        expect(adaptive.ratio).tobe(1);             // on target at the top: nothing to do
        expect(adaptive.changes).tobe(0);
        await run(30, 8);
        expect(adaptive.ratio).tobe(0.5);           // down to the floor, a step at a time
        expect(adaptive.changes).tobe(2);
        expect(engine.context3D.windowWidth).tobe(160);
        await run(16, 8);
        expect(adaptive.ratio).tobe(1);             // and back
        adaptive.enabled = false;
        await run(40, 4);
        expect(adaptive.ratio).tobe(1);
    } finally {
        engine.dispose();
        canvas.remove();
    }
})

await test('AdaptiveResolution does not keep retrying a resolution that proved too expensive', async () => {
    const { engine, frames, canvas } = await start('medium');
    try {
        const adaptive = new AdaptiveResolution(engine, { targetMs: 16.7, min: 0.5, max: 1, step: 0.25, window: 4 });
        // A device that holds the target up to 0.75 and not above.
        for (let w = 0; w < 18; w++) {
            const ms = adaptive.ratio > 0.75 ? 25 : 16;
            for (let i = 0; i < 4; i++) adaptive.update(ms);
            await frames(2);
        }
        expect(adaptive.ratio).tobe(0.75);
        // down once, up once to find out, down again, and then it stays
        // (it is tried again after 20 windows: conditions change)
        expect(adaptive.changes).tobe(3);
    } finally {
        engine.dispose();
        canvas.remove();
    }
})

await test('AdaptiveResolution: a frame rate cap is not a slow scene, and bounds outside 0.25 to 2 are not chased', async () => {
    const { engine, frames, canvas } = await start('medium');
    try {
        const adaptive = new AdaptiveResolution(engine, { targetMs: 16.7, min: 0.1, max: 1, step: 0.5, window: 4 });
        const run = async (ms: number, windows: number) => {
            for (let w = 0; w < windows; w++) {
                for (let i = 0; i < 4; i++) adaptive.update(ms);
                await frames(3);
            }
        };
        // Capped at 30 frames a second, frames take 33 ms however light the scene is.
        engine.frameRate = 30;
        await run(33.4, 6);
        expect(adaptive.ratio).tobe(1);
        expect(adaptive.changes).tobe(0);
        engine.frameRate = 360;
        // Slow for real: down to 0.25, the lowest ratio there is, and no further changes.
        await run(40, 12);
        expect(adaptive.ratio).tobe(0.25);
        expect(adaptive.changes).tobe(2);
    } finally {
        engine.dispose();
        canvas.remove();
    }
})

setTimeout(end, 500)
