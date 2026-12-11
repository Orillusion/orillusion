import { test, expect, end } from '../util'
import {
    BoxGeometry, Camera3D, CameraUtil, Color, Engine3D, InstanceDrawComponent, LitMaterial, MeshRenderer, Object3D, PlaneGeometry, PointLight, RendererMaskUtil,
    Scene3D, SceneCaptureCameraComponent, SphereGeometry, SphereReflection, UnLitMaterial, Vector3, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// With setting.render.gpuCull the instances of an InstanceDrawComponent group are also culled
// for the six faces of a point light's shadow cube, for the faces of a reflection probe and
// for scene captures. The picture must not change.

const COLS = 24, ROWS = 24;

/** `cameras`: culled for in one frame; `ever`: distinct cameras culled for over the run. */
interface Shot { grid: Baseline; moved: Baseline; cameras: number; ever: number; counts: number[]; errors: string[] }

async function scenario(render: any, probe: boolean): Promise<Shot> {
    const engine: Engine3D = await createVisualEngine({ render, shadow: { enable: true, pointShadowSize: 512 } });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 200);
        camera.lookAt(new Vector3(0, 7, 12), new Vector3(0, 0.5, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;

        const lightObj = new Object3D();
        lightObj.y = 5;
        const light = lightObj.addComponent(PointLight);
        light.intensity = 60; light.range = 40; light.castShadow = true;
        scene.addChild(lightObj);

        const floor = new Object3D();
        const floorRenderer = floor.addComponent(MeshRenderer);
        floorRenderer.geometry = new BoxGeometry(200, 0.2, 200);
        const floorMaterial = new LitMaterial(engine.context3D);
        floorMaterial.baseColor = new Color(0.8, 0.8, 0.8, 1); floorMaterial.roughness = 0.9;
        floorRenderer.material = floorMaterial;
        floorRenderer.castShadow = false;
        floor.y = -0.1;
        scene.addChild(floor);

        // A field of boxes around the light, far wider than any one camera sees.
        const root = new Object3D();
        const geometry = new BoxGeometry(0.8, 1.6, 0.8);
        const material = new LitMaterial(engine.context3D);
        material.baseColor = new Color(0.9, 0.4, 0.2, 1); material.roughness = 0.8;
        const boxes: Object3D[] = [];
        for (let z = 0; z < ROWS; z++) for (let x = 0; x < COLS; x++) {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry; mr.material = material;
            o.x = (x - COLS / 2 + 0.5) * 3; o.z = (z - ROWS / 2 + 0.5) * 3; o.y = 0.8;
            root.addChild(o);
            boxes.push(o);
        }
        scene.addChild(root);
        const group = root.addComponent(InstanceDrawComponent);
        const ever = new Set<any>();
        const cullInstances = group.gpuCullInstances;
        group.gpuCullInstances = function (v: View3D, c: Camera3D, side?: boolean) {
            cullInstances.call(this, v, c, side);
            if ((this as any)._culledCameras.has(c)) ever.add(c);
        };

        if (probe) {
            const mirror = new Object3D();
            const mirrorRenderer = mirror.addComponent(MeshRenderer);
            mirrorRenderer.geometry = new SphereGeometry(1, 24, 24);
            const mirrorMaterial = new LitMaterial(engine.context3D);
            mirrorMaterial.baseColor = new Color(1, 1, 1, 1); mirrorMaterial.roughness = 0.05; mirrorMaterial.metallic = 1;
            mirrorRenderer.material = mirrorMaterial;
            mirrorRenderer.castShadow = false;
            mirror.y = 2.5; mirror.z = 4;
            scene.addChild(mirror);
            const probeObj = new Object3D();
            probeObj.y = 2.5; probeObj.z = 4;
            probeObj.addComponent(SphereReflection).autoUpdate = true;
            scene.addChild(probeObj);
        }

        // A capture camera looking along the field, shown on a monitor in view.
        const captureRoot = new Object3D();
        captureRoot.y = 3; captureRoot.x = -30;
        captureRoot.addComponent(Camera3D).perspective(40, 1, 0.1, 100);
        captureRoot.transform.lookAt(new Vector3(-30, 3, 0), new Vector3(0, 0, 0));
        const capture = captureRoot.addComponent(SceneCaptureCameraComponent);
        capture.width = capture.height = 128;
        capture.clearColor = new Color(0.05, 0.05, 0.1, 1);
        const SELF = 1 << 11;
        capture.excludeMask = SELF;
        scene.addChild(captureRoot);
        const monitor = new Object3D();
        monitor.x = -3; monitor.y = 4.5; monitor.z = -3;
        monitor.rotationX = 90;
        const monitorRenderer = monitor.addComponent(MeshRenderer);
        monitorRenderer.geometry = new PlaneGeometry(4, 4);
        const monitorMaterial = new UnLitMaterial(engine.context3D);
        monitorRenderer.material = monitorMaterial;
        monitorRenderer.castShadow = false;
        monitorRenderer.rendererMask = RendererMaskUtil.addMask(monitorRenderer.rendererMask, SELF);
        scene.addChild(monitor);

        engine.startRenderView(view);
        await settle(engine, 6);
        const texture = capture.getCaptureTexture();
        if (!texture) throw new Error('no capture texture');
        monitorMaterial.baseMap = texture as any;
        await settle(engine, 20);
        light.needUpdateShadow = true;
        await settle(engine, 4);

        // Instances each camera's region kept, read back before anything else is drawn.
        const cameras: Map<any, number> = (group as any)._culledCameras;
        const counts: number[] = [];
        const cull = Array.from(((group as any)._cullGroups as Map<string, any>).values())[0];
        if (cull) {
            const device = engine.context3D.device;
            for (const region of cull.regions) {
                if (!region) continue;
                const read = device.createBuffer({ size: 20, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                const encoder = device.createCommandEncoder();
                encoder.copyBufferToBuffer(region.args, 0, read, 0, 20);
                device.queue.submit([encoder.finish()]);
                await read.mapAsync(GPUMapMode.READ);
                counts.push(new Uint32Array(read.getMappedRange().slice(0))[1]);
                read.destroy();
            }
        }
        const cameraCount = cameras.size;
        const grid = await captureGrid(engine, view, 32, 18);
        // Casters move: the point shadow and the capture have to follow.
        for (let i = 0; i < boxes.length; i += 2) boxes[i].y = 2.2;
        light.needUpdateShadow = true;
        await settle(engine, 10);
        const moved = await captureGrid(engine, view, 32, 18);
        return { grid, moved, cameras: cameraCount, ever: ever.size, counts, errors };
    } finally {
        engine.dispose();
    }
}

let plain: Shot, culled: Shot;
await test('an instanced field with a point shadow and a capture renders with and without GPU culling', async () => {
    plain = await scenario({}, false);
    culled = await scenario({ gpuCull: true }, false);
    if (plain.errors.length) throw new Error(`without culling: ${plain.errors[0]}`);
    if (culled.errors.length) throw new Error(`with culling: ${culled.errors[0]}`);
})

await test('the scene shows the field, and it reacts to a change', async () => {
    const range = Math.max(...plain.grid.grid) - Math.min(...plain.grid.grid);
    if (range < 0.3) throw new Error(`flat image (range ${range.toFixed(3)})`);
    const d = compareGrids(plain.grid, plain.moved);
    if (d.max < 0.05) throw new Error(`moving the casters changed nothing (max ${d.max.toFixed(4)})`);
})

await test('the shadow cube faces and the capture camera cull the instances for themselves', async () => {
    expect(plain.cameras).tobe(0);
    // The view, six faces, the capture.
    if (culled.cameras < 8) throw new Error(`culled for ${culled.cameras} camera(s) only`);
    const total = COLS * ROWS;
    const partial = culled.counts.filter(c => c > 0 && c < total * 0.6).length;
    if (partial < 6) throw new Error(`instances kept per camera: ${culled.counts.join(', ')} of ${total}`);
})

await test('culling the instances for those cameras does not change the picture', async () => {
    const a = compareGrids(plain.grid, culled.grid), b = compareGrids(plain.moved, culled.moved);
    if (a.max > 0.02) throw new Error(`differs from full draws: max ${a.max.toFixed(4)} at ${a.worstCell}`);
    if (b.max > 0.02) throw new Error(`differs from full draws after the casters moved: max ${b.max.toFixed(4)} at ${b.worstCell}`);
})

// Two tests: on a software rasterizer the two scenes together take most of a test's minute.
let probeOff: Shot;
await test('an instanced field with a reflection probe renders without GPU culling', async () => {
    probeOff = await scenario({}, true);
    if (probeOff.errors.length) throw new Error(probeOff.errors[0]);
})

await test('a reflection probe culls the instances for its six faces, with the same picture', async () => {
    const off = probeOff, on = await scenario({ gpuCull: true }, true);
    if (on.errors.length) throw new Error(`with culling: ${on.errors[0]}`);
    if (on.ever < 14) throw new Error(`culled for ${on.ever} camera(s) only`);
    const d = compareGrids(off.grid, on.grid);
    if (d.max > 0.02) throw new Error(`differs from full draws: max ${d.max.toFixed(4)} at ${d.worstCell}`);
    // The probe shows in the picture: the mirror ball is not what the scene is without it.
    const seen = compareGrids(plain.grid, off.grid);
    if (seen.max < 0.02) throw new Error('the mirror ball left no trace');
})

await test('a group with fewer regions than cameras draws every instance for the rest', async () => {
    const before = InstanceDrawComponent.CULL_CAMERAS;
    InstanceDrawComponent.CULL_CAMERAS = 3;
    try {
        const few = await scenario({ gpuCull: true }, false);
        if (few.errors.length) throw new Error(few.errors[0]);
        expect(few.cameras).tobe(3);
        const d = compareGrids(plain.grid, few.grid);
        if (d.max > 0.02) throw new Error(`differs from full draws: max ${d.max.toFixed(4)} at ${d.worstCell}`);
    } finally {
        InstanceDrawComponent.CULL_CAMERAS = before;
    }
})

setTimeout(end, 500)
