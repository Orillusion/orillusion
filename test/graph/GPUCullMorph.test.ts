import { test, expect, end } from '../util'
import {
    BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, GeometryBase, GPUCullPass, GPUCullSystem, LitMaterial, MeshDeformer, MeshRenderer, Object3D, Scene3D,
    Vector3, VertexAttributeName, View3D,
} from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// A mesh with morph targets is drawn where its influences put it, which can be outside its
// geometry's bound. With GPU culling it keeps a world-space box grown by as much as the
// current influences can move a vertex, and is culled by that.

/** A strip 1 wide and 4 tall at the origin. Target 0 carries it 12 to the right and widens it; target 1 lifts it. */
function morphStrip(): GeometryBase {
    const nx = 4, ny = 16, vx = nx + 1, vy = ny + 1, n = vx * vy;
    const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), uv = new Float32Array(n * 2), vIndex = new Float32Array(n);
    const right = new Float32Array(n * 3), up = new Float32Array(n * 3);
    for (let j = 0; j < vy; j++) for (let i = 0; i < vx; i++) {
        const v = j * vx + i;
        pos.set([-0.5 + i / nx, 4 * j / ny, 0], v * 3);
        nrm.set([0, 0, 1], v * 3);
        uv.set([i / nx, j / ny], v * 2);
        vIndex[v] = v;
        right.set([12 + (i / nx - 0.5), 0, 0], v * 3);
        up.set([0, 3 * j / ny, 0], v * 3);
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
    geo.setAttribute(VertexAttributeName.vIndex, vIndex);
    geo.setAttribute('a_morphPositions_0', right);
    geo.setAttribute('a_morphPositions_1', up);
    geo.morphTargetsRelative = true;
    geo.morphTargetDictionary = { right: 0, up: 1 };
    geo.setIndices(idx);
    geo.addSubGeometry({ indexStart: 0, indexCount: idx.length, vertexStart: 0, vertexCount: n, firstStart: 0, index: 0, topology: 0 });
    return geo;
}

interface Run { engine: Engine3D; view: View3D; renderer: MeshRenderer; errors: string[]; shot(): Promise<Baseline> }

/** The camera looks at x = 12; the origin, where the strip stands unmorphed, is out of its view. */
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

    const strip = new Object3D();
    const renderer = strip.addComponent(MeshRenderer);
    renderer.geometry = morphStrip();
    const material = new LitMaterial(engine.context3D);
    material.baseColor = new Color(0.9, 0.5, 0.2, 1); material.cullMode = 'none';
    renderer.material = material;
    scene.addChild(strip);

    engine.startRenderView(view);
    await settle(engine, 10);
    return { engine, view, renderer, errors, shot: async () => { await settle(engine, 8); return captureGrid(engine, view, 32, 18); } };
}

async function instancesDrawn(run: Run): Promise<number> {
    const system: GPUCullSystem = ((run.engine.getRenderJob(run.view) as any).graph.getPass('GPUCullPass') as GPUCullPass).system;
    const slot = system.getSlot(run.renderer);
    if (slot < 0) throw new Error('the morphed mesh has no slot');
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

/** The box the cull keeps has to hold every vertex as the GPU draws it (from the CPU deformer). */
function checkBound(renderer: MeshRenderer, what: string): void {
    const box = renderer._cullWorldBound;
    if (!box) throw new Error(`${what}: no cull bound`);
    const deformed = MeshDeformer.deform(renderer);
    // Nothing to deform at rest: the geometry as it is.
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
    }
}

// One engine at a time: the morph buffers bind to the only engine alive.
let on: Run, empty: Baseline, morphed: Baseline;
await test('a morphed mesh renders with and without GPU culling', async () => {
    const off = await build(false);
    empty = await off.shot();
    off.renderer.setMorphInfluence('right', 1);
    morphed = await off.shot();
    off.engine.dispose();
    if (off.errors.length) throw new Error(off.errors[0]);
    if (compareGrids(empty, morphed).max < 0.1) throw new Error('the morphed strip does not show without culling');
    on = await build(true);
    if (on.errors.length) throw new Error(on.errors[0]);
})

await test('unmorphed and out of view, it is culled', async () => {
    expect(await instancesDrawn(on)).tobe(0);
    checkBound(on.renderer, 'at rest');
    const d = compareGrids(empty, await on.shot());
    if (d.max > 0.02) throw new Error(`differs while out of view: max ${d.max.toFixed(4)}`);
})

await test('a morph target that carries it into view gets it drawn, though its object never moved', async () => {
    on.renderer.setMorphInfluence('right', 1);
    const d = compareGrids(morphed, await on.shot());
    if (d.max > 0.02) throw new Error(`differs when morphed into view: max ${d.max.toFixed(4)} at ${d.worstCell}`);
    expect(await instancesDrawn(on)).tobe(1);
    checkBound(on.renderer, 'right = 1');
})

await test('the bound holds the mesh at any influences, and under a moved object', async () => {
    const strip = on.renderer.object3D;
    for (const [right, up, x, ry, scale] of [[0.5, 1, 0, 0, 1], [-0.5, 0.3, 0, 0, 1], [1, -1, 3, 40, 1], [0.25, 2, -2, 110, 1.7]]) {
        on.renderer.setMorphInfluence('right', right);
        on.renderer.setMorphInfluence('up', up);
        strip.x = x; strip.rotationY = ry; strip.scaleX = strip.scaleY = strip.scaleZ = scale;
        await settle(on.engine, 3);
        checkBound(on.renderer, `right ${right}, up ${up}, x ${x}, ry ${ry}, scale ${scale}`);
    }
    strip.x = 0; strip.rotationY = 0; strip.scaleX = strip.scaleY = strip.scaleZ = 1;
})

await test('back at rest it is culled again, and nothing raised a GPU error', async () => {
    on.renderer.setMorphInfluence('right', 0); on.renderer.setMorphInfluence('up', 0);
    const d = compareGrids(empty, await on.shot());
    if (d.max > 0.02) throw new Error(`differs at rest: max ${d.max.toFixed(4)}`);
    expect(await instancesDrawn(on)).tobe(0);
    if (on.errors.length) throw new Error(`${on.errors.length} GPU errors, first: ${on.errors[0]}`);
    on.engine.dispose();
})

setTimeout(end, 500)
