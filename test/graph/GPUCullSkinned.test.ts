import { test, expect, end } from '../util'
import {
    AnimatorComponent, BoundingBox, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, GeometryBase, GPUCullPass, GPUCullSystem, LitMaterial, Matrix4,
    MeshDeformer, MeshRenderer, Object3D, PrefabAvatarData, PrefabBoneData, Quaternion, Scene3D, SkinnedMeshRenderer2, Vector3, VertexAttributeName, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// A skinned mesh is drawn where its joints are, not where its object is. With GPU culling it
// keeps a world-space box that follows the pose, and is culled by that.

function gridGeometry(nx: number, ny: number, x0: number, y0: number, w: number, h: number): GeometryBase {
    const vx = nx + 1, vy = ny + 1;
    const pos = new Float32Array(vx * vy * 3), nrm = new Float32Array(vx * vy * 3), uv = new Float32Array(vx * vy * 2);
    for (let j = 0; j < vy; j++) for (let i = 0; i < vx; i++) {
        const v = j * vx + i;
        pos.set([x0 + w * i / nx, y0 + h * j / ny, 0], v * 3);
        nrm.set([0, 0, 1], v * 3);
        uv.set([i / nx, j / ny], v * 2);
    }
    const idx = new Uint16Array(nx * ny * 6);
    for (let j = 0, k = 0; j < ny; j++) for (let i = 0; i < nx; i++, k += 6) {
        const a = j * vx + i, b = a + 1, c = a + vx + 1, d = a + vx;
        idx.set([a, b, c, a, c, d], k);
    }
    const geo = new GeometryBase();
    geo.setAttribute(VertexAttributeName.position, pos);
    geo.setAttribute(VertexAttributeName.normal, nrm);
    geo.setAttribute(VertexAttributeName.uv, uv);
    geo.setAttribute(VertexAttributeName.TEXCOORD_1, uv);
    geo.setIndices(idx);
    geo.addSubGeometry({ indexStart: 0, indexCount: idx.length, vertexStart: 0, vertexCount: vx * vy, firstStart: 0, index: 0, topology: 0 });
    return geo;
}

function bone(name: string, id: number, parent: PrefabBoneData | null, t: Vector3): PrefabBoneData {
    const b = new PrefabBoneData();
    b.boneName = name;
    b.bonePath = parent ? parent.bonePath + '/' + name : name;
    b.parentBoneName = parent ? parent.boneName : '';
    b.boneID = id;
    b.parentBoneID = parent ? parent.boneID : -1;
    b.instanceID = b.parentInstanceID = '';
    b.t = t;
    b.q = new Quaternion();
    b.s = new Vector3(1, 1, 1);
    return b;
}

interface Run {
    engine: Engine3D; view: View3D; animator: AnimatorComponent; renderer: SkinnedMeshRenderer2; errors: string[];
    shot(): Promise<Baseline>;
}

let serial = 0;
/** A two-bone strip, 1 wide and 4 tall: b0 at the origin, b1 two units up. The camera looks at x = 12; the origin, and the reach of the joints around it, is out of its view. */
async function build(gpuCull: boolean): Promise<Run> {
    const engine: Engine3D = await createVisualEngine({ render: { gpuCull }, shadow: { enable: false } });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(30, 320 / 180, 0.1, 200);
    camera.lookAt(new Vector3(12, 2, 10), new Vector3(12, 2, 0));
    const view = new View3D();
    view.scene = scene; view.camera = camera;
    const lightObj = new Object3D();
    lightObj.rotationX = 30; lightObj.rotationY = 180;
    lightObj.addComponent(DirectLight).intensity = 3;
    scene.addChild(lightObj);
    // A plain mesh in view, so there is something to compare when the strip is not.
    const marker = new Object3D();
    const markerRenderer = marker.addComponent(MeshRenderer);
    markerRenderer.geometry = new BoxGeometry(0.5, 0.5, 0.5);
    const markerMaterial = new LitMaterial(engine.context3D);
    markerMaterial.baseColor = new Color(0.2, 0.4, 0.9, 1);
    markerRenderer.material = markerMaterial;
    marker.x = 15; marker.y = 0.5;
    scene.addChild(marker);

    // Started first: with two engines alive, the animator finds its engine through the view.
    engine.startRenderView(view);

    const avatar = new PrefabAvatarData();
    avatar.name = `cull-two-bone-rig-${serial++}`;
    const b0 = bone('b0', 0, null, new Vector3(0, 0, 0));
    const b1 = bone('b1', 1, b0, new Vector3(0, 2, 0));
    avatar.boneData = [b0, b1];
    avatar.boneMap = new Map([[b0.boneName, b0], [b1.boneName, b1]]);
    avatar.count = 2;
    engine.res.addObj(avatar.name, avatar);
    const geo = gridGeometry(4, 16, -0.5, 0, 1, 4);
    const pos = geo.getAttribute(VertexAttributeName.position).data as Float32Array;
    const n = pos.length / 3;
    const joints = new Float32Array(n * 4), weights = new Float32Array(n * 4);
    for (let v = 0; v < n; v++) {
        const t = Math.min(1, Math.max(0, pos[v * 3 + 1] - 1.5));
        joints.set([0, 1, 0, 0], v * 4);
        weights.set([1 - t, t, 0, 0], v * 4);
    }
    geo.setAttribute(VertexAttributeName.joints0, joints);
    geo.setAttribute(VertexAttributeName.weights0, weights);
    geo.skinNames = ['b0', 'b1'];
    const invB1 = new Matrix4();
    invB1.rawData[13] = -2;
    geo.bindPose = [new Matrix4(), invB1];
    const rig = new Object3D();
    scene.addChild(rig);
    const animNode = new Object3D();
    rig.addChild(animNode);
    const animator = animNode.addComponent(AnimatorComponent);
    animator.avatar = avatar.name;
    const meshNode = new Object3D();
    rig.addChild(meshNode);
    const renderer = meshNode.addComponent(SkinnedMeshRenderer2);
    renderer.geometry = geo;
    const material = new LitMaterial(engine.context3D);
    material.baseColor = new Color(0.9, 0.5, 0.2, 1); material.cullMode = 'none';
    renderer.material = material;
    renderer.skeletonAnimation = animator;

    await settle(engine, 10);
    return { engine, view, animator, renderer, errors, shot: async () => { await settle(engine, 8); return captureGrid(engine, view, 32, 18); } };
}

async function command(run: Run): Promise<number[] | null> {
    const system: GPUCullSystem = ((run.engine.getRenderJob(run.view) as any).graph.getPass('GPUCullPass') as GPUCullPass).system;
    const slot = system.getSlot(run.renderer);
    if (slot < 0) return null;
    const device = run.engine.context3D.device;
    const dst = device.createBuffer({ size: 20, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(system.drawCmdsBuffer!.buffer, slot * 20, dst, 0, 20);
    device.queue.submit([encoder.finish()]);
    await dst.mapAsync(GPUMapMode.READ);
    const words = Array.from(new Uint32Array(dst.getMappedRange().slice(0)));
    dst.destroy();
    return words;
}

/** Every vertex as the GPU draws it, from the CPU deformer. */
function drawnBox(renderer: SkinnedMeshRenderer2): { min: number[]; max: number[] } {
    const deformed = MeshDeformer.deform(renderer);
    const p = deformed.geometry.getAttribute(VertexAttributeName.position).data as Float32Array;
    const m = deformed.worldSpace ? null : renderer.transform.worldMatrix;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.length; i += 3) {
        const v = m ? m.transformPoint(new Vector3(p[i], p[i + 1], p[i + 2])) : new Vector3(p[i], p[i + 1], p[i + 2]);
        [v.x, v.y, v.z].forEach((c, k) => { min[k] = Math.min(min[k], c); max[k] = Math.max(max[k], c); });
    }
    return { min, max };
}

let off: Run, on: Run;
await test('a skinned mesh renders with and without GPU culling', async () => {
    off = await build(false);
    on = await build(true);
    if (off.errors.length) throw new Error(off.errors[0]);
    if (on.errors.length) throw new Error(on.errors[0]);
})

await test('the pose bound holds every vertex as drawn, in any pose', async () => {
    const poses: [number, number, number, number][] = [[0, 0, 0, 0], [0, 0, 60, 0], [-25, 0, 60, 0], [0, 6, -80, 3], [40, -4, 120, 0.5]];
    for (const [rx, x, rz, y] of poses) {
        const b0 = on.animator.getJointObject('b0')!, b1 = on.animator.getJointObject('b1')!;
        b0.rotationX = rx; b0.x = x; b0.y = y; b1.rotationZ = rz;
        await settle(on.engine, 3);
        const box = on.renderer.computePoseBound(new BoundingBox());
        if (!box) throw new Error('no pose bound');
        const drawn = drawnBox(on.renderer);
        const lo = [box.min.x, box.min.y, box.min.z], hi = [box.max.x, box.max.y, box.max.z];
        for (let k = 0; k < 3; k++) {
            if (drawn.min[k] < lo[k] - 1e-3 || drawn.max[k] > hi[k] + 1e-3) throw new Error(`pose ${[rx, x, rz, y]}: axis ${k} drawn ${drawn.min[k].toFixed(3)}..${drawn.max[k].toFixed(3)}, bound ${lo[k].toFixed(3)}..${hi[k].toFixed(3)}`);
            // a bound, but not a useless one: within the joints' reach of the mesh
            if (hi[k] - lo[k] > (drawn.max[k] - drawn.min[k]) + 2 * 2.6) throw new Error(`pose ${[rx, x, rz, y]}: axis ${k} bound ${(hi[k] - lo[k]).toFixed(2)} for a mesh of ${(drawn.max[k] - drawn.min[k]).toFixed(2)}`);
        }
    }
    const b0 = on.animator.getJointObject('b0')!, b1 = on.animator.getJointObject('b1')!;
    b0.rotationX = 0; b0.x = 0; b0.y = 0; b1.rotationZ = 0;
})

await test('with GPU culling the skinned mesh has a draw slot and is culled while out of view', async () => {
    await settle(on.engine, 6);
    const cmd = await command(on);
    if (!cmd) throw new Error('the skinned mesh has no slot');
    expect(cmd[0]).tobe(on.renderer.geometry.subGeometries[0].lodLevels[0].indexCount);
    // In the bind pose the strip stands at the origin, which this camera does not see.
    expect(cmd[1]).tobe(0);
    const d = compareGrids(await off.shot(), await on.shot());
    if (d.max > 0.02) throw new Error(`differs while out of view: max ${d.max.toFixed(4)}`);
})

await test('when its joints carry it into view it is drawn there, though its object never moved', async () => {
    const empty = await off.shot();
    for (const run of [off, on]) {
        run.animator.getJointObject('b0')!.x = 12;
        run.animator.getJointObject('b1')!.rotationZ = 50;
    }
    const a = await off.shot(), b = await on.shot();
    if (compareGrids(empty, a).max < 0.1) throw new Error('the posed strip does not show without culling');
    const d = compareGrids(a, b);
    if (d.max > 0.02) throw new Error(`differs from the picture without culling: max ${d.max.toFixed(4)} at ${d.worstCell}`);
    expect((await command(on))![1]).tobe(1);
    expect(on.renderer.object3D.x).tobe(0);
    if (on.errors.length) throw new Error(`${on.errors.length} GPU errors, first: ${on.errors[0]}`);
})

await test('an animated pose keeps it drawn, and leaving the view culls it again', async () => {
    for (let step = 0; step < 6; step++) {
        for (const run of [off, on]) run.animator.getJointObject('b1')!.rotationZ = -60 + step * 30;
        const d = compareGrids(await off.shot(), await on.shot());
        if (d.max > 0.02) throw new Error(`step ${step}: differs, max ${d.max.toFixed(4)}`);
    }
    for (const run of [off, on]) run.animator.getJointObject('b0')!.x = -40;
    await settle(on.engine, 6);
    expect((await command(on))![1]).tobe(0);
    const d = compareGrids(await off.shot(), await on.shot());
    if (d.max > 0.02) throw new Error(`differs after leaving the view: max ${d.max.toFixed(4)}`);
})

off?.engine.dispose();
on?.engine.dispose();
setTimeout(end, 500)
