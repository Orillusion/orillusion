import { test, expect, end } from '../util'
import {
    BlendMode, BoxGeometry, CameraUtil, Color, ColorPass, CylinderGeometry, DirectLight, Engine3D, GPUCompareFunction, GPUCullDrawList, LitMaterial,
    MeshRenderer, Object3D, PreDepthPass, Scene3D, SphereGeometry, Vector3, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// Acceptance for setting.render.gpuCullBundles: with GPU culling the z-prepass and the color
// pass replay their indirect draws from cached render bundles. The same scenario is run with
// bundles, with per-frame recording and without GPU culling; after every change to the scene
// the three must show the same image, and the bundles must have been rebuilt exactly when
// what they record changed.

interface Step { name: string; grid: Baseline; builds: number; walks: number; bundled: boolean; draws: number }

class CustomRenderer extends MeshRenderer { }

async function scenario(render: any): Promise<Step[]> {
    const engine = await createVisualEngine({ render });
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 500);
    camera.lookAt(new Vector3(0, 4, 13), new Vector3(0, 1, 0));
    const lightObj = new Object3D();
    lightObj.rotationX = 45; lightObj.rotationY = 135;
    lightObj.addComponent(DirectLight).intensity = 3;
    scene.addChild(lightObj);
    const view = new View3D();
    view.scene = scene; view.camera = camera;

    const material = (r: number, g: number, b: number) => {
        const m = new LitMaterial();
        m.baseColor = new Color(r, g, b, 1);
        m.roughness = 0.6; m.metallic = 0;
        return m;
    };
    const add = (geometry: any, m: LitMaterial, x: number, y: number, z: number, renderer: typeof MeshRenderer = MeshRenderer) => {
        const o = new Object3D();
        const mr = o.addComponent(renderer);
        mr.geometry = geometry;
        mr.material = m;
        o.x = x; o.y = y; o.z = z;
        scene.addChild(o);
        return mr;
    };
    const box = new BoxGeometry(2, 2, 2);
    const shared = material(0.9, 0.2, 0.2);
    const floor = add(new BoxGeometry(40, 0.2, 40), material(0.6, 0.6, 0.6), 0, -0.1, 0);
    const a = add(box, shared, -5, 1, 0);
    const b = add(box, shared, -2, 1, 0);                                   // same material and geometry as a
    const c = add(new CylinderGeometry(1, 1, 2, 24, 1), material(0.2, 0.4, 0.9), 1, 1, 0);   // three draws
    const d = add(new SphereGeometry(1, 16, 16), material(0.2, 0.8, 0.3), 4, 1, 0);
    // No slot: a renderer subclass is drawn directly, between the bundled ones.
    add(box, material(0.8, 0.8, 0.2), 6.5, 1, -3, CustomRenderer);
    engine.startRenderView(view);

    const graph = (engine.getRenderJob(view) as any).graph;
    const lists = (): GPUCullDrawList[] => [graph.getPass('PreDepthPass') as PreDepthPass, graph.getPass('ColorPass') as ColorPass]
        .map(p => p?.gpuCullDrawList).filter(l => !!l);
    const steps: Step[] = [];
    const step = async (name: string, change?: () => void) => {
        change?.();
        await settle(engine, 6);
        const all = lists();
        steps.push({
            name, grid: await captureGrid(engine, view),
            builds: all.reduce((n, l) => n + l.builds, 0), walks: all.reduce((n, l) => n + l.walks, 0),
            bundled: all.length > 0 && all.every(l => l.bundled), draws: all.reduce((n, l) => n + l.bundledDraws, 0),
        });
    };

    try {
        await settle(engine, 10);
        await step('initial');
        await step('idle');
        await step('uniform', () => { shared.baseColor = new Color(0.9, 0.5, 0.1, 1); });
        await step('move', () => { b.object3D.y = 3; });
        await step('out of view', () => { d.object3D.x = 400; });
        await step('back in view', () => { d.object3D.x = 4; });
        await step('disable', () => { c.enable = false; });
        await step('enable', () => { c.enable = true; });
        await step('other material', () => { a.material = material(0.7, 0.2, 0.8); });
        await step('texture', () => { shared.baseMap = engine.res.redTexture; });
        let added: MeshRenderer;
        await step('add', () => { added = add(box, shared, -2, 1, 4); });
        await step('remove', () => { scene.removeChild(added.object3D); });
        // A box that ignores depth, in the middle of the opaque list: it has to keep
        // its place between what is drawn before and after it.
        let overlay: MeshRenderer;
        await step('no depth test', () => {
            const m = material(0.1, 0.9, 0.9);
            m.depthCompare = GPUCompareFunction.always;
            m.depthWriteEnabled = false;
            overlay = add(new BoxGeometry(3, 1, 1), m, -3.5, 1, -3);
            add(box, material(0.95, 0.95, 0.95), -3.5, 1, -6);              // listed after it, behind it
        });
        await step('blending', () => { (c.material as LitMaterial).blendMode = BlendMode.ADD; });
        await step('no blending', () => { (c.material as LitMaterial).blendMode = BlendMode.NONE; });
        await step('stencil reference', () => { d.material.stencilRef = 3; });
        await step('transmission', () => { (floor.material as LitMaterial).transmissionFactor = 0.5; });
        await step('no transmission', () => { (floor.material as LitMaterial).transmissionFactor = 0; });
        await step('geometry', () => { b.geometry = new SphereGeometry(1.2, 12, 12); });
        await step('remove overlay', () => { scene.removeChild(overlay.object3D); });
    } finally {
        engine.dispose();
    }
    return steps;
}

const bundled = await scenario({ gpuCull: true });
const recorded = await scenario({ gpuCull: true, gpuCullBundles: false });
const plain = await scenario({});
const at = (steps: Step[], name: string): Step => {
    const found = steps.find(s => s.name === name);
    if (!found) throw new Error(`no step "${name}"`);
    return found;
};
const before = (steps: Step[], name: string): Step => steps[steps.indexOf(at(steps, name)) - 1];

await test('both opaque passes replay their indirect draws from bundles', async () => {
    const first = at(bundled, 'initial');
    expect(first.bundled).tobe(true);
    // floor, a, b, d with one draw each and the cylinder with three, in two passes.
    expect(first.draws).tobe(7 * 2);
    expect(at(recorded, 'initial').bundled).tobe(false);
    expect(at(plain, 'initial').bundled).tobe(false);
})

await test('a still scene is not walked and the bundles are not rebuilt', async () => {
    const first = at(bundled, 'initial'), idle = at(bundled, 'idle');
    expect(idle.walks).tobe(first.walks);
    expect(idle.builds).tobe(first.builds);
})

await test('bundles, per-frame recording and CPU draws show the same image after every change', async () => {
    const problems: string[] = [];
    for (const s of bundled) {
        if (!s.bundled) problems.push(`${s.name}: not drawn from bundles`);
        const dr = compareGrids(s.grid, at(recorded, s.name).grid), dp = compareGrids(s.grid, at(plain, s.name).grid);
        if (dr.max > 0.01) problems.push(`${s.name}: differs from per-frame recording, max ${dr.max.toFixed(4)}`);
        if (dp.max > 0.01) problems.push(`${s.name}: differs from gpuCull off, max ${dp.max.toFixed(4)}`);
    }
    if (problems.length) throw new Error(problems.join('; '));
})

await test('every change is visible', async () => {
    // Guards the comparison above against a scenario whose steps change nothing.
    const still: string[] = [];
    for (const s of bundled) {
        if (s.name === 'initial' || s.name === 'idle' || s.name === 'stencil reference') continue;
        if (compareGrids(s.grid, before(bundled, s.name).grid).max < 0.02) still.push(s.name);
    }
    if (still.length) throw new Error(`no visible change after: ${still.join(', ')}`);
})

await test('uniforms, transforms and culling results change without touching the bundles', async () => {
    for (const name of ['uniform', 'move', 'out of view', 'back in view']) {
        const s = at(bundled, name);
        if (s.builds !== before(bundled, name).builds) throw new Error(`"${name}" rebuilt the bundles`);
        if (s.walks !== before(bundled, name).walks) throw new Error(`"${name}" walked the node list`);
    }
})

await test('bundles are rebuilt when the drawn set, a material binding or a pipeline changes', async () => {
    for (const name of ['disable', 'enable', 'other material', 'texture', 'add', 'remove', 'no depth test', 'blending', 'no blending',
        'stencil reference', 'transmission', 'no transmission', 'geometry', 'remove overlay']) {
        const s = at(bundled, name);
        if (s.builds <= before(bundled, name).builds) throw new Error(`"${name}" did not rebuild the bundles`);
    }
})

await test('the number of bundled draws follows the scene', async () => {
    // Draws of the z-prepass + draws of the color pass.
    const draws = (name: string) => at(bundled, name).draws;
    expect(draws('disable')).tobe(4 + 4);               // without the cylinder's three
    expect(draws('enable')).tobe(7 + 7);
    expect(draws('add')).tobe(8 + 8);
    expect(draws('remove')).tobe(7 + 7);
    // The white box in both passes. The overlay keeps its place in the color pass, where
    // it ignores depth; its depth-only pass is an ordinary one.
    expect(draws('no depth test')).tobe(9 + 8);
    expect(draws('blending')).tobe(6 + 5);              // the cylinder goes to the transparent pass, as one that blended from the start
    expect(draws('no blending')).tobe(9 + 8);
    expect(draws('stencil reference')).tobe(9 + 7);     // the sphere's color pass needs its stencil reference
    expect(draws('transmission')).tobe(9 + 6);          // the floor leaves the color pass
    expect(draws('no transmission')).tobe(9 + 7);
    expect(draws('remove overlay')).tobe(8 + 7);
})

setTimeout(end, 500)
