import { test, expect, end } from '../util'
import {
    BlendMode, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, HairMaterial, LambertMaterial, LitMaterial, MeshRenderer, Object3D, Scene3D, SphereGeometry, SphereReflection,
    UnLitMaterial, Vector3, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// A reflection probe captures the scene around it into the reflection atlas, and lit materials
// in its radius sample that capture. A mirror sphere between coloured walls shows it.

interface Shot { grid: Baseline; moved: Baseline; errors: string[]; indirect: number }

async function scenario(render: any, probe: boolean): Promise<Shot> {
    const engine: Engine3D = await createVisualEngine({ render });
    const errors: string[] = [];
    const onError = (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' '));
    (engine.context3D.device as any).addEventListener('uncapturederror', onError);
    const gpu: any = engine.context3D.gpuContext;
    const original = gpu.drawIndexedIndirect;
    let indirect = 0;
    gpu.drawIndexedIndirect = function (...args: any[]) { indirect++; return original.apply(this, args); };
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 500);
        camera.lookAt(new Vector3(0, 2, 7), new Vector3(0, 1.5, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;

        const lightObj = new Object3D();
        lightObj.rotationX = 50; lightObj.rotationY = 30;
        const light = lightObj.addComponent(DirectLight);
        light.intensity = 3;
        scene.addChild(lightObj);

        const add = (geometry: any, color: [number, number, number], x: number, y: number, z: number, mirror = false, unlit = false) => {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry;
            if (unlit) {
                const m = new UnLitMaterial();
                m.baseColor = new Color(color[0], color[1], color[2], 1);
                mr.material = m;
            } else {
                const m = new LitMaterial();
                m.baseColor = new Color(color[0], color[1], color[2], 1);
                m.roughness = mirror ? 0.05 : 0.8; m.metallic = mirror ? 1 : 0;
                mr.material = m;
            }
            o.x = x; o.y = y; o.z = z;
            scene.addChild(o);
            return mr;
        };
        add(new BoxGeometry(40, 0.2, 40), [0.7, 0.7, 0.7], 0, -0.1, 0);
        const wall = new BoxGeometry(0.5, 8, 16);
        const red = add(wall, [1, 0.05, 0.05], -5, 4, 0, false, true);
        add(wall, [0.05, 0.2, 1], 5, 4, 0, false, true);
        // Far outside everything.
        add(new BoxGeometry(1, 1, 1), [1, 1, 1], 0, 0, 4000);
        add(new SphereGeometry(1.5, 32, 32), [1, 1, 1], 0, 1.5, 0, true);

        let reflection: SphereReflection | null = null;
        if (probe) {
            const probeObj = new Object3D();
            probeObj.y = 1.5;
            reflection = probeObj.addComponent(SphereReflection);
            reflection.autoUpdate = true;
            scene.addChild(probeObj);
        }

        engine.startRenderView(view);
        await settle(engine, 30);
        indirect = 0;
        const grid = await captureGrid(engine, view, 32, 18);
        // The red wall leaves: the probe has to capture again.
        red.object3D.x = -4000;
        if (reflection) reflection.needUpdate = true;
        await settle(engine, 20);
        const moved = await captureGrid(engine, view, 32, 18);
        return { grid, moved, errors, indirect };
    } finally {
        gpu.drawIndexedIndirect = original;
        (engine.context3D.device as any).removeEventListener('uncapturederror', onError);
        engine.dispose();
    }
}

// Mean colour of the cells covering the mirror sphere (centre of the picture).
function sphere(b: Baseline): [number, number, number] {
    const sum = [0, 0, 0]; let n = 0;
    for (let y = 6; y < 11; y++) for (let x = 14; x < 18; x++) {
        for (let c = 0; c < 3; c++) sum[c] += b.grid[(y * b.cols + x) * 3 + c];
        n++;
    }
    return [sum[0] / n, sum[1] / n, sum[2] / n];
}

let none: Shot, plain: Shot, culled: Shot;
await test('a scene with a reflection probe renders without GPU errors', async () => {
    none = await scenario({}, false);
    plain = await scenario({}, true);
    if (plain.errors.length) throw new Error(plain.errors[0]);
})

await test('a mirror sphere shows what the probe captured', async () => {
    const d = compareGrids(none.grid, plain.grid);
    if (d.max < 0.05) throw new Error(`the probe changed nothing (max ${d.max.toFixed(4)}), sphere ${sphere(none.grid).map(v => v.toFixed(2))} vs ${sphere(plain.grid).map(v => v.toFixed(2))}`);
})

await test('the probe captures again when the scene changes', async () => {
    const before = sphere(plain.grid), after = sphere(plain.moved);
    if (!(before[0] - after[0] > 0.03)) throw new Error(`red of the sphere ${before[0].toFixed(3)} -> ${after[0].toFixed(3)}`);
})

await test('with GPU culling the probe draws from commands culled for its faces, same picture', async () => {
    culled = await scenario({ gpuCull: true }, true);
    if (culled.errors.length) throw new Error(culled.errors[0]);
    const a = compareGrids(plain.grid, culled.grid), b = compareGrids(plain.moved, culled.moved);
    if (a.max > 0.02) throw new Error(`differs from CPU draws: max ${a.max.toFixed(4)}`);
    if (b.max > 0.02) throw new Error(`differs after the scene changed: max ${b.max.toFixed(4)}`);
    expect(plain.indirect).tobe(0);
    if (culled.indirect < 6) throw new Error(`only ${culled.indirect} indirect draws were recorded`);
})

// Every material that casts into a probe needs a shader variant that writes only the probe's
// G-buffer; one that does not compile takes the whole pass with it.
async function materialScene(make: () => any, probe: boolean): Promise<string[]> {
    const engine: Engine3D = await createVisualEngine({});
    const errors: string[] = [];
    const onError = (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' '));
    (engine.context3D.device as any).addEventListener('uncapturederror', onError);
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 500);
        camera.lookAt(new Vector3(0, 2, 6), new Vector3(0, 1, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;
        const lightObj = new Object3D();
        lightObj.rotationX = 50;
        lightObj.addComponent(DirectLight).intensity = 3;
        scene.addChild(lightObj);

        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = new SphereGeometry(0.8, 16, 16); mr.material = make();
        o.y = 1;
        scene.addChild(o);
        if (probe) {
            const probeObj = new Object3D();
            probeObj.y = 4;
            probeObj.addComponent(SphereReflection).autoUpdate = true;
            scene.addChild(probeObj);
        }
        engine.startRenderView(view);
        await settle(engine, 12);
        return errors;
    } finally {
        (engine.context3D.device as any).removeEventListener('uncapturederror', onError);
        engine.dispose();
    }
}

const MATERIALS: { [name: string]: () => any } = {
    transmission: () => { const m = new LitMaterial(); m.transmissionFactor = 0.9; m.roughness = 0.1; return m; },
    blended: () => { const m = new LitMaterial(); m.blendMode = BlendMode.ALPHA; m.baseColor = new Color(0.2, 0.9, 0.3, 0.5); return m; },
    'alpha cut': () => { const m = new LitMaterial(); m.alphaCutoff = 0.5; return m; },
    hair: () => new HairMaterial(),
    lambert: () => new LambertMaterial(),
};
for (const name in MATERIALS) {
    await test(`a ${name} material renders next to a probe`, async () => {
        const alone = await materialScene(MATERIALS[name], false);
        const errors = await materialScene(MATERIALS[name], true);
        if (alone.length) throw new Error(`${alone.length} GPU errors without a probe, first: ${alone[0]}`);
        if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
    })
}

setTimeout(end, 500)
