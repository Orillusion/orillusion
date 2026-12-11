import { test, expect, end } from '../util'
import {
    AnimatorComponent, BoundingBox, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, GPUCullPass, GPUCullSystem, LitMaterial, MeshDeformer, MeshRenderer,
    Object3D, Scene3D, SkinnedMeshRenderer2, Vector3, VertexAttributeName, View3D,
} from '@orillusion/core';
import { buildSkinnedDemoGLB } from '@samples/utils/GLBBuilder';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// The whole way of a character: a glTF with a skin, a clip and a morph target goes through
// the loader, and what it makes is GPU-culled by a box that follows joints and morph weights.

const demo = buildSkinnedDemoGLB();

interface Run { engine: Engine3D; view: View3D; animator: AnimatorComponent; renderer: SkinnedMeshRenderer2; errors: string[]; shot(): Promise<Baseline> }

/** The camera looks at x = 12; the origin, where the file puts the strip, is out of its view. */
async function build(gpuCull: boolean): Promise<Run> {
    const engine: Engine3D = await createVisualEngine({ render: { gpuCull }, shadow: { enable: true } });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(30, 320 / 180, 0.1, 200);
    camera.lookAt(new Vector3(12, 3, 14), new Vector3(12, 2, 0));
    const view = new View3D();
    view.scene = scene; view.camera = camera;
    const lightObj = new Object3D();
    lightObj.rotationX = 40; lightObj.rotationY = 200;
    const light = lightObj.addComponent(DirectLight);
    light.intensity = 3; light.castShadow = true;
    scene.addChild(lightObj);
    const floor = new Object3D();
    const floorRenderer = floor.addComponent(MeshRenderer);
    floorRenderer.geometry = new BoxGeometry(60, 0.2, 20);
    const floorMaterial = new LitMaterial(engine.context3D);
    floorMaterial.baseColor = new Color(0.7, 0.7, 0.7, 1); floorMaterial.roughness = 0.9;
    floorRenderer.material = floorMaterial;
    floorRenderer.castShadow = false;
    floor.y = -0.1; floor.z = -1;
    scene.addChild(floor);
    engine.startRenderView(view);

    const root = await engine.res.loadGltf(URL.createObjectURL(demo.blob));
    scene.addChild(root);
    const renderer = root.getComponentsInChild(SkinnedMeshRenderer2)[0];
    const animator = root.getComponentsInChild(AnimatorComponent)[0];
    if (!renderer || !animator) throw new Error(`the loader made ${renderer ? 'no animator' : 'no skinned renderer'}`);
    await settle(engine, 10);
    return { engine, view, animator, renderer, errors, shot: async () => { await settle(engine, 8); return captureGrid(engine, view, 32, 18); } };
}

/** The lower joint at `x`, the clip held at `time` (it swings the upper joint 60 degrees by its first second), the morph target at `wide`. */
function pose(run: Run, x: number, time: number, wide: number): void {
    const lower = run.animator.getJointObject(demo.joints[0]);
    if (!lower) throw new Error('the animator does not know the joints');
    lower.x = x;
    run.animator.playAnim(demo.clipName, time, 0);
    run.renderer.setMorphInfluence(demo.targetName, wide);
}

async function instancesDrawn(run: Run): Promise<number> {
    const system: GPUCullSystem = ((run.engine.getRenderJob(run.view) as any).graph.getPass('GPUCullPass') as GPUCullPass).system;
    const slot = system.getSlot(run.renderer);
    if (slot < 0) throw new Error('the skinned mesh has no slot');
    const device = run.engine.context3D.device;
    const dst = device.createBuffer({ size: 20, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(system.drawCmdsBuffer!.buffer, slot * 20, dst, 0, 20);
    device.queue.submit([encoder.finish()]);
    await dst.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(dst.getMappedRange().slice(0));
    dst.destroy();
    return words[1];
}

/** The pose bound has to hold every vertex as the GPU draws it (from the CPU deformer). */
function checkBound(renderer: SkinnedMeshRenderer2, what: string, tight: boolean = false): void {
    const box = renderer.computePoseBound(new BoundingBox());
    if (!box) throw new Error(`${what}: no pose bound`);
    const deformed = MeshDeformer.deform(renderer);
    const p = (deformed?.geometry ?? renderer.geometry).getAttribute(VertexAttributeName.position).data as Float32Array;
    const m = deformed?.worldSpace ? null : renderer.transform.worldMatrix;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.length; i += 3) {
        const v = m ? m.transformPoint(new Vector3(p[i], p[i + 1], p[i + 2])) : new Vector3(p[i], p[i + 1], p[i + 2]);
        [v.x, v.y, v.z].forEach((c, k) => { min[k] = Math.min(min[k], c); max[k] = Math.max(max[k], c); });
    }
    const lo = [box.min.x, box.min.y, box.min.z], hi = [box.max.x, box.max.y, box.max.z];
    for (let k = 0; k < 3; k++) {
        if (min[k] < lo[k] - 1e-3 || max[k] > hi[k] + 1e-3) throw new Error(`${what}: axis ${k} drawn ${min[k].toFixed(3)}..${max[k].toFixed(3)}, bound ${lo[k].toFixed(3)}..${hi[k].toFixed(3)}`);
        // Not a sphere around every joint: close to what is drawn, on every axis.
        if (tight && hi[k] - lo[k] > (max[k] - min[k]) * 1.5 + 0.2) throw new Error(`${what}: axis ${k} drawn ${min[k].toFixed(3)}..${max[k].toFixed(3)}, bound as loose as ${lo[k].toFixed(3)}..${hi[k].toFixed(3)}`);
    }
}

// One engine at a time: the morph buffers bind to the only engine alive.
const POSES: [number, number, number][] = [[0, 0, 0], [12, 0.8, 0], [12, 0.3, 1], [10.5, 1, 0.5]];
const plain: Baseline[] = [];
let on: Run;
await test('a skinned glTF with a morph target loads and renders without GPU culling', async () => {
    const off = await build(false);
    for (const [x, time, wide] of POSES) {
        pose(off, x, time, wide);
        plain.push(await off.shot());
    }
    off.engine.dispose();
    if (off.errors.length) throw new Error(off.errors[0]);
    if (compareGrids(plain[0], plain[1]).max < 0.1) throw new Error('the posed strip does not show');
    if (compareGrids(plain[1], plain[2]).max < 0.03) throw new Error('the morph target and the swing change nothing');
})

await test('with GPU culling it is culled where the file puts it, out of view', async () => {
    on = await build(true);
    expect(await instancesDrawn(on)).tobe(0);
    checkBound(on.renderer, 'bind pose');
    const d = compareGrids(plain[0], await on.shot());
    if (d.max > 0.02) throw new Error(`differs while out of view: max ${d.max.toFixed(4)}`);
})

await test('posed and morphed into view, the picture is the one drawn without culling, shadow included', async () => {
    for (let i = 1; i < POSES.length; i++) {
        const [x, time, wide] = POSES[i];
        pose(on, x, time, wide);
        const d = compareGrids(plain[i], await on.shot());
        if (d.max > 0.02) throw new Error(`pose ${POSES[i]}: differs, max ${d.max.toFixed(4)} at ${d.worstCell}`);
        expect(await instancesDrawn(on)).tobe(1);
        checkBound(on.renderer, `pose ${POSES[i]}`);
    }
})

await test('while the clip plays the bound holds the mesh in every frame, and it stays drawn', async () => {
    pose(on, 12, 0, 1);
    on.animator.playAnim(demo.clipName);
    let moved = 0, last = NaN;
    for (let i = 0; i < 40; i++) {
        await settle(on.engine, 1);
        checkBound(on.renderer, `clip frame ${i}`);
        const z = on.animator.getJointObject(demo.joints[1])!.rotationZ;
        if (z !== last) moved++;
        last = z;
    }
    if (moved < 5) throw new Error(`the clip moved the joint in ${moved} of 40 frames`);
    expect(await instancesDrawn(on)).tobe(1);
})

await test('without morphing the bound is close to the mesh, bent or straight', async () => {
    on.animator.playAnim(demo.clipName, 0, 0);
    for (const time of [0, 0.5, 1]) {
        pose(on, 12, time, 0);
        await settle(on.engine, 3);
        checkBound(on.renderer, `clip held at ${time}`, true);
    }
})

await test('carried out of view it is culled again, and nothing raised a GPU error', async () => {
    on.animator.getJointObject(demo.joints[0])!.x = -30;
    await settle(on.engine, 6);
    expect(await instancesDrawn(on)).tobe(0);
    if (on.errors.length) throw new Error(`${on.errors.length} GPU errors, first: ${on.errors[0]}`);
    on.engine.dispose();
})

await test('it renders on a device with eight storage buffers per stage, the least WebGPU promises', async () => {
    // The device is asked for what the adapter offers; ask for the minimum instead.
    const requestDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = function (descriptor?: GPUDeviceDescriptor) {
        return requestDevice.call(this, { ...descriptor, requiredLimits: { ...descriptor?.requiredLimits, maxStorageBuffersPerShaderStage: 8 } });
    };
    let run: Run;
    try {
        run = await build(false);
    } finally {
        GPUAdapter.prototype.requestDevice = requestDevice;
    }
    try {
        expect(run.engine.context3D.device.limits.maxStorageBuffersPerShaderStage).tobe(8);
        pose(run, ...POSES[2]);
        const shot = await run.shot();
        if (run.errors.length) throw new Error(`GPU error: ${run.errors[0]}`);
        const d = compareGrids(plain[2], shot);
        if (d.max > 0.02) throw new Error(`differs from the picture on this machine's own limits: max ${d.max.toFixed(4)} at ${d.worstCell}`);
    } finally {
        run.engine.dispose();
    }
})

setTimeout(end, 500)
