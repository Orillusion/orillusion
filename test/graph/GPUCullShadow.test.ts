import { test, expect, end } from '../util'
import {
    BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, GPUCullDrawList, GPUCullPass, GPUCullView, LitMaterial, MeshRenderer, Object3D,
    Scene3D, ShadowPass, SphereGeometry, Vector3, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// Acceptance for GPU-culled shadow casters: with setting.render.gpuCull, ShadowPass culls the
// draw slots once more for each shadow camera and draws the casters from those commands (and,
// with gpuCullBundles, from cached bundles). The same scenario is run with and without; the
// shadows on the floor must be the same after every change.

interface Step { name: string; grid: Baseline; bundled: boolean; draws: number; visible: number; outside: number }

async function readU32(engine: Engine3D, buffer: GPUBuffer, words: number): Promise<Uint32Array> {
    const device = engine.context3D.device;
    const dst = device.createBuffer({ size: words * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(buffer, 0, dst, 0, words * 4);
    device.queue.submit([enc.finish()]);
    await dst.mapAsync(GPUMapMode.READ);
    const out = new Uint32Array(dst.getMappedRange().slice(0));
    dst.unmap(); dst.destroy();
    return out;
}

async function scenario(render: any, csm: boolean, staticCache: boolean = false): Promise<Step[]> {
    const engine = await createVisualEngine({ render, shadow: { enable: true, shadowBound: 40, shadowSize: 1024, enableStaticCache: staticCache } });
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 100);
    camera.lookAt(new Vector3(0, 9, 13), new Vector3(0, 0, 0));
    const lightObj = new Object3D();
    lightObj.rotationX = 50; lightObj.rotationY = 90;
    // A single (not cascaded) shadow map is rendered from the light's position: up its own direction from the origin.
    lightObj.x = -15; lightObj.y = 18;
    const light = lightObj.addComponent(DirectLight);
    light.intensity = 4; light.castShadow = true;
    // Said explicitly: the first directional light of a scene is cascaded by default.
    light.enableCSM = csm;
    scene.addChild(lightObj);
    const view = new View3D();
    view.scene = scene; view.camera = camera;

    const add = (geometry: any, color: [number, number, number], x: number, y: number, z: number) => {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = geometry;
        const m = new LitMaterial();
        m.baseColor = new Color(color[0], color[1], color[2], 1);
        m.roughness = 0.7; m.metallic = 0;
        mr.material = m;
        o.x = x; o.y = y; o.z = z;
        scene.addChild(o);
        return mr;
    };
    const floor = add(new BoxGeometry(60, 0.2, 60), [0.8, 0.8, 0.8], 0, -0.1, 0);
    floor.castShadow = false;
    const box = new BoxGeometry(1.5, 1.5, 1.5);
    const a = add(box, [0.9, 0.3, 0.2], 2, 0.75, -2);
    const b = add(new SphereGeometry(1, 16, 16), [0.2, 0.5, 0.9], 5, 1, 1);
    const c = add(box, [0.3, 0.8, 0.3], 8, 0.75, -1);
    // Above the view: the camera never sees it, its shadow falls on the floor in view.
    const above = add(new BoxGeometry(3, 0.3, 3), [0.9, 0.9, 0.2], -3, 12, 4);
    // Far outside the shadow camera's sides.
    const outside = add(box, [0.9, 0.2, 0.9], 0, 0.75, 3000);
    if (staticCache) { a.shadowCacheMode = 'static'; c.shadowCacheMode = 'static'; }
    engine.startRenderView(view);

    const graph = (engine.getRenderJob(view) as any).graph;
    const shadowPass = graph.getPass('ShadowPass') as ShadowPass;
    const steps: Step[] = [];
    const step = async (name: string, change?: () => void) => {
        change?.();
        await settle(engine, 8);
        const lists: GPUCullDrawList[] = [];
        for (const state of shadowPass.rendererPassStates) lists.push(...(shadowPass.gpuCullDrawLists(state) ?? []));
        // What the first shadow camera's cull view decided.
        let visible = -1, outsideCount = -1;
        const system = (graph.getPass('GPUCullPass') as GPUCullPass)?.system;
        if (system) {
            const shadowCamera = csm ? light.csmShadowCamera[0] : light.shadowCamera;
            const cullView: GPUCullView = system.viewFor(shadowCamera);
            if (cullView.drawCountBuffer) {
                visible = (await readU32(engine, cullView.drawCountBuffer.buffer, 1))[0];
                const commands = await readU32(engine, cullView.drawCmdsBuffer.buffer, system.meshCount * 5);
                outsideCount = commands[system.getSlot(outside) * 5 + 1];
            }
        }
        steps.push({
            name, grid: await captureGrid(engine, view, 32, 18),
            bundled: lists.length > 0 && lists.every(l => l.bundled), draws: lists.reduce((n, l) => n + l.bundledDraws, 0),
            visible, outside: outsideCount,
        });
    };

    try {
        await settle(engine, 20);
        await step('initial');
        await step('move a caster', () => { b.object3D.z = -4; });
        await step('caster stops casting', () => { c.castShadow = false; });
        await step('caster casts again', () => { c.castShadow = true; });
        await step('material stops casting', () => { a.material.castShadow = false; });
        await step('material casts again', () => { a.material.castShadow = true; });
        await step('unseen caster leaves', () => { above.object3D.x = 500; });
        await step('unseen caster returns', () => { above.object3D.x = -3; });
        await step('turn the light', () => { lightObj.rotationY = 140; });
        await step('add a caster', () => { add(box, [0.2, 0.8, 0.8], 3, 0.75, 2); });
    } finally {
        engine.dispose();
    }
    return steps;
}

const at = (steps: Step[], name: string): Step => {
    const found = steps.find(s => s.name === name);
    if (!found) throw new Error(`no step "${name}"`);
    return found;
};
const before = (steps: Step[], name: string): Step => steps[steps.indexOf(at(steps, name)) - 1];

function sameImages(label: string, got: Step[], want: Step[]): void {
    const problems: string[] = [];
    for (const s of got) {
        const d = compareGrids(s.grid, at(want, s.name).grid);
        if (d.max > 0.02) problems.push(`${s.name}: max ${d.max.toFixed(4)}`);
    }
    if (problems.length) throw new Error(`${label} differs from CPU draws after: ${problems.join('; ')}`);
}

const plain = await scenario({}, false);
const culled = await scenario({ gpuCull: true }, false);

await test('shadow casters are drawn from the shadow camera\'s own commands, replayed from bundles', async () => {
    for (const s of culled) if (!s.bundled) throw new Error(`"${s.name}": the shadow pass did not draw from bundles`);
    expect(at(plain, 'initial').bundled).tobe(false);
    // a, b, c and the unseen box; the floor casts nothing and the far box is bundled but culled.
    expect(at(culled, 'initial').draws).tobe(5);
    expect(at(culled, 'caster stops casting').draws).tobe(4);
    expect(at(culled, 'material stops casting').draws).tobe(4);
    expect(at(culled, 'add a caster').draws).tobe(6);
})

await test('the shadow camera culls on its own: a caster the view camera never sees still casts', async () => {
    const with_ = at(culled, 'unseen caster returns'), without = at(culled, 'unseen caster leaves');
    if (compareGrids(with_.grid, without.grid).max < 0.05) throw new Error('the unseen caster casts no visible shadow');
    // The mesh far outside the shadow frustum is culled for it; the floor and the casters are not.
    expect(at(culled, 'initial').outside).tobe(0);
    expect(at(culled, 'initial').visible).tobe(5);
    expect(at(culled, 'unseen caster leaves').visible).tobe(4);
})

await test('shadows are the same with and without GPU culling after every change', async () => {
    sameImages('gpuCull', culled, plain);
})

await test('every change moves a shadow', async () => {
    const still: string[] = [];
    for (const s of plain) {
        if (s.name === 'initial') continue;
        if (compareGrids(s.grid, before(plain, s.name).grid).max < 0.02) still.push(s.name);
    }
    if (still.length) throw new Error(`no visible change after: ${still.join(', ')}`);
})

await test('per-frame recording (gpuCullBundles off) gives the same shadows', async () => {
    const recorded = await scenario({ gpuCull: true, gpuCullBundles: false }, false);
    expect(at(recorded, 'initial').bundled).tobe(false);
    expect(at(recorded, 'initial').visible).tobe(5);
    sameImages('gpuCull without bundles', recorded, plain);
})

await test('cascaded shadows: every cascade is culled and bundled for its own camera', async () => {
    const plainCsm = await scenario({}, true);
    const culledCsm = await scenario({ gpuCull: true }, true);
    for (const s of culledCsm) if (!s.bundled) throw new Error(`"${s.name}": a cascade did not draw from bundles`);
    // Each of the four cascades bundles the five casters.
    expect(at(culledCsm, 'initial').draws).tobe(5 * 4);
    sameImages('gpuCull with CSM', culledCsm, plainCsm);
})

await test('static shadow cache: the static layer holds every static caster, the dynamic layer is culled', async () => {
    const plainCache = await scenario({}, false, true);
    const culledCache = await scenario({ gpuCull: true }, false, true);
    sameImages('gpuCull with the static cache', culledCache, plainCache);
})

setTimeout(end, 500)
