import { test, expect, end } from '../util'
import {
    BoxGeometry, Camera3D, CameraUtil, Color, DirectLight, Engine3D, GeometryBase, InstanceDrawComponent, LitMaterial, MeshRenderer, Object3D, RenderNode, Scene3D, UnLitMaterial, Vector3, VertexAttributeName, View3D,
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

/** Squares facing +z side by side, one sub-geometry each. */
function squares(count: number): GeometryBase {
    const geo = new GeometryBase();
    const pos: number[] = [], nrm: number[] = [], uv: number[] = [], idx: number[] = [];
    for (let i = 0; i < count; i++) {
        const b = i * 4, x = i * 1.2;
        pos.push(x, 0, 0, x + 1, 0, 0, x + 1, 1, 0, x, 1, 0);
        nrm.push(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
        uv.push(0, 0, 1, 0, 1, 1, 0, 1);
        idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    geo.setAttribute(VertexAttributeName.position, new Float32Array(pos));
    geo.setAttribute(VertexAttributeName.normal, new Float32Array(nrm));
    geo.setAttribute(VertexAttributeName.uv, new Float32Array(uv));
    geo.setIndices(new Uint16Array(idx));
    for (let i = 0; i < count; i++) geo.addSubGeometry({ indexStart: i * 6, indexCount: 6, vertexStart: 0, vertexCount: 0, firstStart: 0, index: i, topology: 0 });
    return geo;
}

/**
 * Rows of meshes of one, two and three draws; the first of each row is switched off for a
 * while and on again, and at the end one mesh gets a third square. Returns the pictures
 * after each step.
 */
async function shuffled(render: any): Promise<{ shots: Baseline[]; errors: string[] }> {
    const engine: Engine3D = await createVisualEngine({ render });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, 320 / 180, 0.1, 100);
        camera.lookAt(new Vector3(0, 0, 14), new Vector3(0, 0, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;
        const colours = [new Color(0.9, 0.2, 0.2, 1), new Color(0.2, 0.9, 0.2, 1), new Color(0.2, 0.3, 0.9, 1)];
        const materials = colours.map(c => { const m = new UnLitMaterial(engine.context3D); m.baseColor = c; return m; });
        const firsts: Object3D[] = [];
        const twos: MeshRenderer[] = [];
        for (let row = 0; row < 4; row++) {
            let x = -8;
            for (const [k, draws] of [1, 2, 1, 3, 2, 1].entries()) {
                const o = new Object3D();
                const mr = o.addComponent(MeshRenderer);
                mr.geometry = squares(draws);
                mr.materials = materials.slice(0, draws);
                o.x = x; o.y = row * 1.6 - 3.2;
                x += draws * 1.2 + 0.5;
                scene.addChild(o);
                if (k === 0) firsts.push(o);
                if (draws === 2) twos.push(mr);
            }
        }
        engine.startRenderView(view);
        const shots: Baseline[] = [];
        const shot = async () => { await settle(engine, 8); shots.push(await captureGrid(engine, view, 64, 36)); };
        await shot();
        for (const o of firsts) o.transform.enable = false;
        await shot();
        for (const o of firsts) o.transform.enable = true;
        await shot();
        for (const o of firsts) scene.removeChild(o);
        await shot();
        for (const o of firsts) scene.addChild(o);
        await shot();
        // A geometry that is being drawn gains a sub-geometry (and its renderer a material for it).
        const grown = twos[0], geometry = grown.geometry, wide = squares(3);
        for (const name of [VertexAttributeName.position, VertexAttributeName.normal, VertexAttributeName.uv]) void name;
        grown.geometry = wide;
        grown.materials = materials.slice(0, 3);
        await shot();
        void geometry;
        return { shots, errors };
    } finally {
        engine.dispose();
    }
}

await test('meshes of several draws keep their own box and matrix while others come and go', async () => {
    const plain = await shuffled({}), culled = await shuffled({ gpuCull: true });
    if (culled.errors.length) throw new Error(`with culling: ${culled.errors[0]}`);
    const steps = ['at first', 'first meshes hidden', 'shown again', 'removed', 'added back', 'a mesh with a third square'];
    if (compareGrids(plain.shots[0], plain.shots[1]).max < 0.1) throw new Error('hiding the first meshes changed nothing');
    for (let i = 0; i < steps.length; i++) {
        const d = compareGrids(plain.shots[i], culled.shots[i]);
        if (d.max > 0.02) throw new Error(`${steps[i]}: differs from full draws, max ${d.max.toFixed(4)} at ${d.worstCell}`);
    }
})

setTimeout(end, 500)
