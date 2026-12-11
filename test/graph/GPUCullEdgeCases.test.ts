import { test, expect, end } from '../util'
import {
    BoxGeometry, Camera3D, CameraUtil, Color, DirectLight, Engine3D, InstanceDrawComponent, LitMaterial, MeshRenderer, Object3D, RenderNode, Scene3D, Vector3, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';
import { buildSkinnedDemoGLB } from '@samples/utils/GLBBuilder';

// Corners of setting.render.gpuCull: instances under a matrix that is not a rotation times a
// scale, a scene that has instanced groups and nothing else, and what an engine leaves
// behind when it is disposed.

interface Shot { grid: Baseline; cameras: number; errors: string[] }

async function scenario(render: any, floor: boolean): Promise<Shot> {
    const engine: Engine3D = await createVisualEngine({ render, shadow: { enable: true } });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 300);
        camera.lookAt(new Vector3(0, 30, 0.01), new Vector3(0, 0, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;
        const lightObj = new Object3D();
        lightObj.rotationX = 55; lightObj.rotationY = 140;
        const light = lightObj.addComponent(DirectLight);
        light.intensity = 3; light.castShadow = true;
        scene.addChild(lightObj);
        if (floor) {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = new BoxGeometry(300, 0.2, 300);
            const m = new LitMaterial(engine.context3D);
            m.baseColor = new Color(0.7, 0.7, 0.7, 1); m.roughness = 0.9;
            mr.material = m;
            mr.castShadow = false;
            o.y = -0.1;
            scene.addChild(o);
        }

        // The parent is thirty times as wide as it is deep and its children are turned in it:
        // each flat square is drawn as a slab 42 long, half again as long as the longest
        // column of its matrix says. The slabs lie to both sides of the view, their middles
        // 16 to 21 outside it and one tip inside.
        const root = new Object3D();
        root.scaleX = 30;
        const geometry = new BoxGeometry(1, 0.05, 1);
        const material = new LitMaterial(engine.context3D);
        material.baseColor = new Color(0.9, 0.4, 0.2, 1); material.roughness = 0.8;
        const halfWidth = 30 * Math.tan(25 * Math.PI / 180) * 320 / 180;
        for (let row = 0; row < 10; row++) for (const side of [-1, 1, 0]) {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry; mr.material = material;
            o.x = side * (halfWidth + 16 + row * 0.5) / 30; o.z = (row - 4.5) * 2.6; o.y = 0.5;
            if (side === 0) { o.scaleX = o.scaleZ = 0.05; }
            o.rotationY = 45;
            root.addChild(o);
        }
        scene.addChild(root);
        const group = root.addComponent(InstanceDrawComponent);
        const cameras = new Set<Camera3D>();
        const cullInstances = group.gpuCullInstances;
        group.gpuCullInstances = function (v: View3D, c: Camera3D, side?: boolean) {
            cullInstances.call(this, v, c, side);
            if ((this as any)._culledCameras.has(c)) cameras.add(c);
        };
        engine.startRenderView(view);
        await settle(engine, 20);
        const grid = await captureGrid(engine, view, 32, 18);
        return { grid, cameras: cameras.size, errors };
    } finally {
        engine.dispose();
    }
}

await test('instances under a scaled parent of rotated children are not culled while they show', async () => {
    const plain = await scenario({}, true), culled = await scenario({ gpuCull: true }, true);
    if (culled.errors.length) throw new Error(`with culling: ${culled.errors[0]}`);
    const range = Math.max(...plain.grid.grid) - Math.min(...plain.grid.grid);
    if (range < 0.2) throw new Error(`flat image (range ${range.toFixed(3)})`);
    const d = compareGrids(plain.grid, culled.grid);
    if (d.max > 0.02) throw new Error(`differs from full draws: max ${d.max.toFixed(4)} at ${d.worstCell}`);
})

await test('a scene of instanced groups only: the shadow cameras cull the instances too', async () => {
    const plain = await scenario({}, false), culled = await scenario({ gpuCull: true }, false);
    if (culled.errors.length) throw new Error(`with culling: ${culled.errors[0]}`);
    // The view and at least one cascade.
    if (culled.cameras < 2) throw new Error(`culled for ${culled.cameras} camera(s) only`);
    const d = compareGrids(plain.grid, culled.grid);
    if (d.max > 0.02) throw new Error(`differs from full draws: max ${d.max.toFixed(4)} at ${d.worstCell}`);
})

await test('a disposed engine leaves no skinned mesh waiting for a cull system', async () => {
    const before = RenderNode._cullBoundSources.size;
    const engine: Engine3D = await createVisualEngine({ render: { gpuCull: true } });
    const demo = buildSkinnedDemoGLB();
    const url = URL.createObjectURL(demo.blob);
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 100);
        camera.lookAt(new Vector3(0, 1, 6), new Vector3(0, 1, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;
        scene.addChild(await engine.res.loadGltf(url) as Object3D);
        engine.startRenderView(view);
        await settle(engine, 6);
        if (!(RenderNode._cullBoundSources.size > before)) throw new Error('the skinned mesh was not registered');
    } finally {
        engine.dispose();
        URL.revokeObjectURL(url);
    }
    expect(RenderNode._cullBoundSources.size).tobe(before);
})

setTimeout(end, 500)
