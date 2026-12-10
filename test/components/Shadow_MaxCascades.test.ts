import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, CSM, DirectLight, Engine3D, LitMaterial, MeshRenderer, Object3D, Scene3D, Vector3, View3D } from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// setting.shadow.maxCascades is each engine's own: the cascades its directional lights use,
// 1 to CSM.Cascades. Engines with different values run side by side.

interface Shot { grid: Baseline; noShadow: Baseline; cascades: number; errors: string[]; setting: number; indices: number }

async function scenario(maxCascades: number | undefined, keep: Engine3D[] = []): Promise<Shot> {
    const engine: Engine3D = await createVisualEngine({ shadow: { enable: true, shadowBound: 60, ...(maxCascades === undefined ? {} : { maxCascades }) } });
    keep.push(engine);
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 200);
    camera.lookAt(new Vector3(0, 8, 16), new Vector3(0, 0, -6));
    const view = new View3D();
    view.scene = scene; view.camera = camera;
    const lightObj = new Object3D();
    lightObj.rotationX = 50; lightObj.rotationY = 160;
    const light = lightObj.addComponent(DirectLight);
    light.intensity = 3; light.castShadow = true;
    scene.addChild(lightObj);
    const add = (size: [number, number, number], x: number, y: number, z: number, cast: boolean) => {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = new BoxGeometry(size[0], size[1], size[2]);
        const m = new LitMaterial(engine.context3D);
        m.baseColor = new Color(0.8, 0.8, 0.8, 1); m.roughness = 0.9;
        mr.material = m; mr.castShadow = cast;
        o.x = x; o.y = y; o.z = z;
        scene.addChild(o);
        return mr;
    };
    add([200, 0.2, 200], 0, -0.1, 0, false);
    // Posts near and far, so every cascade has a shadow to draw.
    const posts = [0, -15, -35, -70].flatMap(z => [-6, 0, 6].map(x => add([1, 6, 1], x, 3, z + 4, true)));
    engine.startRenderView(view);
    await settle(engine, 12);
    const grid = await captureGrid(engine, view, 32, 18);
    for (const post of posts) post.castShadow = false;
    await settle(engine, 8);
    const noShadow = await captureGrid(engine, view, 32, 18);
    const shot: Shot = { grid, noShadow, cascades: light.cascadeNum, errors, setting: engine.setting.shadow.maxCascades, indices: light.lightData.shadowBias.length };
    // more than the engine allows is cut down
    light.cascadeNum = 9;
    expect(light.cascadeNum).tobe(engine.setting.shadow.maxCascades);
    light.cascadeNum = 0;
    expect(light.cascadeNum).tobe(1);
    return shot;
}

const engines: Engine3D[] = [];
const shots: { [n: number]: Shot } = {};

for (const n of [4, 2, 1, 3]) {
    await test(`an engine with maxCascades ${n} renders cascaded shadows with ${n} cascade(s)`, async () => {
        // The engines stay alive together: the value of one must not leak into another.
        const shot = shots[n] = await scenario(n, engines);
        if (shot.errors.length) throw new Error(`${shot.errors.length} GPU errors, first: ${shot.errors[0]}`);
        expect(shot.setting).tobe(n);
        expect(shot.cascades).tobe(n);
        expect(shot.indices).tobe(CSM.Cascades);
        const d = compareGrids(shot.grid, shot.noShadow);
        if (d.max < 0.08) throw new Error(`no shadow in the picture (max difference ${d.max.toFixed(4)})`);
    })
}

await test('near the camera the shadows are the same with any number of cascades', async () => {
    // The lower rows of the picture are the ground closest to the camera: first cascade territory.
    const near = (b: Baseline) => b.grid.slice(13 * 32 * 3);
    const reference = near(shots[4].grid);
    for (const n of [3, 2]) {
        const other = near(shots[n].grid);
        let max = 0;
        for (let i = 0; i < reference.length; i++) max = Math.max(max, Math.abs(reference[i] - other[i]));
        if (max > 0.12) throw new Error(`${n} cascades differ from 4 near the camera: max ${max.toFixed(4)}`);
    }
})

await test('a value outside 1..4 is corrected with a warning', async () => {
    for (const engine of engines) engine.dispose();
    engines.length = 0;
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...a: any[]) => { warnings.push(a.join(' ')); };
    try {
        const shot = await scenario(7, engines);
        expect(shot.setting).tobe(CSM.Cascades);
        expect(shot.cascades).tobe(CSM.Cascades);
        if (shot.errors.length) throw new Error(`${shot.errors.length} GPU errors, first: ${shot.errors[0]}`);
        if (!warnings.some(w => w.includes('maxCascades'))) throw new Error(`no warning: ${warnings.join(' | ')}`);
    } finally {
        console.warn = warn;
        for (const engine of engines) engine.dispose();
    }
})

setTimeout(end, 500)
