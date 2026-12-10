import { test, expect, end } from '../util'
import {
    BoundingBox, BoxGeometry, CameraUtil, Color, CylinderGeometry, DirectLight, Engine3D, GPUCullDrawList, GPUCullPass, GPUCullSystem, LitMaterial, MeshRenderer, Object3D,
    Scene3D, Vector3, View3D,
} from '@orillusion/core';
import { captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// Acceptance for setting.render.gpuCull: GPUCullPass writes one indexed indirect command per
// draw (instanceCount 0 outside the frustum, 1 inside) and ColorPass draws from those commands.

interface Built { engine: Engine3D; view: View3D; scene: Scene3D; nodes: { [name: string]: MeshRenderer }; objects: { [name: string]: Object3D } }

async function build(gpuCull: boolean): Promise<Built> {
    const engine = await createVisualEngine({ render: { gpuCull } });
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 500);
    camera.lookAt(new Vector3(0, 3, 12), new Vector3(0, 1, 0));
    const lightObj = new Object3D();
    lightObj.rotationX = 45; lightObj.rotationY = 135;
    lightObj.addComponent(DirectLight).intensity = 3;
    scene.addChild(lightObj);
    const view = new View3D();
    view.scene = scene; view.camera = camera;

    const nodes: Built['nodes'] = {}, objects: Built['objects'] = {};
    const add = (name: string, geometry: any, x: number, y: number, z: number, color: [number, number, number]) => {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = geometry;
        const m = new LitMaterial();
        m.baseColor = new Color(color[0], color[1], color[2], 1);
        m.roughness = 0.6; m.metallic = 0;
        mr.material = m;
        o.x = x; o.y = y; o.z = z;
        scene.addChild(o);
        nodes[name] = mr; objects[name] = o;
    };
    add('center', new BoxGeometry(2, 2, 2), -2.5, 1, 0, [0.9, 0.2, 0.2]);           // in view
    add('cylinder', new CylinderGeometry(1, 1, 2, 24, 1), 2.5, 1, 0, [0.2, 0.4, 0.9]); // in view, 3 sub-geometries
    add('behind', new BoxGeometry(2, 2, 2), 0, 1, 60, [0.2, 0.9, 0.2]);             // behind the camera
    add('side', new BoxGeometry(2, 2, 2), 300, 1, 0, [0.9, 0.9, 0.2]);              // far outside the left/right planes
    add('beyondFar', new BoxGeometry(2, 2, 2), 0, 1, -2000, [0.9, 0.2, 0.9]);       // past the far plane
    add('floor', new BoxGeometry(60, 0.2, 60), 0, -0.1, 0, [0.6, 0.6, 0.6]);        // in view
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

/** Indirect commands of a node: [indexCount, instanceCount, firstIndex, baseVertex, firstInstance] per draw. */
async function commandsOf(b: Built, name: string, draws: number = 1): Promise<number[][]> {
    const system = cullSystem(b);
    const slot = system.getSlot(b.nodes[name]);
    if (slot < 0) throw new Error(`node "${name}" has no slot`);
    const all = await readU32(b.engine, system.drawCmdsBuffer.buffer, system.meshCount * 5);
    const out: number[][] = [];
    for (let i = 0; i < draws; i++) out.push(Array.from(all.subarray((slot + i) * 5, (slot + i) * 5 + 5)));
    return out;
}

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

const on = await build(true);

await test('GPUCullPass is registered only when setting.render.gpuCull is on', async () => {
    expect(!!(on.engine.getRenderJob(on.view) as any).graph.getPass('GPUCullPass')).tobe(true);
    const system = cullSystem(on);
    // 5 boxes with one draw each + a cylinder with torso and two caps.
    expect(on.nodes.cylinder.geometry.subGeometries.length).tobe(3);
    expect(system.meshCount).tobe(5 + 3);
})

await test('indirect commands: instanceCount is 1 inside the frustum and 0 outside', async () => {
    for (const name of ['center', 'floor']) {
        const [cmd] = await commandsOf(on, name);
        const lod = on.nodes[name].geometry.subGeometries[0].lodLevels[0];
        expect(cmd[0]).tobe(lod.indexCount);
        expect(cmd[1]).tobe(1);
        expect(cmd[2]).tobe(lod.indexStart);
        expect(cmd[3]).tobe(0);
        // firstInstance carries the model matrix index the vertex shader reads.
        expect(cmd[4]).tobe(on.objects[name].transform._worldMatrix.index);
    }
    for (const name of ['behind', 'side', 'beyondFar']) {
        const [cmd] = await commandsOf(on, name);
        expect(cmd[0]).tobe(on.nodes[name].geometry.subGeometries[0].lodLevels[0].indexCount);
        if (cmd[1] !== 0) throw new Error(`"${name}" is outside the frustum but has instanceCount ${cmd[1]}`);
    }
    const system = cullSystem(on);
    const visible = (await readU32(on.engine, system.drawCountBuffer.buffer, 1))[0];
    expect(visible).tobe(2 + 3);                     // center, floor, 3 cylinder draws
    const flags = await readU32(on.engine, system.visibilityBuffer.buffer, system.meshCount);
    expect(flags.reduce((s, v) => s + v, 0)).tobe(visible);
})

await test('a node with several sub-geometries gets one command per draw', async () => {
    const cmds = await commandsOf(on, 'cylinder', 3);
    const subs = on.nodes.cylinder.geometry.subGeometries;
    for (let i = 0; i < 3; i++) {
        expect(cmds[i][0]).tobe(subs[i].lodLevels[0].indexCount);
        expect(cmds[i][2]).tobe(subs[i].lodLevels[0].indexStart);
        expect(cmds[i][1]).tobe(1);
    }
})

await test('commands follow the scene: moving in / out of view and disabling a renderer', async () => {
    on.objects.behind.z = -4;                       // now in front of the camera
    on.objects.center.x = -300;                     // now outside
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'behind'))[0][1]).tobe(1);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(0);
    on.nodes.behind.enable = false;
    await settle(on.engine, 4);
    const system = cullSystem(on);
    const slot = system.getSlot(on.nodes.behind);
    // A disabled renderer either leaves the render lists (no slot) or keeps a slot that draws nothing.
    if (slot >= 0) expect((await commandsOf(on, 'behind'))[0][1]).tobe(0);
    on.nodes.behind.enable = true;
    on.objects.behind.z = 60;
    on.objects.center.x = -2.5;
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'behind'))[0][1]).tobe(0);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(1);
})

await test('PreDepthPass and ColorPass draw the opaque meshes with drawIndexedIndirect', async () => {
    const counter = countIndirectDraws(on.engine);
    const from = on.engine.frameCount;
    await settle(on.engine, 5);
    const frames = on.engine.frameCount - from;
    const perFrame = counter.stop() / frames;
    // One indirect draw per slot (visible or not: 5 boxes + 3 cylinder draws) in each of the
    // two passes; the z-prepass is on by default.
    if (Math.abs(perFrame - 16) > 0.01) throw new Error(`expected 16 indirect draws per frame, got ${perFrame.toFixed(2)}`);
})

const onGrid = await captureGrid(on.engine, on.view);

await test('the GPU decides visibility: a mesh whose bound is outside the frustum is not drawn', async () => {
    // Give the red box (still on screen) a bound far outside the view. A CPU draw would
    // ignore the bound; the indirect command must now carry instanceCount 0.
    on.objects.center.bound = new BoundingBox(new Vector3(5000, 0, 0), new Vector3(1, 1, 1));
    await settle(on.engine, 6);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(0);
    const without = await captureGrid(on.engine, on.view);
    const d = compareGrids(onGrid, without);
    if (d.max < 0.1) throw new Error(`the box is still on screen (max cell diff ${d.max.toFixed(4)})`);
    on.objects.center.bound = new BoundingBox(new Vector3(0, 0, 0), new Vector3(2, 2, 2));
    await settle(on.engine, 6);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(1);
    const restored = compareGrids(onGrid, await captureGrid(on.engine, on.view));
    if (restored.max > 0.01) throw new Error(`image did not come back after restoring the bound (max ${restored.max.toFixed(4)})`);
})

await test('only plain MeshRenderer nodes are culled by default; other renderer classes opt in', async () => {
    class CustomRenderer extends MeshRenderer { }
    const o = new Object3D();
    const mr = o.addComponent(CustomRenderer);
    mr.geometry = new BoxGeometry(1, 1, 1);
    mr.material = new LitMaterial();
    o.y = 4;
    on.scene.addChild(o);
    await settle(on.engine, 4);
    const system = cullSystem(on);
    expect(GPUCullSystem.isCullable(mr)).tobe(false);
    expect(system.getSlot(mr)).tobe(-1);                // drawn directly
    mr.gpuCull = true;
    await settle(on.engine, 4);
    const slot = system.getSlot(mr);
    expect(slot >= 0).tobe(true);
    const all = await readU32(on.engine, system.drawCmdsBuffer.buffer, system.meshCount * 5);
    expect(all[slot * 5 + 1]).tobe(1);
    // A plain MeshRenderer can opt out.
    on.nodes.floor.gpuCull = false;
    await settle(on.engine, 4);
    expect(system.getSlot(on.nodes.floor)).tobe(-1);
    on.nodes.floor.gpuCull = undefined;
    on.scene.removeChild(o);
    await settle(on.engine, 4);
    expect(system.getSlot(mr)).tobe(-1);
    expect(system.getSlot(on.nodes.floor) >= 0).tobe(true);
})

await test('an empty (inverted) bound never culls the mesh', async () => {
    on.objects.center.bound = new BoundingBox().makeEmpty();
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(1);
    on.objects.center.bound = new BoundingBox(new Vector3(0, 0, 0), new Vector3(2, 2, 2));
    await settle(on.engine, 4);
})

await test('sync looks again only at what changed', async () => {
    const system = cullSystem(on);
    await settle(on.engine, 4);
    const full = system.fullSyncs;
    // nothing changes: the lists are compared, no node is staged again
    await settle(on.engine, 4);
    expect(system.fullSyncs).tobe(full);

    // a transform changes: its entity reports it, and so do the entities below it
    const parent = new Object3D();
    on.scene.addChild(parent);
    await settle(on.engine, 3);
    const withParent = system.fullSyncs;                    // an empty object is in no list
    expect(withParent).tobe(full);
    on.scene.removeChild(on.objects.center);
    parent.addChild(on.objects.center);
    await settle(on.engine, 4);
    const reparented = system.fullSyncs;
    expect((await commandsOf(on, 'center'))[0][1]).tobe(1);
    parent.x = 500;                                         // carries the box out of the view
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(0);
    parent.x = 0;
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(1);
    expect(system.fullSyncs).tobe(reparented);

    // a transform is disabled above the node: not drawn, and the passes are told
    const version = system.structureVersion;
    parent.transform.enable = false;
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(0);
    expect(system.structureVersion > version).tobe(true);
    parent.transform.enable = true;
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(1);
    expect(system.fullSyncs).tobe(reparented);

    // the level of detail changes the draw arguments (this geometry has one level only)
    on.nodes.center.lodLevel = 1;
    await settle(on.engine, 4);
    expect((await commandsOf(on, 'center'))[0][0]).tobe(0);
    on.nodes.center.lodLevel = 0;
    await settle(on.engine, 4);
    const lod = on.nodes.center.geometry.subGeometries[0].lodLevels[0];
    expect((await commandsOf(on, 'center'))[0][0]).tobe(lod.indexCount);
    expect((await commandsOf(on, 'center'))[0][1]).tobe(1);
    expect(system.fullSyncs).tobe(reparented);

    // what changes the lists or a node itself runs the full pass
    on.nodes.side.castShadow = !on.nodes.side.castShadow;
    await settle(on.engine, 3);
    expect(system.fullSyncs > reparented).tobe(true);
    const image = compareGrids(onGrid, await captureGrid(on.engine, on.view));
    if (image.max > 0.01) throw new Error(`the image changed: max ${image.max.toFixed(4)}`);

    // so does a write into a node's materials array, which no setter sees
    const before = system.fullSyncs;
    const materials = on.nodes.side.materials;
    const material = materials[0];
    materials[0] = on.nodes.center.materials[0];
    await settle(on.engine, 3);
    expect(system.fullSyncs > before).tobe(true);
    materials[0] = material;
    await settle(on.engine, 3);
})

on.engine.dispose();

await test('gpuCull off: no GPUCullPass, no indirect draws, and the same image', async () => {
    const off = await build(false);
    try {
        expect(!!(off.engine.getRenderJob(off.view) as any).graph.getPass('GPUCullPass')).tobe(false);
        const counter = countIndirectDraws(off.engine);
        await settle(off.engine, 5);
        expect(counter.stop()).tobe(0);
        const d = compareGrids(onGrid, await captureGrid(off.engine, off.view));
        if (d.max > 0.01) throw new Error(`gpuCull on / off render differently: max cell diff ${d.max.toFixed(4)}, mean ${d.mean.toFixed(4)}`);
    } finally {
        off.engine.dispose();
    }
})

setTimeout(end, 500)
