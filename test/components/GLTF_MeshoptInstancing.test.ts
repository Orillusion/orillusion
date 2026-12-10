import { test, expect, end, readRegionRGBA16F } from '../util'
import {
    BoundingBox, BoxGeometry, CameraUtil, DirectLight, LitMaterial, EXT_mesh_gpu_instancing, EXT_meshopt_compression, InstanceDrawComponent, MaterialVariants, MeshRenderer, MotionBlurPost, Object3D, PassType, PostProcessingComponent, RTResourceMap, Scene3D, Time, Vector3, View3D,
} from '@orillusion/core';
import { MeshoptEncoder } from '@orillusion/meshopt/meshopt_encoder.module';
import { buildInstancingDemoGLB, buildMeshoptDemoGLB, sphereData } from '@samples/utils/MeshoptGLBBuilder';
import { captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

EXT_meshopt_compression.decoderPath = '/packages/meshopt/meshopt_decoder.js';
await MeshoptEncoder.ready;

const engine = await createVisualEngine();
const scene = new Scene3D();
const view = new View3D();
view.scene = scene;
view.camera = CameraUtil.createCamera3DObject(scene, 'camera');
view.camera.perspective(50, 320 / 180, 0.1, 100);
view.camera.lookAt(new Vector3(0, 0, 11), new Vector3(0, 0, 0));
{
    const o = new Object3D();
    o.rotationX = 35; o.rotationY = 150;
    const light = o.addComponent(DirectLight);
    light.intensity = 4; light.castShadow = false;
    scene.addChild(o);
}
engine.startRenderView(view);

const loadBlob = async (blob: Blob) => engine.res.loadGltf(URL.createObjectURL(blob));
const bytesOf = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>) => {
    if (a.length !== b.length) return Infinity;
    let m = 0;
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
    return m;
};
/** Like expect(value < limit), but a failure reports the numbers. */
const under = (value: number, limit: number, what: string) => {
    if (!(value < limit)) throw new Error(`${what}: ${value} is not below ${limit}`);
};
const over = (value: number, limit: number, what: string) => {
    if (!(value > limit)) throw new Error(`${what}: ${value} is not above ${limit}`);
};
const allEqual = (a: ArrayLike<number>, b: ArrayLike<number>) => maxDiff(a, b) === 0;
/** The triangle codec keeps triangle order and winding but may rotate a triangle's three indices. */
const sameTriangles = (a: ArrayLike<number>, b: ArrayLike<number>) => {
    if (a.length !== b.length || a.length % 3) return false;
    for (let t = 0; t < a.length; t += 3) {
        let ok = false;
        for (let r = 0; r < 3 && !ok; r++) ok = a[t] === b[t + r] && a[t + 1] === b[t + (r + 1) % 3] && a[t + 2] === b[t + (r + 2) % 3];
        if (!ok) return false;
    }
    return true;
};
const attr = (mr: MeshRenderer, name: string) => mr.geometry.getAttribute(name).data as ArrayLike<number>;
const rendererOf = (root: Object3D, nodeName: string) => {
    const node = root.getChildByName(nodeName) as Object3D;
    return node.getComponentsInChild(MeshRenderer)[0];
};

const shot = async () => {
    await settle(engine, 10);
    return captureGrid(engine, view, 32, 18);
};
/**
 * Show `root` alone, render, capture, and take it out of the scene again.
 * Each root is shown once: an object taken out of the scene and added back is not drawn again.
 */
async function capture(root: Object3D) {
    scene.addChild(root);
    const grid = await shot();
    scene.removeChild(root);
    await settle(engine, 2);
    return grid;
}
const contentOf = (grid: { grid: number[] }) => Math.max(...grid.grid) - Math.min(...grid.grid);

// ---- the decoder on its own ---------------------------------------------------

await test('decode ATTRIBUTES: byte-exact round trip', async () => {
    const count = 500, stride = 16;
    const src = new Uint8Array(count * stride);
    for (let i = 0; i < src.length; i++) src[i] = (i * 31 + (i >> 3) * 7) & 0xff;
    const out = await EXT_meshopt_compression.decode(MeshoptEncoder.encodeGltfBuffer(src, count, stride, 'ATTRIBUTES'), count, stride, 'ATTRIBUTES');
    expect(out.byteLength).tobe(count * stride);
    expect(allEqual(new Uint8Array(out), src)).tobe(true);
})

await test('decode TRIANGLES (uint16 and uint32) and INDICES: indices survive', async () => {
    const s = sphereData(1, 20);
    const idx16 = new Uint16Array(s.indices);
    const tri16 = new Uint16Array(await EXT_meshopt_compression.decode(MeshoptEncoder.encodeGltfBuffer(bytesOf(idx16), idx16.length, 2, 'TRIANGLES'), idx16.length, 2, 'TRIANGLES'));
    expect(sameTriangles(tri16, idx16)).tobe(true);
    const tri32 = new Uint32Array(await EXT_meshopt_compression.decode(MeshoptEncoder.encodeGltfBuffer(bytesOf(s.indices), s.indices.length, 4, 'TRIANGLES'), s.indices.length, 4, 'TRIANGLES'));
    expect(sameTriangles(tri32, s.indices)).tobe(true);
    // an index sequence is reproduced element for element, whatever its length
    const seq = s.indices.slice(0, 1000);
    const out = new Uint32Array(await EXT_meshopt_compression.decode(MeshoptEncoder.encodeGltfBuffer(bytesOf(seq), seq.length, 4, 'INDICES'), seq.length, 4, 'INDICES'));
    expect(allEqual(out, seq)).tobe(true);
})

await test('decode filters: OCTAHEDRAL, QUATERNION and EXPONENTIAL restore the values within their precision', async () => {
    const s = sphereData(1, 16), n = s.normal.length / 3;

    // unit normals → int8 xyz
    const normal4 = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) normal4.set(s.normal.subarray(i * 3, i * 3 + 3), i * 4);
    const oct = new Int8Array(await EXT_meshopt_compression.decode(
        MeshoptEncoder.encodeGltfBuffer(MeshoptEncoder.encodeFilterOct(normal4, n, 4, 8), n, 4, 'ATTRIBUTES'), n, 4, 'ATTRIBUTES', 'OCTAHEDRAL'));
    let octErr = 0;
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) octErr = Math.max(octErr, Math.abs(oct[i * 4 + k] / 127 - s.normal[i * 3 + k]));
    under(octErr, 0.03, 'octahedral max error');

    // unit quaternions → int16 xyzw (q and −q are the same rotation)
    const q = new Float32Array(200 * 4);
    for (let i = 0; i < 200; i++) {
        const a = i * 0.61, b = i * 0.23, half = i * 0.17;
        const ax = [Math.cos(a) * Math.cos(b), Math.sin(b), Math.sin(a) * Math.cos(b)];
        q.set([ax[0] * Math.sin(half), ax[1] * Math.sin(half), ax[2] * Math.sin(half), Math.cos(half)], i * 4);
    }
    const quat = new Int16Array(await EXT_meshopt_compression.decode(
        MeshoptEncoder.encodeGltfBuffer(MeshoptEncoder.encodeFilterQuat(q, 200, 8, 12), 200, 8, 'ATTRIBUTES'), 200, 8, 'ATTRIBUTES', 'QUATERNION'));
    let quatErr = 0;
    for (let i = 0; i < 200; i++) {
        let dot = 0;
        for (let k = 0; k < 4; k++) dot += (quat[i * 4 + k] / 32767) * q[i * 4 + k];
        const len = Math.hypot(quat[i * 4], quat[i * 4 + 1], quat[i * 4 + 2], quat[i * 4 + 3]) / 32767;
        under(Math.abs(len - 1), 0.01, 'decoded quaternion length error');
        quatErr = Math.max(quatErr, 1 - Math.abs(dot) / len);
    }
    under(quatErr, 1e-5, 'quaternion max (1 - |dot|)');

    // floats with a 15 bit mantissa
    const exp = new Float32Array(await EXT_meshopt_compression.decode(
        MeshoptEncoder.encodeGltfBuffer(MeshoptEncoder.encodeFilterExp(s.position, n, 12, 15), n, 12, 'ATTRIBUTES'), n, 12, 'ATTRIBUTES', 'EXPONENTIAL'));
    const expErr = maxDiff(exp, s.position);
    under(expErr, 1e-4, 'exponential max error');
})

await test('decode rejects corrupt data instead of hanging', async () => {
    let message = '';
    try {
        await EXT_meshopt_compression.decode(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 10, 12, 'ATTRIBUTES');
    } catch (e) {
        message = String(e.message);
    }
    expect(message.includes('EXT_meshopt_compression')).tobe(true);
})

// ---- compressed .glb against the plain one -----------------------------------

const plainInfo = await buildMeshoptDemoGLB(false);
const packedInfo = await buildMeshoptDemoGLB(true);
const plainRoot = await loadBlob(plainInfo.blob);
const packedRoot = await loadBlob(packedInfo.blob);

await test('meshopt .glb: the fallback buffer is never read and the file is smaller', async () => {
    const boxMr = rendererOf(packedRoot, 'LosslessBox'), sphereMr = rendererOf(packedRoot, 'FilteredSphere');
    expect(!!boxMr && !!sphereMr).tobe(true);
    under(packedInfo.binBytes, plainInfo.binBytes * 0.5, 'compressed binary chunk bytes');
})

await test('meshopt .glb: lossless mesh is identical to the uncompressed one, element for element', async () => {
    const a = rendererOf(plainRoot, 'LosslessBox'), b = rendererOf(packedRoot, 'LosslessBox');
    for (const name of ['position', 'normal', 'uv']) {
        expect(attr(b, name).length > 0).tobe(true);
        expect(allEqual(attr(a, name), attr(b, name))).tobe(true);
    }
    expect(allEqual(attr(a, 'indices'), attr(b, 'indices'))).tobe(true);
    // and both are what was written
    expect(allEqual(attr(b, 'position'), packedInfo.box.position)).tobe(true);
    expect(allEqual(attr(b, 'normal'), packedInfo.box.normal)).tobe(true);
    expect(allEqual(attr(b, 'indices'), packedInfo.box.indices)).tobe(true);
})

await test('meshopt .glb: filtered mesh matches the uncompressed one within the filter precision', async () => {
    const a = rendererOf(plainRoot, 'FilteredSphere'), b = rendererOf(packedRoot, 'FilteredSphere');
    expect(attr(b, 'position').length).tobe(packedInfo.sphere.position.length);
    expect(attr(b, 'position') instanceof Float32Array && attr(b, 'normal') instanceof Float32Array && attr(b, 'uv') instanceof Float32Array).tobe(true);
    const dp = maxDiff(attr(a, 'position'), attr(b, 'position')), dn = maxDiff(attr(a, 'normal'), attr(b, 'normal')), du = maxDiff(attr(a, 'uv'), attr(b, 'uv'));
    under(dp, 1e-4, 'position diff (EXPONENTIAL, 15 bit)');
    under(dn, 0.03, 'normal diff (OCTAHEDRAL, 8 bit)');
    under(du, 1e-5, 'uv diff (uint16 normalized)');
    expect(sameTriangles(attr(a, 'indices'), attr(b, 'indices'))).tobe(true);
})

await test('meshopt .glb renders like the uncompressed one', async () => {
    const a = await capture(plainRoot), b = await capture(packedRoot);
    const empty = await captureGrid(engine, view, 32, 18);
    const d = compareGrids(a, b);
    over(contentOf(a), 0.1, 'contrast of the rendered model');                      // something was drawn
    over(compareGrids(a, empty).max, 0.1, 'difference to the empty scene');         // and it went away with the model
    under(d.max, 0.02, 'render difference compressed vs plain');
})

// ---- EXT_mesh_gpu_instancing ------------------------------------------------------

/** Column-major 4x4 helpers, independent of the engine's math. */
const mul = (a: number[], b: number[]) => {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return o;
};
const trs = (t: ArrayLike<number>, q: ArrayLike<number>, s: ArrayLike<number>) => {
    const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
    return [
        (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
        2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
        2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
        t[0], t[1], t[2], 1,
    ];
};

const instInfo = await buildInstancingDemoGLB({ instanced: true });
const flatInfo = await buildInstancingDemoGLB({ instanced: false });
const instRoot = await loadBlob(instInfo.blob);
const flatRoot = await loadBlob(flatInfo.blob);

await test('instancing: one holder with count × primitives instances sharing geometry and material', async () => {
    const node = instRoot.getChildByName('Totems') as Object3D;
    const holder = node.getChildByName('Totems' + EXT_mesh_gpu_instancing.HOLDER_SUFFIX) as Object3D;
    expect(!!holder).tobe(true);
    expect(node.entityChildren.length).tobe(1);                              // the primitives moved into the holder
    expect(!!holder.getComponent(InstanceDrawComponent)).tobe(true);
    const mrs = holder.getComponentsInChild(MeshRenderer);
    expect(mrs.length).tobe(instInfo.count * instInfo.primitives);
    expect(holder.entityChildren.length).tobe(instInfo.count * instInfo.primitives);
    expect(new Set(mrs.map(m => m.geometry)).size).tobe(instInfo.primitives);
    expect(new Set(mrs.map(m => m.material)).size).tobe(instInfo.primitives);
    // plus the plain node that uses the same mesh
    const single = (instRoot.getChildByName('Single') as Object3D).getComponentsInChild(MeshRenderer);
    expect(single.length).tobe(instInfo.primitives);
    expect(instRoot.getComponentsInChild(MeshRenderer).length).tobe(mrs.length + single.length);
    // same geometry, but the instances draw with their own copy of the material
    expect(single.every(m => mrs.some(i => i.geometry === m.geometry))).tobe(true);
    expect(single.some(m => mrs.some(i => i.material === m.material))).tobe(false);
})

await test('instancing: every instance has the world matrix node × T × R × S', async () => {
    scene.addChild(instRoot);
    await settle(engine, 5);
    const holder = (instRoot.getChildByName('Totems') as Object3D).getChildByName('Totems' + EXT_mesh_gpu_instancing.HOLDER_SUFFIX) as Object3D;
    const nodeMatrix = trs(instInfo.nodeTranslation, instInfo.nodeRotation, [1, 1, 1]);
    let worst = 0;
    for (let p = 0; p < instInfo.primitives; p++) {
        for (let i = 0; i < instInfo.count; i++) {
            const child = holder.entityChildren[p * instInfo.count + i] as Object3D;
            const expected = mul(nodeMatrix, trs(instInfo.translation.subarray(i * 3), instInfo.rotation.subarray(i * 4), instInfo.scale.subarray(i * 3)));
            worst = Math.max(worst, maxDiff(Array.from(child.transform.worldMatrix.rawData), expected));
        }
    }
    under(worst, 1e-4, 'max world matrix error');

    // drawn as one instanced group per primitive, the instances themselves are not drawn one by one
    const groups: Map<string, MeshRenderer[]> = (holder.getComponent(InstanceDrawComponent) as any)._keyRenderGroup;
    expect(groups.size).tobe(instInfo.primitives);
    groups.forEach(list => expect(list.length).tobe(instInfo.count));
    expect(holder.getComponentsInChild(MeshRenderer).every(m => m.enable === false)).tobe(true);

    // the holder has no geometry of its own; its bound has to enclose every instance or the group is culled wrongly
    const bound = holder.bound as BoundingBox;
    for (const child of holder.entityChildren as Object3D[]) {
        const m = child.transform.worldMatrix.rawData;
        for (let k = 0; k < 3; k++) {
            under(bound.min.toArray()[k], m[12 + k], 'holder bound min');
            over(bound.max.toArray()[k], m[12 + k], 'holder bound max');
        }
    }
})

await test('instancing renders like one node per instance, also when the node origin is off screen', async () => {
    // instRoot is still in the scene from the previous test
    const side = async () => {
        view.camera.lookAt(new Vector3(4.5, 0, 4), new Vector3(4.5, 0, 0));       // the node origin is left of the view
        const grid = await shot();
        view.camera.lookAt(new Vector3(0, 0, 11), new Vector3(0, 0, 0));
        return grid;
    };
    const instFront = await shot(), instSide = await side();
    scene.removeChild(instRoot);
    await settle(engine, 2);
    const empty = await captureGrid(engine, view, 32, 18);
    scene.addChild(flatRoot);
    const flatFront = await shot(), flatSide = await side();
    scene.removeChild(flatRoot);

    over(contentOf(instFront), 0.1, 'contrast of the instanced render');
    over(compareGrids(instFront, empty).max, 0.1, 'difference to the empty scene');
    over(contentOf(flatSide), 0.1, 'contrast of the side view');
    over(compareGrids(flatFront, flatSide).max, 0.1, 'difference between the two views');
    under(compareGrids(flatFront, instFront).max, 0.02, 'render difference instanced vs one node per instance');
    under(compareGrids(flatSide, instSide).max, 0.02, 'render difference in the side view');
})

await test('instancing + meshopt: ROTATION stored as filtered int16 quaternions', async () => {
    const info = await buildInstancingDemoGLB({ instanced: true, meshopt: true });
    const root = await loadBlob(info.blob);
    const holder = (root.getChildByName('Totems') as Object3D).getChildByName('Totems' + EXT_mesh_gpu_instancing.HOLDER_SUFFIX) as Object3D;
    expect(holder.entityChildren.length).tobe(info.count * info.primitives);
    let worstQ = 0, worstT = 0, worstS = 0;
    for (let i = 0; i < info.count; i++) {
        const t = (holder.entityChildren[i] as Object3D).transform, q = t.localRotQuat;
        const dot = q.x * info.rotation[i * 4] + q.y * info.rotation[i * 4 + 1] + q.z * info.rotation[i * 4 + 2] + q.w * info.rotation[i * 4 + 3];
        worstQ = Math.max(worstQ, 1 - Math.abs(dot));
        worstT = Math.max(worstT, maxDiff([t.x, t.y, t.z], info.translation.subarray(i * 3, i * 3 + 3)));
        worstS = Math.max(worstS, maxDiff([t.scaleX, t.scaleY, t.scaleZ], info.scale.subarray(i * 3, i * 3 + 3)));
    }
    under(worstQ, 1e-5, 'rotation max (1 - |dot|)');
    under(worstT, 1e-6, 'translation error');
    under(worstS, 1e-6, 'scale error');
})

await test('instancing + KHR_materials_variants: a variant switches the material of every instance', async () => {
    const load = async (instanced: boolean) => loadBlob((await buildInstancingDemoGLB({ instanced, variants: true })).blob);
    const shots = async (root: Object3D) => {
        scene.addChild(root);
        const variants = root.getComponent(MaterialVariants);
        expect(variants.variantNames.join()).tobe('green');
        const authored = await shot();
        expect(variants.selectVariant('green')).tobe(true);
        const green = await shot();
        variants.selectVariant(null);
        const restored = await shot();
        scene.removeChild(root);
        await settle(engine, 2);
        return { authored, green, restored };
    };
    const flat = await shots(await load(false));
    const instRoot = await load(true);
    const single = rendererOf(instRoot, 'Single');
    const inst = await shots(instRoot);
    over(compareGrids(flat.authored, flat.green).max, 0.1, 'difference the variant makes');
    under(compareGrids(flat.authored, inst.authored).max, 0.03, 'authored materials, instanced vs one node per instance');
    under(compareGrids(flat.green, inst.green).max, 0.03, 'variant "green", instanced vs one node per instance');
    under(compareGrids(flat.restored, inst.restored).max, 0.03, 'back to the authored materials, instanced vs one node per instance');
    under(compareGrids(inst.authored, inst.restored).max, 0.01, 'authored vs restored');
    // The instances switch between copies; the plain node keeps a material that is not drawn instanced.
    expect(single.material.getPass(PassType.COLOR)[0].defineValue['USE_INSTANCEDRAW']).tobe(undefined);
})

engine.dispose();          // the next test brings its own engine, with shadows

await test('instancing: shadows and the depth prepass use the instance transforms', async () => {
    // Directional shadows on a floor behind the grid; the z-prepass is on by default.
    const shadowEngine = await createVisualEngine({ shadow: { enable: true, shadowBound: 40, shadowSize: 1024 } });
    try {
        const shadowScene = new Scene3D();
        const shadowView = new View3D();
        shadowView.scene = shadowScene;
        shadowView.camera = CameraUtil.createCamera3DObject(shadowScene, 'camera');
        shadowView.camera.perspective(50, 320 / 180, 0.1, 100);
        shadowView.camera.lookAt(new Vector3(0, 3, 12), new Vector3(0, 0, 0));
        const lightObj = new Object3D();
        lightObj.rotationX = 40; lightObj.rotationY = 150;
        const light = lightObj.addComponent(DirectLight);
        light.intensity = 4; light.castShadow = true;
        shadowScene.addChild(lightObj);
        const floor = new Object3D();
        const fm = floor.addComponent(MeshRenderer);
        fm.geometry = new BoxGeometry(60, 0.2, 60);
        fm.material = new LitMaterial();
        fm.castShadow = false;
        floor.y = -3.2;
        shadowScene.addChild(floor);
        shadowEngine.startRenderView(shadowView);
        const shadowShot = async (root: Object3D | null) => {
            if (root) shadowScene.addChild(root);
            await settle(shadowEngine, 30);
            const grid = await captureGrid(shadowEngine, shadowView, 32, 18);
            if (root) shadowScene.removeChild(root);
            await settle(shadowEngine, 2);
            return grid;
        };
        const load = async (instanced: boolean) => shadowEngine.res.loadGltf(URL.createObjectURL((await buildInstancingDemoGLB({ instanced })).blob));
        const bare = await shadowShot(null);
        const flat = await shadowShot(await load(false));
        const inst = await shadowShot(await load(true));
        over(compareGrids(bare, flat).max, 0.1, 'difference the models make');
        // Compared cell by cell: a shadow or a depth footprint in the wrong place shows up as
        // a large difference somewhere, wherever it lands.
        under(compareGrids(flat, inst).max, 0.03, 'render difference instanced vs one node per instance, with shadows');
        under(compareGrids(flat, inst).mean, 0.003, 'mean render difference, with shadows');
    } finally {
        shadowEngine.dispose();
    }
})

await test('instancing: every instance has its own motion vector', async () => {
    const mvEngine = await createVisualEngine({ render: { objectMotionVectors: true } });
    let driving = true;
    try {
        const mvScene = new Scene3D();
        const mvView = new View3D();
        mvView.scene = mvScene;
        mvView.camera = CameraUtil.createCamera3DObject(mvScene, 'camera');
        mvView.camera.perspective(50, 320 / 180, 0.1, 100);
        mvView.camera.lookAt(new Vector3(0, 0, 11), new Vector3(0, 0, 0));
        mvEngine.startRenderView(mvView);
        // Something has to ask for the velocity texture.
        mvScene.addComponent(PostProcessingComponent).addPost(MotionBlurPost).intensity = 0;

        // The model slides left and right, one step per rendered frame.
        let root: Object3D | null = null, frame = 0, lastFrame = -1;
        const step = 0.08;
        const drive = () => {
            if (!driving) return;
            if (root && Time.frame !== lastFrame) {
                lastFrame = Time.frame;
                root.x += (Math.floor(frame++ / 16) % 2 === 0 ? 1 : -1) * step;
            }
            requestAnimationFrame(drive);
        };
        requestAnimationFrame(drive);

        /** Pixels an object wrote its velocity to, and their mean |velocity.x| in uv units; the fastest of a few frames. */
        const measure = async (instanced: boolean) => {
            root = await mvEngine.res.loadGltf(URL.createObjectURL((await buildInstancingDemoGLB({ instanced })).blob));
            mvScene.addChild(root);
            await settle(mvEngine, 12);
            let best = { pixels: 0, speed: 0 };
            for (let i = 0; i < 6; i++) {
                const texture = RTResourceMap.getTexture(mvEngine.context3D, '_MotionVector').getGPUTexture();
                const rows = await readRegionRGBA16F(mvEngine.context3D.device, texture, 0, 0, texture.width, texture.height);
                let pixels = 0, sum = 0;
                for (const row of rows) for (const p of row) if (p[2] > 0.5) { pixels++; sum += Math.abs(p[0]); }
                const speed = pixels ? sum / pixels : 0;
                if (speed > best.speed) best = { pixels, speed };
                await settle(mvEngine, 3);
            }
            mvScene.removeChild(root);
            root = null;
            await settle(mvEngine, 2);
            return best;
        };
        const flat = await measure(false);
        const inst = await measure(true);
        over(flat.pixels, 1000, 'pixels covered by the one-node-per-instance model');
        over(flat.speed, 0.002, 'screen speed of the one-node-per-instance model');
        under(Math.abs(inst.pixels - flat.pixels) / flat.pixels, 0.1, `pixels with an object velocity, instanced ${inst.pixels} vs ${flat.pixels}: relative difference`);
        under(Math.abs(inst.speed - flat.speed) / flat.speed, 0.1, `mean screen speed, instanced ${inst.speed} vs ${flat.speed}: relative difference`);
    } finally {
        driving = false;
        mvEngine.dispose();
    }
})

EXT_meshopt_compression.dispose();
setTimeout(end, 500)
