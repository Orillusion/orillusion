import { test, expect, end } from '../util'
import { CameraUtil, Color, DirectLight, Engine3D, LitMaterial, Matrix4, MeshRenderer, Object3D, PlaneGeometry, Scene3D, UnLitMaterial, Vector3, View3D } from '@orillusion/core';
import { ClusterBuilder, ClusterMesh, ClusterRenderer, CLUSTER_STRIDE } from '@orillusion/cluster';
import { Baseline, captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// Cluster level of detail: a mesh cut into clusters with coarser levels above them, and a
// renderer that picks, per instance and per cluster, what each camera draws.

/** A bumpy torus around the y axis, with a seam of doubled vertices. */
function torus(nu: number, nv: number) {
    const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
    for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) {
        const u = (i % nu) / nu * Math.PI * 2, v = (j % nv) / nv * Math.PI * 2;
        const r = 0.4 * (1 + 0.05 * Math.sin(u * 13) * Math.cos(v * 7));
        positions.push((1 + r * Math.cos(v)) * Math.cos(u), r * Math.sin(v), (1 + r * Math.cos(v)) * Math.sin(u));
        normals.push(Math.cos(v) * Math.cos(u), Math.sin(v), Math.cos(v) * Math.sin(u));
        uvs.push(i / nu, j / nv);
    }
    for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
        const a = i * (nv + 1) + j, b = a + nv + 1;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
    }
    return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices) };
}

const mesh = ClusterBuilder.build(torus(192, 96));

/** Edges of the picked clusters that are not shared by exactly two triangles. */
function openEdges(m: ClusterMesh, eye: number[], threshold: number): { open: number, triangles: number } {
    const f = m.clusters, u = new Uint32Array(f.buffer, f.byteOffset, f.length);
    const ids = new Map<string, number>(), place = new Uint32Array(m.vertexCount);
    for (let v = 0; v < m.vertexCount; v++) {
        const key = `${m.vertices[v * 8]},${m.vertices[v * 8 + 1]},${m.vertices[v * 8 + 2]}`;
        if (!ids.has(key)) ids.set(key, ids.size);
        place[v] = ids.get(key)!;
    }
    const seen = (o: number, error: number) => error >= 1e29 ? Infinity
        : error / Math.max(Math.hypot(f[o] - eye[0], f[o + 1] - eye[1], f[o + 2] - eye[2]) - f[o + 3], 0.01);
    const edges = new Map<number, number>();
    let triangles = 0;
    for (let c = 0; c < m.clusterCount; c++) {
        const o = c * CLUSTER_STRIDE;
        if (!(seen(o + 4, f[o + 12]) <= threshold && seen(o + 8, f[o + 13]) > threshold)) continue;
        triangles += u[o + 15];
        for (let i = 0; i < u[o + 15] * 3; i += 3) for (let e = 0; e < 3; e++) {
            const a = place[m.indices[u[o + 14] + i + e]], b = place[m.indices[u[o + 14] + i + (e + 1) % 3]];
            const key = a < b ? a * 4194304 + b : b * 4194304 + a;
            edges.set(key, (edges.get(key) ?? 0) + 1);
        }
    }
    let open = 0;
    for (const n of edges.values()) if (n !== 2) open++;
    return { open, triangles };
}

await test('the builder keeps the original and adds coarser levels down to a handful of clusters', async () => {
    expect(mesh.triangleCount).tobe(192 * 96 * 2);
    if (mesh.levels < 4) throw new Error(`expected several levels, got ${mesh.levels}`);
    // every level together is about twice the original
    if (mesh.storedTriangles < mesh.triangleCount * 1.5 || mesh.storedTriangles > mesh.triangleCount * 2.5) throw new Error(`stored ${mesh.storedTriangles} of ${mesh.triangleCount}`);
    const f = mesh.clusters;
    for (let c = 1; c < mesh.clusterCount; c++) if (f[c * CLUSTER_STRIDE + 13] > f[(c - 1) * CLUSTER_STRIDE + 13]) throw new Error('clusters are not ordered by the error of their replacement');
    const far = openEdges(mesh, [500, 0, 0], 0.01);
    if (far.triangles > mesh.maxTriangles * 2) throw new Error(`from far away ${far.triangles} triangles are left`);
})

await test('whatever the distance, the picked clusters close the surface', async () => {
    let last = Infinity;
    for (const eye of [[1.5, 0.2, 0], [3, 1, 2], [10, 0, 0], [40, 5, 3], [300, 0, 0]]) {
        const cut = openEdges(mesh, eye, 0.004);
        if (cut.open) throw new Error(`${cut.open} open edges seen from ${eye}`);
        if (cut.triangles > last) throw new Error(`more triangles from further away: ${cut.triangles} after ${last}`);
        last = cut.triangles;
    }
})

await test('a mesh survives being written and read', async () => {
    const back = await ClusterMesh.parse(await mesh.serialize());
    expect(back.clusterCount).tobe(mesh.clusterCount);
    expect(back.indices.length).tobe(mesh.indices.length);
    expect(back.maxTriangles).tobe(mesh.maxTriangles);
    expect(back.clusters[13]).tobe(mesh.clusters[13]);
    expect(back.sphere[3]).tobe(mesh.sphere[3]);
})

const engine: Engine3D = await createVisualEngine({});
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 400).replace(/[=?&;]/g, ' ')));
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 2000);
camera.lookAt(new Vector3(0, 3, 3), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;

const lightObject = new Object3D();
lightObject.rotationX = 60;
const light = lightObject.addComponent(DirectLight);
light.intensity = 3;
scene.addChild(lightObject);

const object = new Object3D();
const renderer = object.addComponent(ClusterRenderer);
renderer.clusterMesh = mesh;
const red = new UnLitMaterial();
red.baseColor = new Color(1, 0, 0, 1);
renderer.material = red;
scene.addChild(object);
engine.startRenderView(view);
await settle(engine, 10);

const shot = async (): Promise<Baseline> => { await settle(engine, 6); return captureGrid(engine, view, 16, 9); };
const cell = (b: Baseline, x: number, y = 4) => [0, 1, 2].map(c => b.grid[(y * b.cols + x) * 3 + c]);
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };
const isRed = (c: number[]) => c[0] > 0.2 && c[0] > c[1] * 3;
/** A red cell in columns [from, to) of any row. */
const anyRed = (b: Baseline, from: number, to: number) => { for (let y = 0; y < b.rows; y++) for (let x = from; x < to; x++) if (isRed(cell(b, x, y))) return true; return false; };
const rows = (b: Baseline, channel = 0) => Array.from({ length: b.rows }, (_, y) => Array.from({ length: b.cols }, (_, x) => Math.min(9, Math.round(cell(b, x, y)[channel] * 9))).join('')).join(' / ');

await test('one instance is drawn, as a ring with a hole', async () => {
    const picture = await shot();
    noErrors();
    // the ring passes left and right of the middle; the hole is the middle
    if (!isRed(cell(picture, 5)) || !isRed(cell(picture, 10))) throw new Error('no ring: ' + rows(picture));
    if (isRed(cell(picture, 7)) || isRed(cell(picture, 8))) throw new Error('the hole is filled: ' + rows(picture));
    const stats = await renderer.readStats();
    if (!stats || stats.clusters < 1) throw new Error(`nothing drawn: ${JSON.stringify(stats)}`);
    expect(stats.wanted).tobe(stats.clusters);
})

await test('from further away fewer triangles are drawn, down to a few clusters', async () => {
    const near = await renderer.readStats();
    camera.lookAt(new Vector3(0, 8, 8), new Vector3(0, 0, 0));
    await settle(engine, 6);
    const middle = await renderer.readStats();
    camera.lookAt(new Vector3(0, 600, 600), new Vector3(0, 0, 0));
    await settle(engine, 6);
    const far = await renderer.readStats();
    noErrors();
    if (!(near.triangles > middle.triangles && middle.triangles >= far.triangles && near.triangles > far.triangles * 4)) throw new Error(`triangles ${near.triangles}, ${middle.triangles}, ${far.triangles}`);
    if (far.clusters > 2) throw new Error(`${far.clusters} clusters from far away`);
    camera.lookAt(new Vector3(0, 3, 3), new Vector3(0, 0, 0));
})

await test('instances outside the frustum are not looked at, the others are drawn by distance', async () => {
    // 20 by 20 rings, four apart
    const matrices = new Float32Array(400 * 16);
    for (let i = 0; i < 400; i++) {
        const m = new Matrix4().identity();
        m.rawData[12] = (i % 20 - 9.5) * 4; m.rawData[14] = (Math.floor(i / 20) - 9.5) * 4;
        matrices.set(m.rawData.subarray(0, 16), i * 16);
    }
    renderer.setInstances(matrices);
    expect(renderer.instanceTotal).tobe(400);
    camera.lookAt(new Vector3(0, 90, 90), new Vector3(0, 0, 0));
    await settle(engine, 6);
    const all = await renderer.readStats();
    noErrors();
    const picture = await shot();
    if (!isRed(cell(picture, 8, 4))) throw new Error('nothing in the middle: ' + rows(picture));
    if (all.clusters < 400) throw new Error(`${all.clusters} clusters for 400 instances`);
    expect(all.wanted).tobe(all.clusters);
    // far fewer triangles than 400 originals
    if (all.triangles > 400 * mesh.triangleCount / 20) throw new Error(`${all.triangles} triangles`);
    // looking along one edge of the field, from inside it: most instances are behind or beside
    camera.lookAt(new Vector3(-38, 1, -38), new Vector3(-38, 1, -80));
    await settle(engine, 6);
    const edge = await renderer.readStats();
    noErrors();
    if (edge.clusters >= all.clusters && edge.triangles >= all.triangles) throw new Error(`looking away: ${JSON.stringify(edge)} against ${JSON.stringify(all)}`);
    // looking away from everything
    camera.lookAt(new Vector3(0, 200, 0), new Vector3(0, 400, 1));
    await settle(engine, 6);
    const none = await renderer.readStats();
    expect(none.clusters).tobe(0);
})

await test('too small a draw list draws what fits and says so', async () => {
    camera.lookAt(new Vector3(0, 90, 90), new Vector3(0, 0, 0));
    renderer.maxDrawnClusters = 100;
    await settle(engine, 6);
    const stats = await renderer.readStats();
    noErrors();
    expect(stats.clusters).tobe(100);
    if (stats.wanted < 400) throw new Error(`wanted ${stats.wanted}`);
    renderer.maxDrawnClusters = 1 << 16;
    await settle(engine, 6);
    const back = await renderer.readStats();
    expect(back.clusters).tobe(back.wanted);
})

await test('a lit material is lit, and the rings cast shadows', async () => {
    renderer.setInstances([new Matrix4().identity()]);
    object.y = 1.5;
    const lit = new LitMaterial();
    lit.baseColor = new Color(1, 0.1, 0.1, 1);
    lit.metallic = 0; lit.roughness = 0.8;
    renderer.material = lit;
    const floorObject = new Object3D();
    const floor = floorObject.addComponent(MeshRenderer);
    floor.geometry = new PlaneGeometry(40, 40);
    const grey = new LitMaterial();
    grey.baseColor = new Color(0.8, 0.8, 0.8, 1);
    grey.metallic = 0; grey.roughness = 0.9;
    floor.material = grey;
    scene.addChild(floorObject);
    // slanted light, seen from above: the shadow lies on the floor beside the ring
    lightObject.rotationX = 45;
    light.castShadow = true;
    camera.lookAt(new Vector3(0, 9, 0.01), new Vector3(0, 0, 0));
    const fine = async (): Promise<Baseline> => { await settle(engine, 12); return captureGrid(engine, view, 32, 18); };
    const withShadow = await fine();
    noErrors();
    let redCells = 0;
    for (let y = 0; y < 18; y++) for (let x = 0; x < 32; x++) if (isRed(cell(withShadow, x, y))) redCells++;
    if (redCells < 4) throw new Error(`no lit ring, ${redCells} red cells: ` + rows(withShadow));
    renderer.castShadow = false;
    const without = await fine();
    noErrors();
    // floor cells that are darker with the shadow than without
    let shadowed = 0;
    for (let y = 0; y < 18; y++) for (let x = 0; x < 32; x++) {
        if (isRed(cell(without, x, y))) continue;
        if (cell(withShadow, x, y)[1] < cell(without, x, y)[1] - 0.1) shadowed++;
    }
    if (shadowed < 4) throw new Error(`no shadow, ${shadowed} darker cells: ${rows(withShadow, 1)} // ${rows(without, 1)}`);
    renderer.castShadow = true;
    floorObject.destroy();
    light.castShadow = false;
    lightObject.rotationX = 60;
    object.y = 0;
    await settle(engine, 6);
    noErrors();
})

await test('two renderers share a mesh, each with a material of its own', async () => {
    const other = new Object3D();
    const second = other.addComponent(ClusterRenderer);
    second.clusterMesh = mesh;
    // a material carries the buffers of the renderer that draws with it
    second.material = renderer.material.clone();
    object.x = -1.6; other.x = 1.6;
    scene.addChild(other);
    camera.lookAt(new Vector3(0, 6, 6), new Vector3(0, 0, 0));
    await settle(engine, 10);
    const picture = await shot();
    noErrors();
    const left = anyRed(picture, 0, 7), right = anyRed(picture, 9, 16);
    if (!left || !right) throw new Error('expected two rings: ' + rows(picture));
    const a = await renderer.readStats(), b = await second.readStats();
    if (!a?.clusters || !b?.clusters) throw new Error(`stats ${JSON.stringify(a)} ${JSON.stringify(b)}`);
    other.destroy();
    object.x = 0;
    await settle(engine, 6);
    noErrors();
    const alone = await shot();
    if (!anyRed(alone, 4, 12)) throw new Error('the first ring went with the second: ' + rows(alone));
})

await test('a disabled renderer draws nothing and comes back', async () => {
    renderer.enable = false;
    await settle(engine, 6);
    const off = await shot();
    noErrors();
    if (anyRed(off, 0, 16)) throw new Error('still drawn: ' + rows(off));
    renderer.enable = true;
    await settle(engine, 6);
    const on = await shot();
    noErrors();
    if (!anyRed(on, 0, 16)) throw new Error('did not come back: ' + rows(on));
    object.destroy();
    await settle(engine, 6);
    noErrors();
})

setTimeout(end, 500)
