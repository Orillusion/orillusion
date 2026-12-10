import { test, expect, end } from '../util'
import {
    BoxGeometry, Camera3D, CameraUtil, Color, Engine3D, LitMaterial, MeshRenderer, Object3D, PlaneGeometry, PointLight, RendererMaskUtil, Scene3D,
    SceneCaptureCameraComponent, SphereGeometry, UnLitMaterial, Vector3, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// With setting.render.gpuCull the passes that draw from other cameras than the view's — the six
// faces of a point light's shadow cube and scene captures — cull the draw slots for their own
// camera and draw from those commands. The picture must not change.

interface Shot { grid: Baseline; moved: Baseline; indirectPerFrame: number }

async function scenario(render: any): Promise<Shot> {
    const engine: Engine3D = await createVisualEngine({ render, shadow: { enable: true, pointShadowSize: 512 } });
    const gpu: any = engine.context3D.gpuContext;
    const original = gpu.drawIndexedIndirect;
    let indirect = 0;
    gpu.drawIndexedIndirect = function (...args: any[]) { indirect++; return original.apply(this, args); };
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 200);
        camera.lookAt(new Vector3(0, 7, 12), new Vector3(0, 0.5, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;

        const lightObj = new Object3D();
        lightObj.y = 6;
        const light = lightObj.addComponent(PointLight);
        light.intensity = 60; light.range = 40; light.castShadow = true;
        scene.addChild(lightObj);

        const add = (geometry: any, color: [number, number, number], x: number, y: number, z: number, metallic = 0) => {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry;
            const m = new LitMaterial();
            m.baseColor = new Color(color[0], color[1], color[2], 1);
            m.roughness = metallic ? 0.1 : 0.7; m.metallic = metallic;
            mr.material = m;
            o.x = x; o.y = y; o.z = z;
            scene.addChild(o);
            return mr;
        };
        const floor = add(new BoxGeometry(40, 0.2, 40), [0.8, 0.8, 0.8], 0, -0.1, 0);
        floor.castShadow = false;
        const box = new BoxGeometry(1.5, 1.5, 1.5);
        add(box, [0.9, 0.3, 0.2], -4, 0.75, 1);
        const mover = add(box, [0.3, 0.8, 0.3], 4, 0.75, -1);
        // Never seen by the view camera (it is behind it); the capture camera looks at it.
        add(box, [0.2, 0.4, 0.9], 0, 1.5, 30);
        // Far outside everything.
        add(box, [0.9, 0.2, 0.9], 0, 0.75, 3000);

        add(new SphereGeometry(1, 24, 24), [1, 1, 1], 0, 1.2, 0, 1);

        // A capture camera behind the view camera, shown on a monitor in view.
        const captureRoot = new Object3D();
        captureRoot.y = 2; captureRoot.z = 20;
        captureRoot.addComponent(Camera3D).perspective(50, 1, 0.1, 100);
        captureRoot.transform.lookAt(new Vector3(0, 2, 20), new Vector3(0, 1.5, 30));
        const capture = captureRoot.addComponent(SceneCaptureCameraComponent);
        capture.width = capture.height = 128;
        capture.clearColor = new Color(0.05, 0.05, 0.1, 1);
        const SELF = 1 << 11;
        capture.excludeMask = SELF;
        scene.addChild(captureRoot);
        const monitor = new Object3D();
        monitor.x = -1; monitor.y = 4; monitor.z = -6;
        monitor.rotationX = 90;
        const monitorRenderer = monitor.addComponent(MeshRenderer);
        monitorRenderer.geometry = new PlaneGeometry(5, 5);
        const monitorMaterial = new UnLitMaterial();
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

        indirect = 0;
        const from = engine.frameCount;
        await settle(engine, 6);
        const indirectPerFrame = indirect / (engine.frameCount - from);
        const grid = await captureGrid(engine, view, 32, 18);
        // A caster moves: its point shadow has to follow.
        mover.object3D.x = 2; mover.object3D.z = 3;
        light.needUpdateShadow = true;
        await settle(engine, 10);
        const moved = await captureGrid(engine, view, 32, 18);
        return { grid, moved, indirectPerFrame };
    } finally {
        gpu.drawIndexedIndirect = original;
        engine.dispose();
    }
}

let plain: Shot, culled: Shot;
await test('the scenario renders with and without GPU culling', async () => {
    plain = await scenario({});
    culled = await scenario({ gpuCull: true });
})

await test('the scene shows a point shadow and a capture, and they react to a change', async () => {
    const range = Math.max(...plain.grid.grid) - Math.min(...plain.grid.grid);
    if (range < 0.3) throw new Error(`flat image (range ${range.toFixed(3)})`);
    const d = compareGrids(plain.grid, plain.moved);
    if (d.max < 0.05) throw new Error(`moving a caster changed nothing (max ${d.max.toFixed(4)})`);
})

await test('point shadow faces and scene captures draw from commands culled for their own camera', async () => {
    expect(plain.indirectPerFrame).tobe(0);
    // The opaque passes of the view replay bundles; what is counted here was recorded by the
    // passes of the other cameras.
    if (culled.indirectPerFrame < 6) throw new Error(`only ${culled.indirectPerFrame.toFixed(1)} indirect draws per frame were recorded`);
})

await test('GPU culling for shadow cube and capture cameras does not change the picture', async () => {
    const a = compareGrids(plain.grid, culled.grid), b = compareGrids(plain.moved, culled.moved);
    if (a.max > 0.02) throw new Error(`differs from CPU draws: max ${a.max.toFixed(4)}`);
    if (b.max > 0.02) throw new Error(`differs from CPU draws after a caster moved: max ${b.max.toFixed(4)}`);
})

setTimeout(end, 500)
