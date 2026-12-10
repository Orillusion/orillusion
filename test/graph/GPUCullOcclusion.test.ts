import { test, expect, end } from '../util'
import {
    BlendMode, BoundingBox, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, GPUCullDrawList, GPUCullLatePass, GPUCullPass, GPUCullSystem, LitMaterial, MeshRenderer, Object3D, Scene3D, Vector3, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// setting.render.gpuCullOcclusion (Hi-Z occlusion against the previous frame), and the passes
// besides ColorPass that draw from the cull pass's indirect commands: pre-depth and transparent.

interface Built { engine: Engine3D; view: View3D; scene: Scene3D; nodes: { [name: string]: MeshRenderer }; objects: { [name: string]: Object3D } }

/**
 * A wall in front of the camera, a box right behind it ("hidden") and a box next to it ("beside").
 */
async function build(render: any, transparentWall: boolean = false): Promise<Built> {
    const engine = await createVisualEngine({ render });
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 500);
    camera.lookAt(new Vector3(0, 2, 14), new Vector3(0, 2, 0));
    const lightObj = new Object3D();
    lightObj.rotationX = 35; lightObj.rotationY = 160;
    lightObj.addComponent(DirectLight).intensity = 3;
    scene.addChild(lightObj);
    const view = new View3D();
    view.scene = scene; view.camera = camera;

    const nodes: Built['nodes'] = {}, objects: Built['objects'] = {};
    const add = (name: string, size: [number, number, number], pos: [number, number, number], color: [number, number, number], alpha: number = 1) => {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = new BoxGeometry(size[0], size[1], size[2]);
        const m = new LitMaterial();
        m.baseColor = new Color(color[0], color[1], color[2], alpha);
        m.roughness = 0.6; m.metallic = 0;
        if (alpha < 1) { m.blendMode = BlendMode.ALPHA; m.transparent = true; }
        mr.material = m;
        o.x = pos[0]; o.y = pos[1]; o.z = pos[2];
        scene.addChild(o);
        nodes[name] = mr; objects[name] = o;
    };
    add('wall', [10, 6, 0.5], [0, 2, 0], [0.6, 0.6, 0.65], transparentWall ? 0.4 : 1);
    add('hidden', [1.5, 1.5, 1.5], [0, 2, -6], [0.9, 0.2, 0.2]);
    add('beside', [1.5, 1.5, 1.5], [9.5, 2, -6], [0.2, 0.4, 0.9]);
    engine.startRenderView(view);
    await settle(engine, 12);
    return { engine, view, scene, nodes, objects };
}

function cullSystem(b: Built): GPUCullSystem {
    const pass = (b.engine.getRenderJob(b.view) as any).graph.getPass('GPUCullPass') as GPUCullPass;
    if (!pass) throw new Error('GPUCullPass is not registered');
    return pass.system;
}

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

/** instanceCount of a node's indirect command: 1 drawn, 0 culled. */
async function drawn(b: Built, name: string): Promise<number> {
    const system = cullSystem(b);
    const slot = system.getSlot(b.nodes[name]);
    if (slot < 0) throw new Error(`node "${name}" has no slot`);
    const all = await readU32(b.engine, system.drawCmdsBuffer.buffer, system.meshCount * 5);
    return all[slot * 5 + 1];
}
const expectDrawn = async (b: Built, name: string, want: number) => {
    const got = await drawn(b, name);
    if (got !== want) throw new Error(`"${name}": instanceCount ${got}, expected ${want}`);
};

function countIndirectDraws(engine: Engine3D): { stop: () => number } {
    // Draws recorded into the pass, plus the ones replayed from the cached bundles.
    const gpu: any = engine.context3D.gpuContext;
    const original = gpu.drawIndexedIndirect;
    let count = 0;
    gpu.drawIndexedIndirect = function (...args: any[]) { count++; return original.apply(this, args); };
    const list: any = GPUCullDrawList.prototype, draw = list.draw;
    list.draw = function (...args: any[]) { const r = draw.apply(this, args); if (this.bundled) count += this.bundledDraws; return r; };
    return { stop: () => { gpu.drawIndexedIndirect = original; list.draw = draw; return count; } };
}

const frustumOnly = await build({ gpuCull: true });
const reference = await captureGrid(frustumOnly.engine, frustumOnly.view);

await test('without gpuCullOcclusion a mesh behind the wall is still drawn', async () => {
    expect(cullSystem(frustumOnly).occlusionActive).tobe(false);
    await expectDrawn(frustumOnly, 'hidden', 1);
    await expectDrawn(frustumOnly, 'beside', 1);
})
frustumOnly.engine.dispose();

const occ = await build({ gpuCull: true, gpuCullOcclusion: true });

await test('occlusion: the mesh behind the wall is culled, the wall and the mesh beside it are drawn', async () => {
    expect(cullSystem(occ).occlusionActive).tobe(true);
    await expectDrawn(occ, 'hidden', 0);
    await expectDrawn(occ, 'beside', 1);
    await expectDrawn(occ, 'wall', 1);
    const visible = (await readU32(occ.engine, cullSystem(occ).drawCountBuffer.buffer, 1))[0];
    expect(visible).tobe(2);
})

await test('the depth pyramid is built from the opaque scene, before anything see-through is drawn', async () => {
    const order: string[] = (occ.engine.getRenderJob(occ.view) as any).graph._compiled;
    const at = (name: string) => { const i = order.indexOf(name); if (i < 0) throw new Error(`${name} is not in the graph: ${order.join(' > ')}`); return i; };
    const where = `order: ${order.join(' > ')}`;
    if (!(at('GPUCullPass') < at('PreDepthPass') && at('PreDepthPass') < at('ColorPass'))) throw new Error('cull pass must come before the passes that draw. ' + where);
    if (!(at('ColorPass') < at('HiZPass'))) throw new Error('HiZPass must come after the opaque color pass. ' + where);
    if (!(at('HiZPass') < at('TransmissionOpaquePass') && at('HiZPass') < at('SortedTransparentPass'))) throw new Error('HiZPass must come before the see-through passes. ' + where);
})

await test('occlusion does not change the image', async () => {
    const d = compareGrids(reference, await captureGrid(occ.engine, occ.view));
    if (d.max > 0.01) throw new Error(`image differs from the frustum-only render: max ${d.max.toFixed(4)}`);
})

/** The scene with the wall moved away, once the culling has caught up. */
let open: Baseline;

await test('occlusion follows the scene: the mesh comes back when the wall moves away, and is culled again when it returns', async () => {
    occ.objects.wall.y = 200;
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 1);
    open = await captureGrid(occ.engine, occ.view);
    if (compareGrids(reference, open).max < 0.1) throw new Error('the image did not change after moving the wall away');
    occ.objects.wall.y = 2;
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 0);
    const d = compareGrids(reference, await captureGrid(occ.engine, occ.view));
    if (d.max > 0.01) throw new Error(`image did not come back: max ${d.max.toFixed(4)}`);
})

await test('a mesh that comes out from behind its occluder is drawn in that same frame', async () => {
    const graph = (occ.engine.getRenderJob(occ.view) as any).graph;
    const order: string[] = graph._compiled;
    const late = graph.getPass('GPUCullLatePass') as GPUCullLatePass;
    if (!late) throw new Error('GPUCullLatePass is not registered');
    if (!(order.indexOf('HiZPass') < order.indexOf('GPUCullLatePass') && order.indexOf('GPUCullLatePass') < order.indexOf('TransmissionOpaquePass'))) {
        throw new Error(`the late pass must run between HiZPass and the see-through passes: ${order.join(' > ')}`);
    }
    const system = cullSystem(occ);
    const slot = system.getSlot(occ.nodes.hidden);
    await expectDrawn(occ, 'hidden', 0);

    // Stop the engine at the end of the first frame that sees the wall gone.
    const execute = late.execute;
    let stopped = false;
    late.execute = function (ctx: any) {
        execute.call(this, ctx);
        if (!stopped) { stopped = true; occ.engine.pause(); }
    };
    try {
        occ.objects.wall.y = 200;
        const deadline = performance.now() + 20000;
        while (!stopped) {
            if (performance.now() > deadline) throw new Error('the late pass did not run');
            await new Promise(r => setTimeout(r, 10));
        }
        await new Promise(r => setTimeout(r, 100));     // the rest of that frame
        // The first test, against last frame's pyramid, still rejected the mesh: only then
        // does the second one, against this frame's, look at it. It draws the mesh and counts
        // it as visible.
        if (!late.lateDraws) throw new Error('no second test ran');
        const lateCommands = await readU32(occ.engine, late.lateDraws.drawCmdsBuffer.buffer, system.meshCount * 5);
        const lateOf = (name: string) => lateCommands[system.getSlot(occ.nodes[name]) * 5 + 1];
        const visibility = (await readU32(occ.engine, system.visibilityBuffer.buffer, system.meshCount))[slot];
        const count = (await readU32(occ.engine, system.drawCountBuffer.buffer, 1))[0];
        // "beside" is drawn by the first set already; the wall is out of the view up there.
        if (lateOf('hidden') !== 1 || lateOf('beside') !== 0 || lateOf('wall') !== 0 || visibility !== 1 || count !== 2) {
            throw new Error(`late commands: hidden ${lateOf('hidden')} (want 1), beside ${lateOf('beside')} (0), wall ${lateOf('wall')} (0); `
                + `visibility of hidden ${visibility} (1); visible count ${count} (2)`);
        }
        // The first set of commands has it switched on now, for the passes after this one.
        await expectDrawn(occ, 'hidden', 1);
        // And it is in the picture of that very frame.
        const d = compareGrids(open, await captureGrid(occ.engine, occ.view));
        if (d.max > 0.01) throw new Error(`the mesh is missing from the frame it came into view: max ${d.max.toFixed(4)}`);
    } finally {
        late.execute = execute;
        occ.engine.resume();
    }
    // From the next frame on the first test lets it through and the second has nothing to add.
    await settle(occ.engine, 4);
    await expectDrawn(occ, 'hidden', 1);
    const lateCommands = await readU32(occ.engine, late.lateDraws.drawCmdsBuffer.buffer, system.meshCount * 5);
    expect(lateCommands[slot * 5 + 1]).tobe(0);
    occ.objects.wall.y = 2;
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 0);
})

await test('occlusion: a mesh in front of the wall, or sticking out past it, is drawn', async () => {
    occ.objects.hidden.z = 4;                       // in front of the wall
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 1);
    occ.objects.hidden.z = -6;
    occ.objects.hidden.x = 6.6;                     // half behind the wall's edge as seen from the camera
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 1);
    occ.objects.hidden.x = 0;
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 0);
})

await test('occlusion never rejects a box that was not completely on screen', async () => {
    // Behind the wall, but the bound reaches far outside the view on both sides.
    occ.objects.hidden.bound = new BoundingBox(new Vector3(0, 0, 0), new Vector3(400, 1.5, 1.5));
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 1);
    occ.objects.hidden.bound = new BoundingBox(new Vector3(0, 0, 0), new Vector3(1.5, 1.5, 1.5));
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 0);
})

await test('occlusion: after the camera turns, what was outside the old view is drawn at once', async () => {
    const camera = occ.view.camera;
    camera.lookAt(new Vector3(0, 2, 14), new Vector3(40, 2, 0));          // look away to the right: wall and boxes leave the view
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 0);                                   // outside the frustum now
    camera.lookAt(new Vector3(0, 2, 14), new Vector3(0, 2, 0));
    await settle(occ.engine, 1);
    // One frame after turning back the pyramid still shows the other direction; nothing may be
    // rejected by it. (Later frames cull the hidden box again.)
    await expectDrawn(occ, 'wall', 1);
    await expectDrawn(occ, 'beside', 1);
    await settle(occ.engine, 6);
    await expectDrawn(occ, 'hidden', 0);
    await expectDrawn(occ, 'beside', 1);
})
occ.engine.dispose();

await test('a transparent wall does not occlude', async () => {
    const b = await build({ gpuCull: true, gpuCullOcclusion: true }, true);
    try {
        expect(cullSystem(b).occlusionActive).tobe(true);
        await expectDrawn(b, 'hidden', 1);
        await expectDrawn(b, 'wall', 1);
        // and what is behind it shows through
        const g = await captureGrid(b.engine, b.view);
        if (compareGrids(reference, g).max < 0.05) throw new Error('the transparent wall rendered like the opaque one');
    } finally {
        b.engine.dispose();
    }
})

await test('a transparent mesh that comes out from behind its occluder is drawn in that same frame too', async () => {
    const b = await build({ gpuCull: true, gpuCullOcclusion: true });
    try {
        const m = b.nodes.hidden.material as LitMaterial;
        m.baseColor = new Color(0.9, 0.2, 0.2, 0.5);
        m.blendMode = BlendMode.ALPHA; m.transparent = true;
        await settle(b.engine, 8);
        await expectDrawn(b, 'hidden', 0);
        // What it looks like once the culling has caught up.
        b.objects.wall.y = 200;
        await settle(b.engine, 8);
        const open = await captureGrid(b.engine, b.view);
        b.objects.wall.y = 2;
        await settle(b.engine, 8);
        await expectDrawn(b, 'hidden', 0);
        if (compareGrids(open, await captureGrid(b.engine, b.view)).max < 0.05) throw new Error('the wall hides nothing');

        const late = (b.engine.getRenderJob(b.view) as any).graph.getPass('GPUCullLatePass') as GPUCullLatePass;
        const execute = late.execute;
        let stopped = false;
        late.execute = function (ctx: any) {
            execute.call(this, ctx);
            if (!stopped) { stopped = true; b.engine.pause(); }
        };
        try {
            b.objects.wall.y = 200;
            const deadline = performance.now() + 20000;
            while (!stopped) {
                if (performance.now() > deadline) throw new Error('the late pass did not run');
                await new Promise(r => setTimeout(r, 10));
            }
            await new Promise(r => setTimeout(r, 100));
            const d = compareGrids(open, await captureGrid(b.engine, b.view));
            if (d.max > 0.01) throw new Error(`the transparent mesh is missing from the frame it came into view: max ${d.max.toFixed(4)}`);
        } finally {
            late.execute = execute;
            b.engine.resume();
        }
    } finally {
        b.engine.dispose();
    }
})

await test('occlusion is off with logarithmic depth', async () => {
    const b = await build({ gpuCull: true, gpuCullOcclusion: true, useLogDepth: true });
    try {
        expect(cullSystem(b).occlusionActive).tobe(false);
        await expectDrawn(b, 'hidden', 1);
    } finally {
        b.engine.dispose();
    }
})

await test('pre-depth pass draws from the indirect commands too, with the same image', async () => {
    const plain = await build({ zPrePass: true });
    const plainGrid = await captureGrid(plain.engine, plain.view);
    plain.engine.dispose();
    const b = await build({ zPrePass: true, gpuCull: true });
    try {
        const graph = (b.engine.getRenderJob(b.view) as any).graph;
        expect(!!graph.getPass('PreDepthPass')).tobe(true);
        const counter = countIndirectDraws(b.engine);
        const from = b.engine.frameCount;
        await settle(b.engine, 5);
        const perFrame = counter.stop() / (b.engine.frameCount - from);
        // 3 opaque slots, drawn once by PreDepthPass and once by ColorPass.
        if (Math.abs(perFrame - 6) > 0.01) throw new Error(`expected 6 indirect draws per frame, got ${perFrame.toFixed(2)}`);
        const d = compareGrids(plainGrid, await captureGrid(b.engine, b.view));
        if (d.max > 0.01) throw new Error(`zPrePass with / without gpuCull render differently: max ${d.max.toFixed(4)}`);
        // a mesh moved out of the view stops being drawn by both passes
        b.objects.hidden.x = 400;
        await settle(b.engine, 4);
        await expectDrawn(b, 'hidden', 0);
    } finally {
        b.engine.dispose();
    }
})

for (const useOIT of [false, true]) {
    await test(`transparent meshes are drawn from the indirect commands (${useOIT ? 'weighted OIT' : 'sorted'}), with the same image`, async () => {
        const plain = await build({ useOIT, zPrePass: false }, true);
        if (useOIT) (plain.nodes.wall.material as any).oitMode = 'weighted';
        await settle(plain.engine, 6);
        const plainGrid = await captureGrid(plain.engine, plain.view);
        plain.engine.dispose();
        const b = await build({ useOIT, zPrePass: false, gpuCull: true }, true);
        try {
            if (useOIT) (b.nodes.wall.material as any).oitMode = 'weighted';
            await settle(b.engine, 6);
            const counter = countIndirectDraws(b.engine);
            const from = b.engine.frameCount;
            await settle(b.engine, 5);
            const perFrame = counter.stop() / (b.engine.frameCount - from);
            // 2 opaque boxes by ColorPass + the transparent wall by its transparent pass.
            if (Math.abs(perFrame - 3) > 0.01) throw new Error(`expected 3 indirect draws per frame, got ${perFrame.toFixed(2)}`);
            const d = compareGrids(plainGrid, await captureGrid(b.engine, b.view));
            if (d.max > 0.01) throw new Error(`with / without gpuCull render differently: max ${d.max.toFixed(4)}`);
            // the transparent wall is culled like any other mesh
            b.objects.wall.x = 400;
            await settle(b.engine, 4);
            await expectDrawn(b, 'wall', 0);
            const gone = await captureGrid(b.engine, b.view);
            if (compareGrids(plainGrid, gone).max < 0.05) throw new Error('the wall is still on screen');
        } finally {
            b.engine.dispose();
        }
    })
}

setTimeout(end, 500)
