import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, InstanceDrawComponent, LitMaterial, MeshRenderer, Object3D, Scene3D, Vector3, View3D } from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// With setting.render.gpuCull the instances of an InstanceDrawComponent group are culled one
// by one on the GPU: the view's passes draw the visible ones through an indirect draw, the
// passes of other cameras (shadow maps) still draw them all.

const COLS = 40, ROWS = 40;        // a field of 1600 boxes, most of it outside the view

interface Run {
    engine: Engine3D; view: View3D; group: InstanceDrawComponent; boxes: Object3D[]; errors: string[];
    shot(): Promise<Baseline>;
    /** Instance count the GPU wrote for the group's first sub-mesh, and the total. */
    counts(region?: number): Promise<{ visible: number; total: number }>;
    indirect: { value: number };
}

async function build(gpuCull: boolean, withFloor = true): Promise<Run> {
    const engine = await createVisualEngine({ render: { gpuCull }, shadow: { enable: true, shadowBound: 60 } });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    const indirect = { value: 0 };
    const gpu: any = engine.context3D.gpuContext;
    const original = gpu.drawIndexedIndirect;
    gpu.drawIndexedIndirect = function (...args: any[]) { indirect.value++; return original.apply(this, args); };
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 300);
    camera.lookAt(new Vector3(0, 6, 14), new Vector3(0, 0, 0));
    const view = new View3D();
    view.scene = scene; view.camera = camera;
    const lightObj = new Object3D();
    lightObj.rotationX = 50; lightObj.rotationY = 160;
    const light = lightObj.addComponent(DirectLight);
    light.intensity = 3; light.castShadow = true;
    scene.addChild(lightObj);
    const floor = new Object3D();
    const floorRenderer = floor.addComponent(MeshRenderer);
    floorRenderer.geometry = new BoxGeometry(400, 0.2, 400);
    const floorMaterial = new LitMaterial(engine.context3D);
    floorMaterial.baseColor = new Color(0.7, 0.7, 0.7, 1); floorMaterial.roughness = 0.9;
    floorRenderer.material = floorMaterial;
    floorRenderer.castShadow = false;
    floor.y = -0.1;
    if (withFloor) scene.addChild(floor);

    const root = new Object3D();
    const geometry = new BoxGeometry(1, 2, 1);
    const material = new LitMaterial(engine.context3D);
    material.baseColor = new Color(0.9, 0.4, 0.2, 1); material.roughness = 0.8;
    const boxes: Object3D[] = [];
    for (let z = 0; z < ROWS; z++) for (let x = 0; x < COLS; x++) {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = geometry; mr.material = material;
        o.x = (x - COLS / 2 + 0.5) * 4; o.z = (z - ROWS / 2 + 0.5) * 4; o.y = 1;
        o.scaleY = 0.5 + ((x * 7 + z * 13) % 5) * 0.25;
        root.addChild(o);
        boxes.push(o);
    }
    scene.addChild(root);
    const group = root.addComponent(InstanceDrawComponent);
    engine.startRenderView(view);
    await settle(engine, 10);
    return {
        engine, view, group, boxes, errors, indirect,
        shot: async () => { await settle(engine, 6); return captureGrid(engine, view, 32, 18); },
        counts: async (region = 0) => {
            const cull = Array.from(((group as any)._cullGroups as Map<string, any>).values())[0].regions[region];
            const device = engine.context3D.device;
            const read = device.createBuffer({ size: 20, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const encoder = device.createCommandEncoder();
            encoder.copyBufferToBuffer(cull.args, 0, read, 0, 20);
            device.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(read.getMappedRange().slice(0));
            read.destroy();
            // firstInstance is where the camera's region starts: a multiple of the group's size
            return { visible: words[1], total: words[4] / (region + 1) };
        },
    };
}

let off: Run, on: Run, offShot: Baseline;
await test('an instanced field renders with and without GPU culling', async () => {
    off = await build(false);
    offShot = await off.shot();
    on = await build(true);
    if (off.errors.length) throw new Error(`without culling: ${off.errors[0]}`);
})

await test('the group draws only the instances in view, through indirect draws', async () => {
    const { visible, total } = await on.counts();
    expect(total).tobe(COLS * ROWS);
    expect(on.group.culledInstanceTotal).tobe(COLS * ROWS);
    if (!(visible > 20 && visible < total * 0.5)) throw new Error(`${visible} of ${total} instances drawn`);
    on.indirect.value = 0;
    await settle(on.engine, 4);
    if (on.indirect.value === 0) throw new Error('no indirect draw was issued');
    expect(off.indirect.value).tobe(0);
    if (on.errors.length) throw new Error(`${on.errors.length} GPU errors, first: ${on.errors[0]}`);
})

await test('the picture is the one drawn without culling, shadows included', async () => {
    const range = Math.max(...offShot.grid) - Math.min(...offShot.grid);
    if (range < 0.3) throw new Error(`flat picture (range ${range.toFixed(3)})`);
    const d = compareGrids(offShot, await on.shot());
    if (d.max > 0.02) throw new Error(`differs: max ${d.max.toFixed(4)} at ${d.worstCell}`);
})

await test('shadow cameras cull the instances for themselves', async () => {
    const cameras: Map<any, number> = (on.group as any)._culledCameras;
    if (cameras.size < 2) throw new Error(`culled for ${cameras.size} camera(s) only`);
    if (cameras.size > InstanceDrawComponent.CULL_CAMERAS) throw new Error(`${cameras.size} cameras`);
    let smallest = Infinity, largest = 0;
    for (let region = 1; region < cameras.size; region++) {
        const { visible, total } = await on.counts(region);
        expect(total).tobe(COLS * ROWS);
        smallest = Math.min(smallest, visible); largest = Math.max(largest, visible);
    }
    // The nearest cascade covers little of the field, and no cascade is empty of casters.
    if (!(smallest > 0 && smallest < COLS * ROWS * 0.5)) throw new Error(`a shadow camera draws ${smallest} of ${COLS * ROWS} instances (largest ${largest})`);
})

await test('the visible set follows the camera', async () => {
    const before = (await on.counts()).visible;
    for (const run of [off, on]) run.view.camera.lookAt(new Vector3(60, 6, 14), new Vector3(60, 0, -40));
    const a = await off.shot(), b = await on.shot();
    const d = compareGrids(a, b);
    if (d.max > 0.02) throw new Error(`differs after the camera moved: max ${d.max.toFixed(4)}`);
    if (compareGrids(offShot, a).max < 0.05) throw new Error('moving the camera changed nothing');
    const after = (await on.counts()).visible;
    if (!(after > 0 && after < COLS * ROWS * 0.6)) throw new Error(`${after} instances drawn after the move (${before} before)`);
    // looking away from the field: nothing left to draw
    on.view.camera.lookAt(new Vector3(0, 6, 200), new Vector3(0, 6, 400));
    await settle(on.engine, 6);
    expect((await on.counts()).visible).tobe(0);
    for (const run of [off, on]) run.view.camera.lookAt(new Vector3(0, 6, 14), new Vector3(0, 0, 0));
})

await test('an instance that moves into view is drawn there', async () => {
    // The first box sits far in a corner, out of view; bring it in front of the camera.
    const reference = await off.shot();
    for (const run of [off, on]) { run.boxes[0].x = 0; run.boxes[0].z = 9; run.boxes[0].y = 3; }
    const a = await off.shot(), b = await on.shot();
    if (compareGrids(reference, a).max < 0.05) throw new Error('the moved box does not show');
    const d = compareGrids(a, b);
    if (d.max > 0.02) throw new Error(`differs after an instance moved: max ${d.max.toFixed(4)}`);
    if (on.errors.length) throw new Error(`${on.errors.length} GPU errors, first: ${on.errors[0]}`);
})

await test('a scene that holds nothing but an instanced group renders with GPU culling', async () => {
    off.engine.dispose();
    const alone = await build(true, false);
    try {
        const grid = await alone.shot();
        if (alone.errors.length) throw new Error(`${alone.errors.length} GPU errors, first: ${alone.errors[0]}`);
        const range = Math.max(...grid.grid) - Math.min(...grid.grid);
        if (range < 0.2) throw new Error(`flat picture (range ${range.toFixed(3)})`);
        const { visible, total } = await alone.counts();
        if (!(visible > 20 && visible < total * 0.5)) throw new Error(`${visible} of ${total} instances drawn`);
    } finally {
        alone.engine.dispose();
    }
})

await test('each group of instances gets a buffer for its own instances, not for all of them', async () => {
    on?.engine.dispose();
    const engine = await createVisualEngine({ render: { gpuCull: true } });
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 300);
        camera.lookAt(new Vector3(0, 10, 40), new Vector3(0, 0, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;
        const root = new Object3D();
        const geometry = new BoxGeometry(1, 1, 1);
        const groups = 10, each = 50;
        for (let m = 0; m < groups; m++) {
            const material = new LitMaterial(engine.context3D);
            material.baseColor = new Color(m / groups, 0.5, 0.5, 1);
            for (let i = 0; i < each; i++) {
                const o = new Object3D();
                const mr = o.addComponent(MeshRenderer);
                mr.geometry = geometry; mr.material = material;
                o.x = (m - groups / 2) * 3; o.z = (i - each / 2) * 1.5;
                root.addChild(o);
            }
        }
        scene.addChild(root);
        const group = root.addComponent(InstanceDrawComponent);
        engine.startRenderView(view);
        await settle(engine, 4);
        const buffers: any[] = [...(group as any)._keyBufferGroup.values()];
        expect(buffers.length).tobe(groups);
        const words = each * (1 + InstanceDrawComponent.CULL_CAMERAS);
        // One buffer per group, sized for its 50 instances (the 500 of the component would be ten times as much).
        for (const b of buffers) expect(b.memory.shareDataBuffer.byteLength >= words * 4 && b.memory.shareDataBuffer.byteLength < words * 4 * 2).tobe(true);
    } finally {
        engine.dispose();
    }
})

setTimeout(end, 500)
