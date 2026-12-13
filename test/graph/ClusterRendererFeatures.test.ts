import { test, expect, end } from '../util'
import { BitmapTexture2D, CameraUtil, Color, DirectLight, Engine3D, LitMaterial, Matrix4, MeshRenderer, Object3D, Scene3D, SphereGeometry, UnLitMaterial, Vector3, View3D } from '@orillusion/core';
import { ClusterBuilder, ClusterMesh, ClusterRenderer, CLUSTER_STRIDE, buildClusterMeshInWorker, clusterModelFromObject } from '@orillusion/cluster';
import { TriangleGrid } from '../../packages/cluster/ClusterDistance';
import { meshoptSimplifier } from '../../packages/cluster/meshopt';
import { Baseline, captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// What a cluster renderer does beyond drawing one mesh with one material: several
// materials, a colour and a switch for each instance, the instance under a point, and
// meshes that are drawn while their file is still arriving.

/** A torus around the y axis; the half with x > 0 is material 0, the other material 1. */
function torus(nu: number, nv: number, materialCount = 1) {
    const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [], materials: number[] = [];
    for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) {
        const u = (i % nu) / nu * Math.PI * 2 - Math.PI / 2, v = (j % nv) / nv * Math.PI * 2;
        const r = 0.4 * (1 + 0.05 * Math.sin(u * 13) * Math.cos(v * 7));
        positions.push((1 + r * Math.cos(v)) * Math.cos(u), r * Math.sin(v), (1 + r * Math.cos(v)) * Math.sin(u));
        normals.push(Math.cos(v) * Math.cos(u), Math.sin(v), Math.cos(v) * Math.sin(u));
        uvs.push(i / nu, j / nv);
    }
    for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
        const a = i * (nv + 1) + j, b = a + nv + 1;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
        const material = Math.floor(i / nu * materialCount);
        materials.push(material, material);
    }
    return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), materials };
}

const plain = ClusterBuilder.build(torus(192, 96));
const twoTone = ClusterBuilder.build({ ...torus(192, 96, 2), materialNames: ['east', 'west'] });

/**
 * Edges of the clusters drawn at an error allowed per distance that leave the surface open:
 * not run along once in each direction by two triangles. An edge where the surface touches
 * itself, at a few triangles for the whole torus, has two triangles each way and is closed.
 * Of a mesh whose file is not all there, what is there is drawn as a renderer does.
 */
function openEdges(m: ClusterMesh, eye: number[], threshold: number): { open: number, triangles: number, waiting: number } {
    const f = m.clusters, u = new Uint32Array(f.buffer, f.byteOffset, f.length);
    const ids = new Map<string, number>(), place = new Int32Array(m.vertexCount).fill(-1);
    const placeOf = (v: number): number => {
        if (place[v] >= 0) return place[v];
        // through the mesh: one that was opened keeps the vertices of each page apart
        const at = m.vertexAt(v), from = m.vertexArray;
        const key = `${from[at]},${from[at + 1]},${from[at + 2]}`;
        if (!ids.has(key)) ids.set(key, ids.size);
        return place[v] = ids.get(key)!;
    };
    const seen = (o: number, error: number) => error >= 1e29 ? Infinity
        : error / Math.max(Math.hypot(f[o] - eye[0], f[o + 1] - eye[1], f[o + 2] - eye[2]) - f[o + 3], 0.01);
    const edges = new Map<number, number>();
    let triangles = 0, waiting = 0;
    for (let c = 0; c < m.clusterCount; c++) {
        const o = c * CLUSTER_STRIDE, page = m.pageOfCluster(c);
        if (m.pageCount && !m.isPageLoaded(page)) continue;
        const fine = seen(o + 4, f[o + 12]) <= threshold;
        if (!(fine || m.isFinestLoaded(c)) || !(seen(o + 8, f[o + 13]) > threshold)) continue;
        if (!fine) waiting++;
        const count = u[o + 15] & 0xffff;
        triangles += count;
        for (let i = 0; i < count * 3; i += 3) for (let e = 0; e < 3; e++) {
            const a = placeOf(m.indexAt(u[o + 14] + i + e, page)), b = placeOf(m.indexAt(u[o + 14] + i + (e + 1) % 3, page));
            const key = a < b ? a * 4194304 + b : b * 4194304 + a;
            edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : -1));
        }
    }
    let open = 0;
    for (const n of edges.values()) if (n !== 0) open++;
    return { open, triangles, waiting };
}

/** The pages of a file: where each ends, and the clusters up to there. */
async function pagesOf(bytes: ArrayBuffer): Promise<{ end: number, clusters: number }[]> {
    const mesh = await ClusterMesh.parse(bytes);
    return Array.from({ length: mesh.pageCount }, (_, p) => {
        const page = mesh.pageInfo(p)!;
        return { end: page.byteStart + page.bytes, clusters: page.clusterEnd };
    });
}

/** Throws unless the two materials of the torus are apart in every cluster of every level, and every cut is closed. */
function apartAndClosed(m: ClusterMesh) {
    expect(m.materialCount).tobe(2);
    expect(m.materialNames[1]).tobe('west');
    const f = m.clusters, u = new Uint32Array(f.buffer, f.byteOffset, f.length);
    const count = [0, 0];
    for (let c = 0; c < m.clusterCount; c++) {
        const o = c * CLUSTER_STRIDE, material = u[o + 15] >>> 16;
        count[material]++;
        // every triangle of a cluster of material 0 lies on the side x > 0
        for (let i = 0; i < (u[o + 15] & 0xffff) * 3; i += 3) {
            let x = 0;
            for (let k = 0; k < 3; k++) x += m.vertices[m.indices[u[o + 14] + i + k] * 8];
            if (material === 0 ? x < -1e-3 : x > 1e-3) throw new Error(`a triangle of material ${material} at x ${x / 3}`);
        }
    }
    if (count[0] < 10 || count[1] < 10) throw new Error(`clusters per material: ${count}`);
    for (const eye of [[1.5, 0.2, 0], [3, 1, 2], [10, 0, 0], [300, 0, 0]]) {
        const cut = openEdges(m, eye, 0.004);
        if (cut.open) throw new Error(`${cut.open} open edges seen from ${eye}`);
    }
}

await test('a mesh of two materials keeps them apart, cluster by cluster, and stays closed', async () => {
    apartAndClosed(twoTone);
})

await test('with the simplifier of meshoptimizer too, down to as few triangles', async () => {
    const simplifier = await meshoptSimplifier();
    const mesh = ClusterBuilder.build({ ...torus(192, 96, 2), materialNames: ['east', 'west'] }, { simplifier });
    apartAndClosed(mesh);
    if (mesh.levels < twoTone.levels - 1) throw new Error(`${mesh.levels} levels, the builder's own simplifier gets to ${twoTone.levels}`);
    const far = openEdges(mesh, [500, 0, 0], 0.01), own = openEdges(twoTone, [500, 0, 0], 0.01);
    if (far.triangles > own.triangles * 2) throw new Error(`from far away ${far.triangles} triangles are left, ${own.triangles} with the builder's own`);
    // a simplifier of the application is asked for every group, and what it refuses stays as it is
    let asked = 0;
    const flat = ClusterBuilder.build(torus(48, 24), { simplifier: group => { asked++; expect(group.locked.length).tobe(group.vertices.length / 8); return null; } });
    if (!asked) throw new Error('the simplifier was not asked');
    expect(flat.levels <= 2).tobe(true);
    expect(flat.storedTriangles).tobe(flat.triangleCount);
})

await test('the error of a level is no less than how far its surface is from the original, also where a thin part folds up', async () => {
    // A torus, and beside it a bar two long and a fiftieth thick: its sides lie in four
    // planes, and folding it up along them costs a simplifier next to nothing.
    const model = torus(96, 48);
    const positions = Array.from(model.positions), indices = Array.from(model.indices), first = positions.length / 3, rings = 64;
    for (let i = 0; i <= rings; i++) for (let k = 0; k < 4; k++) positions.push(3 + i / rings * 2, k === 1 || k === 2 ? 0.01 : -0.01, k >= 2 ? 0.01 : -0.01);
    for (let i = 0; i < rings; i++) for (let k = 0; k < 4; k++) {
        const a = first + i * 4 + k, b = first + i * 4 + (k + 1) % 4;
        indices.push(a, a + 4, b, b, a + 4, b + 4);
    }
    indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
    const end = first + rings * 4;
    indices.push(end, end + 2, end + 1, end, end + 3, end + 2);
    const input = { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
    for (const simplifier of [undefined, await meshoptSimplifier()]) {
        const mesh = ClusterBuilder.build(input, { simplifier });
        const f = mesh.clusters, u = new Uint32Array(f.buffer, f.byteOffset, f.length);
        const errors = new Set<number>();
        for (let c = 0; c < mesh.clusterCount; c++) if (f[c * CLUSTER_STRIDE + 13] < 1e29) errors.add(f[c * CLUSTER_STRIDE + 13]);
        const sorted = [...errors].sort((a, b) => a - b);
        let folded = 0;
        for (const error of [sorted[sorted.length >> 2], sorted[sorted.length >> 1], sorted[sorted.length - 1]]) {
            // what is drawn where `error` is allowed everywhere
            const cut: number[] = [];
            for (let c = 0; c < mesh.clusterCount; c++) {
                const o = c * CLUSTER_STRIDE;
                if (f[o + 12] <= error && error < f[o + 13]) for (let i = 0; i < (u[o + 15] & 0xffff) * 3; i++) cut.push(mesh.indices[u[o + 14] + i]);
            }
            const grid = new TriangleGrid(mesh.vertices, 8, cut, [-2, -1, -2], [6, 1, 2]);
            let far = 0, bar = 0;
            for (let v = 0; v < input.positions.length; v += 3) {
                const d = Math.sqrt(grid.nearest(input.positions[v], input.positions[v + 1], input.positions[v + 2]));
                if (input.positions[v] < 2.5) far = Math.max(far, d); else bar = Math.max(bar, d);
            }
            if (far > error * 1.05) throw new Error(`a level that owns up to ${error} is ${far} from the torus`);
            // of the bar what is gone counts for no more than the bar is long
            if (Math.min(bar, 2) > error * 1.05) throw new Error(`a level that owns up to ${error} is ${bar} from the bar`);
            if (bar > 0.2) folded++;
        }
        if (!folded) throw new Error('the bar never folded up: the test tests nothing');
    }
})

let file: ArrayBuffer;

await test('a worker builds the same mesh, and the page goes on meanwhile', async () => {
    const worker = new Worker(new URL('../../packages/cluster/worker.ts', import.meta.url), { type: 'module' });
    // the worker of the package simplifies with meshoptimizer
    const plain = ClusterBuilder.build(torus(192, 96), { simplifier: await meshoptSimplifier() });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const input = torus(192, 96);
    const rounds: number[] = [];
    const mesh = await buildClusterMeshInWorker(worker, input, { onProgress: level => rounds.push(level) });
    clearInterval(timer);
    if (ticks < 2) throw new Error('the page stood still while the worker built');
    // the rounds of the build were told as they came
    expect(rounds[0]).tobe(1);
    expect(rounds.length >= mesh.levels - 1).tobe(true);
    // the input was copied, not taken
    expect(input.positions.length > 0).tobe(true);
    expect(mesh.complete).tobe(true);
    expect(mesh.clusterCount).tobe(plain.clusterCount);
    expect(mesh.triangleCount).tobe(plain.triangleCount);
    expect(mesh.indices.every((value, i) => value === plain.indices[i])).tobe(true);
    expect(mesh.vertices.every((value, i) => value === plain.vertices[i])).tobe(true);
    expect(mesh.sphere[3]).tobe(plain.sphere[3]);
    // an input that cannot be built is an error here, and the worker lives on
    let failure = '';
    try { await buildClusterMeshInWorker(worker, { positions: null as any, indices: [0, 1, 2] }); } catch (e) { failure = String(e); }
    if (!failure) throw new Error('no error for an input without positions');
    const taken = torus(48, 24);
    const small = await buildClusterMeshInWorker(worker, taken, { transfer: true });
    expect(small.triangleCount).tobe(48 * 24 * 2);
    expect(taken.positions.length).tobe(0);
    worker.terminate();
})

await test('a file is a fraction of the arrays, and reads back as the same mesh within its rounding', async () => {
    file = await plain.serialize();
    const arrays = plain.vertices.byteLength + plain.indices.byteLength + plain.clusters.byteLength;
    if (file.byteLength > arrays / 3) throw new Error(`${file.byteLength} bytes for ${arrays} of arrays`);
    const back = await ClusterMesh.parse(file);
    expect(back.complete).tobe(true);
    expect(back.clusterCount).tobe(plain.clusterCount);
    expect(back.vertexCount).tobe(plain.vertexCount);
    expect(back.storedTriangles).tobe(plain.storedTriangles);
    // The file has the clusters page by page and the vertices as those use them: a vertex
    // is found again by the step of the 16 bits its place was rounded to.
    let lo = [Infinity, Infinity, Infinity], extent = 0;
    for (let v = 0; v < plain.vertexCount; v++) for (let k = 0; k < 3; k++) lo[k] = Math.min(lo[k], plain.vertices[v * 8 + k]);
    for (let v = 0; v < plain.vertexCount; v++) for (let k = 0; k < 3; k++) extent = Math.max(extent, plain.vertices[v * 8 + k] - lo[k]);
    const step = extent / 65535;
    const keyOf = (m: ClusterMesh, v: number) => [0, 1, 2].map(k => Math.round((m.vertices[v * 8 + k] - lo[k]) / step)).join();
    const normals = new Map<string, number[]>();
    for (let v = 0; v < plain.vertexCount; v++) {
        const key = keyOf(plain, v);
        if (!normals.has(key)) normals.set(key, []);
        normals.get(key)!.push(v);
    }
    let turned = 0;
    for (let v = 0; v < back.vertexCount; v++) {
        const o = v * 8, same = normals.get(keyOf(back, v));
        if (!same) throw new Error(`vertex ${v} is at no place of the mesh that was written`);
        turned = Math.max(turned, Math.min(...same.map(w => Math.hypot(back.vertices[o + 3] - plain.vertices[w * 8 + 3], back.vertices[o + 4] - plain.vertices[w * 8 + 4], back.vertices[o + 5] - plain.vertices[w * 8 + 5]))));
    }
    // 10 bits for a normal
    if (turned > 0.01) throw new Error(`a normal turned by ${turned}`);
    // and the same clusters are drawn from anywhere
    for (const eye of [[1.5, 0.2, 0], [3, 1, 2], [40, 0, 0]]) expect(openEdges(back, eye, 0.004).triangles).tobe(openEdges(plain, eye, 0.004).triangles);
    const cut = openEdges(back, [1.5, 0.2, 0], 0.004);
    if (cut.open) throw new Error(`${cut.open} open edges after reading back`);
    const names = await ClusterMesh.parse(await twoTone.serialize());
    expect(names.materialNames.join()).tobe('east,west');
    let bad = '';
    try { await ClusterMesh.parse(new Uint8Array(64).buffer); } catch (e) { bad = String(e); }
    if (!bad.includes('not a cluster mesh')) throw new Error(`a file of zeros: ${bad}`);
})

await test('a file is cut into pages; any of them, with the pages it needs, is a closed surface', async () => {
    const bytes = new Uint8Array(file);
    const pages = await pagesOf(file);
    if (pages.length < 6) throw new Error(`${pages.length} pages`);
    if (pages[0].end > file.byteLength / 4) throw new Error(`the first page ends at ${pages[0].end} of ${file.byteLength}`);
    const open = () => ClusterMesh.open(async (from, to) => bytes.slice(from, to));
    // The file from its start, a request at a time, as far as each gets.
    const whole = await open();
    expect(whole.loadedPages).tobe(1);
    let last = 0;
    for (let round = 0; ; round++) {
        const cut = openEdges(whole, [1.6, 0, 0], 0.002);
        if (cut.open) throw new Error(`${cut.open} open edges with ${whole.loadedPages} pages`);
        if (cut.triangles < last) throw new Error(`fewer triangles with more of the file: ${cut.triangles} after ${last}`);
        last = cut.triangles;
        if (whole.complete) break;
        whole.requestMore();
        await whole.whenIdle();
    }
    // A page from anywhere in it: the pages it needs come with it, and no others.
    for (const p of [pages.length - 1, pages.length >> 1, 3]) {
        const mesh = await open();
        mesh.requestPages([p]);
        await mesh.whenIdle();
        const needed = new Set<number>([0]);
        const add = (page: number) => { if (!needed.has(page)) { needed.add(page); mesh.pageInfo(page)!.needs.forEach(add); } };
        add(p);
        for (let page = 0; page < pages.length; page++) expect(mesh.isPageLoaded(page)).tobe(needed.has(page));
        if (needed.size >= pages.length - 1) throw new Error(`page ${p} needs ${needed.size} of ${pages.length} pages`);
        for (const eye of [[1.6, 0, 0], [-1.5, 0.3, 0.2], [0, 0.5, 1.4], [8, 2, 1]]) {
            const cut = openEdges(mesh, eye, 0.002);
            if (cut.open) throw new Error(`${cut.open} open edges with page ${p} and what it needs, from ${eye}`);
        }
        // from close by, more is drawn than of the first page alone
        const alone = await open();
        const where = mesh.pageInfo(p)!.clusterStart * CLUSTER_STRIDE, eye = [mesh.clusters[where], mesh.clusters[where + 1], mesh.clusters[where + 2]];
        if (!(openEdges(mesh, eye, 0.002).triangles > openEdges(alone, eye, 0.002).triangles)) throw new Error(`page ${p} adds nothing from where it is`);
    }
})

const engine: Engine3D = await createVisualEngine({});
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 400).replace(/[=?&;]/g, ' ')));
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 2000);
camera.lookAt(new Vector3(0, 4, 0.01), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;
const lightObject = new Object3D();
lightObject.rotationX = 90;
const light = lightObject.addComponent(DirectLight);
light.intensity = 3;
scene.addChild(lightObject);
engine.startRenderView(view);

const unlit = (r: number, g: number, b: number) => { const m = new UnLitMaterial(); m.baseColor = new Color(r, g, b, 1); return m; };
const shot = async (cols = 16, rows = 9): Promise<Baseline> => { await settle(engine, 8); return captureGrid(engine, view, cols, rows); };
const cell = (b: Baseline, x: number, y: number) => [0, 1, 2].map(c => b.grid[(y * b.cols + x) * 3 + c]);
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };
const isRed = (c: number[]) => c[0] > 0.2 && c[0] > c[1] * 3 && c[0] > c[2] * 3;
const isGreen = (c: number[]) => c[1] > 0.2 && c[1] > c[0] * 3 && c[1] > c[2] * 3;
/** Cells of columns [from, to) that `is` holds for. */
const count = (b: Baseline, from: number, to: number, is: (c: number[]) => boolean) => { let n = 0; for (let y = 0; y < b.rows; y++) for (let x = from; x < to; x++) if (is(cell(b, x, y))) n++; return n; };
const rows = (b: Baseline) => Array.from({ length: b.rows }, (_, y) => Array.from({ length: b.cols }, (_, x) => { const c = cell(b, x, y); return isRed(c) ? 'r' : isGreen(c) ? 'g' : '.'; }).join('')).join(' / ');

/** Seen from above, x to the right: red right and green left, and neither on the other's side. */
const redRightGreenLeft = (picture: Baseline) => {
    const half = picture.cols / 2;
    if (count(picture, half + 1, picture.cols, isRed) < 3 || count(picture, 0, half - 1, isGreen) < 3) throw new Error('expected red right and green left: ' + rows(picture));
    if (count(picture, 0, half - 1, isRed) || count(picture, half + 1, picture.cols, isGreen)) throw new Error('a colour on the wrong side: ' + rows(picture));
};

await test('each material draws its own clusters', async () => {
    const object = new Object3D();
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = twoTone;
    renderer.materials = [unlit(1, 0, 0), unlit(0, 1, 0)];
    scene.addChild(object);
    const picture = await shot();
    noErrors();
    redRightGreenLeft(picture);
    const stats = await renderer.readStats();
    if (!stats || stats.clusters < 2) throw new Error(`stats ${JSON.stringify(stats)}`);
    expect(stats.wanted).tobe(stats.clusters);
    // from far away both materials are still there, a cluster or two each
    camera.lookAt(new Vector3(0, 60, 0.01), new Vector3(0, 0, 0));
    await settle(engine, 6);
    const far = await renderer.readStats();
    if (far.clusters < 2 || far.clusters > 8) throw new Error(`${far.clusters} clusters from far away`);
    camera.lookAt(new Vector3(0, 4, 0.01), new Vector3(0, 0, 0));
    // one material only: the other half is not drawn
    renderer.materials = [unlit(1, 0, 0)];
    const half = await shot();
    noErrors();
    if (count(half, 9, 16, isRed) < 3 || count(half, 0, 16, isGreen)) throw new Error('expected the red half alone: ' + rows(half));
    object.destroy();
    await settle(engine, 4);
})

await test('and does so where a draw cannot start at an instance of its own', async () => {
    ClusterRenderer.noFirstInstance = true;
    const object = new Object3D();
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = twoTone;
    renderer.materials = [unlit(1, 0, 0), unlit(0, 1, 0)];
    scene.addChild(object);
    const picture = await shot();
    ClusterRenderer.noFirstInstance = false;
    noErrors();
    redRightGreenLeft(picture);
    // room for 12 clusters, 6 for each material
    renderer.maxDrawnClusters = 12;
    await settle(engine, 6);
    const stats = await renderer.readStats();
    noErrors();
    expect(stats.clusters).tobe(12);
    if (stats.wanted <= 12) throw new Error(`wanted ${stats.wanted}`);
    object.destroy();
    await settle(engine, 4);
})

await test('two renderers share a material, each drawing its own instances; one goes and the other stays', async () => {
    const shared = unlit(1, 0, 0);
    const at = (x: number) => { const m = new Matrix4().identity(); m.rawData[0] = m.rawData[5] = m.rawData[10] = 0.8; m.rawData[12] = x; return [m]; };
    const make = (x: number) => {
        const object = new Object3D();
        const renderer = object.addComponent(ClusterRenderer);
        renderer.clusterMesh = plain;
        renderer.material = shared;
        renderer.setInstances(at(x));
        scene.addChild(object);
        return object;
    };
    const left = make(-1.7), right = make(1.7);
    const both = await shot();
    noErrors();
    if (count(both, 0, 8, isRed) < 4 || count(both, 8, 16, isRed) < 4) throw new Error('expected a ring on each side: ' + rows(both));
    left.destroy();
    const one = await shot();
    noErrors();
    if (count(one, 0, 7, isRed) > 0 || count(one, 8, 16, isRed) < 4) throw new Error('expected the right ring alone: ' + rows(one));
    // and the other way round: the one that was made last goes
    const again = make(-1.7);
    await settle(engine, 4);
    right.destroy();
    const other = await shot();
    noErrors();
    if (count(other, 0, 8, isRed) < 4 || count(other, 9, 16, isRed) > 0) throw new Error('expected the left ring alone: ' + rows(other));
    again.destroy();
    await settle(engine, 4);
})

await test('an instance has a colour of its own, and can be hidden', async () => {
    const object = new Object3D();
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = plain;
    renderer.material = unlit(1, 1, 1);
    const left = new Matrix4().identity(), right = new Matrix4().identity();
    left.rawData[12] = -1.6; right.rawData[12] = 1.6;
    renderer.setInstances([right, left]);
    scene.addChild(object);
    camera.lookAt(new Vector3(0, 7, 0.01), new Vector3(0, 0, 0));
    renderer.setInstanceColor(0, 1, 0, 0);
    renderer.setInstanceColor(1, 0, 1, 0);
    const picture = await shot();
    noErrors();
    redRightGreenLeft(picture);
    renderer.setInstanceVisible(1, false);
    expect(renderer.isInstanceVisible(1)).tobe(false);
    const one = await shot();
    noErrors();
    if (count(one, 9, 16, isRed) < 3 || count(one, 0, 16, isGreen)) throw new Error('expected the red ring alone: ' + rows(one));
    // a colour set while hidden shows when the instance does
    renderer.setInstanceColor(1, 1, 0, 0);
    renderer.setInstanceVisible(1, true);
    const both = await shot();
    noErrors();
    if (count(both, 0, 7, isRed) < 3 || count(both, 9, 16, isRed) < 3) throw new Error('expected two red rings: ' + rows(both));
    object.destroy();
    await settle(engine, 4);
})

await test('the instance a point lies on is found, also where instances are linked', async () => {
    const object = new Object3D();
    object.x = 5; object.rotationY = 30; object.scaleX = object.scaleY = object.scaleZ = 2;
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = plain;
    renderer.material = unlit(1, 1, 1);
    // a row of rings, and a last one standing through the first like the link of a chain
    const matrices: Matrix4[] = [];
    for (let i = 0; i < 5; i++) { const m = new Matrix4().identity(); m.rawData[12] = i * 3; matrices.push(m); }
    const link = new Matrix4().identity();
    link.rawData.set([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 1, 0, 0, 1]);
    matrices.push(link);
    renderer.setInstances(matrices);
    scene.addChild(object);
    await settle(engine, 4);
    const world = object.transform.worldMatrix;
    /** A point of the mesh, as instance `i` puts it into the world. */
    const pointOf = (i: number, vertex: number): Vector3 => {
        let p = [plain.vertices[vertex * 8], plain.vertices[vertex * 8 + 1], plain.vertices[vertex * 8 + 2]];
        for (const m of [matrices[i].rawData, world.rawData]) {
            p = [0, 1, 2].map(k => m[k] * p[0] + m[4 + k] * p[1] + m[8 + k] * p[2] + m[12 + k]);
        }
        return new Vector3(p[0], p[1], p[2]);
    };
    for (let i = 0; i < 6; i++) {
        for (const vertex of [0, 777, 5000, 12345]) {
            const found = renderer.instanceAt(pointOf(i, vertex));
            if (found !== i) throw new Error(`vertex ${vertex} of instance ${i} was taken for instance ${found}`);
        }
    }
    renderer.setInstanceVisible(2, false);
    if (renderer.instanceAt(pointOf(2, 777)) === 2) throw new Error('a hidden instance was found');
    object.destroy();
    await settle(engine, 4);
})

await test('a mesh is drawn from its first page on, and finer as more of the file arrives', async () => {
    const bytes = new Uint8Array(file), pages = await pagesOf(file);
    let feed: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { feed = controller; } });
    // the header and the first page, in pieces that do not end where anything does
    feed!.enqueue(bytes.slice(0, 7));
    feed!.enqueue(bytes.slice(7, pages[0].end - 5));
    const pending = ClusterMesh.fromStream(stream);
    let arrived = false;
    pending.then(() => arrived = true);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(arrived).tobe(false);
    feed!.enqueue(bytes.slice(pages[0].end - 5, pages[0].end + 9));
    const mesh = await pending;
    expect(mesh.complete).tobe(false);
    expect(mesh.loadedClusters).tobe(pages[0].clusters);
    expect(mesh.clusterCount).tobe(plain.clusterCount);
    if (!(mesh.progress > 0 && mesh.progress < 0.25)) throw new Error(`progress ${mesh.progress}`);

    const object = new Object3D();
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = mesh;
    renderer.material = unlit(1, 0, 0);
    scene.addChild(object);
    // close, and with next to no error allowed: the finest level is asked for
    renderer.errorThreshold = 0.02;
    camera.lookAt(new Vector3(0, 3, 0.01), new Vector3(0, 0, 0));
    const coarse = await shot();
    noErrors();
    if (count(coarse, 0, 16, isRed) < 8) throw new Error('nothing drawn from the first page: ' + rows(coarse));
    const first = await renderer.readStats();
    if (!(first.triangles > 0 && first.triangles < plain.triangleCount / 4)) throw new Error(`${first.triangles} triangles from the first page`);

    feed!.enqueue(bytes.slice(pages[0].end + 9, pages[1].end));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(mesh.loadedClusters).tobe(pages[1].clusters);
    await settle(engine, 6);
    const second = await renderer.readStats();
    noErrors();
    if (!(second.triangles > first.triangles)) throw new Error(`${second.triangles} triangles after ${first.triangles}`);

    feed!.enqueue(bytes.slice(pages[1].end));
    feed!.close();
    await mesh.whenComplete;
    expect(mesh.complete).tobe(true);
    const fine = await shot();
    const all = await renderer.readStats();
    noErrors();
    if (!(all.triangles > second.triangles && all.triangles > plain.triangleCount / 4)) throw new Error(`${all.triangles} triangles in the end`);
    // the same ring all along
    if (Math.abs(count(fine, 0, 16, isRed) - count(coarse, 0, 16, isRed)) > 6) throw new Error(`the picture changed: ${rows(coarse)} // ${rows(fine)}`);
    object.destroy();
    await settle(engine, 4);
})

await test('a file that breaks off leaves a mesh that says so and draws what it has', async () => {
    const bytes = new Uint8Array(file), pages = await pagesOf(file);
    const cut = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes.slice(0, pages[1].end + 100)); controller.close(); } });
    const mesh = await ClusterMesh.fromStream(cut);
    let failure = '';
    try { await mesh.whenComplete; } catch (e) { failure = String(e); }
    if (!failure.includes('cut short')) throw new Error(`whenComplete: ${failure || 'resolved'}`);
    expect(mesh.complete).tobe(false);
    expect(mesh.loadedClusters).tobe(pages[1].clusters);
    const object = new Object3D();
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = mesh;
    renderer.material = unlit(1, 0, 0);
    scene.addChild(object);
    const picture = await shot();
    noErrors();
    if (count(picture, 0, 16, isRed) < 8) throw new Error('nothing drawn: ' + rows(picture));
    object.destroy();
    await settle(engine, 4);
})

await test('a mesh that is opened fetches the pieces a camera comes close to, at the level it needs, and only those', async () => {
    const bytes = new Uint8Array(await plain.serialize({ firstPageTriangles: 512, pageTriangles: 2048 })), pages = await pagesOf(bytes.buffer);
    if (pages.length < 16) throw new Error(`${pages.length} pages`);
    const asked: number[][] = [];
    let fail = 0, failed = 0;
    const mesh = await ClusterMesh.open(async (from, to) => {
        asked.push([from, to]);
        if (fail-- > 0) { failed++; throw new Error('no connection'); }
        return bytes.slice(from, to);
    }, { requestBytes: 1 });
    // the header and the first page came with the first request
    expect(asked.length).tobe(1);
    expect(mesh.onDemand).tobe(true);
    expect(mesh.loadedPages).tobe(1);
    expect(mesh.loadedClusters).tobe(pages[0].clusters);

    const object = new Object3D();
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = mesh;
    renderer.material = unlit(1, 0, 0);
    scene.addChild(object);
    // far away the first page is all it takes
    camera.lookAt(new Vector3(0, 150, 0.01), new Vector3(0, 0, 0));
    await settle(engine, 16);
    noErrors();
    expect((await renderer.readStats()).waiting).tobe(0);
    expect(asked.length).tobe(1);

    // nearer some of it is asked for, level by level
    const settled = async () => {
        for (let i = 0, before = -1; i < 60 && (before !== asked.length || (await renderer.readStats()).waiting); i++) {
            before = asked.length;
            await settle(engine, 12);
            await mesh.whenIdle();
        }
    };
    camera.lookAt(new Vector3(0, 5, 0.01), new Vector3(0, 0, 0));
    await settled();
    noErrors();
    const some = mesh.loadedPages;
    if (!(some > 1 && some < pages.length)) throw new Error(`${some} of ${pages.length} pages at a middle distance, ${JSON.stringify(await renderer.readStats())}, ${asked.length} requests, ${mesh.loadError}`);
    expect((await renderer.readStats()).waiting).tobe(0);
    expect(mesh.complete).tobe(false);

    // Close to one side of the ring, with so little error allowed that what is nearer
    // than 1 is drawn at the finest level: of that side, and not of the other. A request
    // that fails is made again.
    fail = 1;
    const whole = await ClusterMesh.parse(bytes);
    const replaced: number[] = [];
    for (let c = 0; c < whole.clusterCount; c++) if (whole.clusters[c * CLUSTER_STRIDE + 12] === 0) replaced.push(whole.clusters[c * CLUSTER_STRIDE + 13]);
    replaced.sort((a, b) => a - b);
    const pixels = Math.abs(camera.projectionMatrix.rawData[5]) * engine.context3D.presentationSize[1] * 0.5;
    renderer.errorThreshold = replaced[replaced.length - 1] * pixels;
    const eye = [1.9, 0.5, 0];
    camera.lookAt(new Vector3(eye[0], eye[1], eye[2]), new Vector3(1.2, 0, 0));
    await settled();
    noErrors();
    expect((await renderer.readStats()).waiting).tobe(0);
    const near: number[] = [], far: number[] = [];
    for (let c = 0; c < mesh.clusterCount; c++) {
        const o = c * CLUSTER_STRIDE, page = mesh.pageOfCluster(c);
        // only a cluster that is there says what it is; of the others the page tells: the finest are in the last pages
        if (mesh.isPageLoaded(page) ? mesh.clusters[o + 12] === 0 : false) near.push(Math.hypot(mesh.clusters[o] - eye[0], mesh.clusters[o + 1] - eye[1], mesh.clusters[o + 2] - eye[2]));
    }
    for (let c = 0; c < whole.clusterCount; c++) {
        const o = c * CLUSTER_STRIDE;
        if (whole.clusters[o + 12] === 0 && !mesh.isPageLoaded(whole.pageOfCluster(c))) far.push(Math.hypot(whole.clusters[o] - eye[0], whole.clusters[o + 1] - eye[1], whole.clusters[o + 2] - eye[2]));
    }
    const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
    if (!near.length || !far.length) throw new Error(`${near.length} of the finest clusters are there and ${far.length} are not`);
    if (!(mean(near) < mean(far) * 0.85) || far.length < near.length / 4) throw new Error(`the ${near.length} finest clusters that are there are ${mean(near)} away, the ${far.length} that are not ${mean(far)}`);
    if (!(mesh.loadedBytes < bytes.length * 0.9)) throw new Error(`${mesh.loadedBytes} of ${bytes.length} bytes fetched for one side`);
    // what came with the first request needed none; every other page was a request of its own
    expect(failed).tobe(1);
    expect(mesh.loadError).tobe(null);
    if (asked.length < 4 || asked.length > mesh.loadedPages + 1) throw new Error(`${asked.length} requests for ${mesh.loadedPages} pages`);
    expect(mesh.complete).tobe(false);
    const picture = await shot();
    noErrors();
    if (count(picture, 0, 16, isRed) < 8) throw new Error('nothing drawn: ' + rows(picture));

    // With no memory to spare, what is not drawn from for a second goes: from far away
    // that is all but the first page. The ring is drawn all the same.
    const held = mesh.loadedMemory, pagesHeld = mesh.loadedPages;
    mesh.memoryBudget = 0;
    renderer.errorThreshold = 1;
    camera.lookAt(new Vector3(0, 150, 0.01), new Vector3(0, 0, 0));
    for (let i = 0; i < 40 && mesh.loadedPages > 1; i++) await settle(engine, 12);
    noErrors();
    expect(mesh.loadedPages).tobe(1);
    expect(mesh.releasedPages).tobe(pagesHeld - 1);
    if (!(mesh.loadedMemory < held / 10)) throw new Error(`${mesh.loadedMemory} bytes held after ${held}`);
    expect((await renderer.readStats()).waiting).tobe(0);
    camera.lookAt(new Vector3(0, 6, 0.01), new Vector3(0, 0, 0));
    const small = await shot();
    noErrors();
    if (count(small, 0, 16, isRed) < 4) throw new Error('nothing drawn after the pages went: ' + rows(small));
    // Close again, the pages come back; those in use stay, whatever the budget.
    const requests = asked.length;
    camera.lookAt(new Vector3(0, 3, 0.01), new Vector3(0, 0, 0));
    await settled();
    await settle(engine, 80);
    noErrors();
    if (!(mesh.loadedPages > 3 && asked.length > requests)) throw new Error(`${mesh.loadedPages} pages after coming back, ${asked.length - requests} requests`);
    expect((await renderer.readStats()).waiting).tobe(0);
    const back = await shot();
    if (count(back, 0, 16, isRed) < 8) throw new Error('nothing drawn after coming back: ' + rows(back));
    mesh.memoryBudget = Infinity;
    object.destroy();
    await settle(engine, 4);

    // and all at once, for whoever wants it all
    await mesh.loadAll();
    expect(mesh.complete).tobe(true);
    for (let p = 0; p < pages.length; p++) {
        const one = mesh.pageData(p)!, other = whole.pageData(p)!;
        expect(one.indices.length).tobe(other.indices.length);
        expect(one.indices.every((value, i) => value === other.indices[i])).tobe(true);
        expect(one.vertices.every((value, i) => value === other.vertices[i])).tobe(true);
    }
    let refused = '';
    try { await mesh.serialize(); } catch (e) { refused = String(e); }
    if (!refused.includes('opened')) throw new Error(`writing a mesh that was opened: ${refused || 'no error'}`);
})

await test('a normal map shades the clusters, and a model keeps its materials', async () => {
    // two spheres of a model, one material each
    const model = new Object3D();
    const add = (x: number, material: LitMaterial) => {
        const child = new Object3D();
        child.x = x;
        const part = child.addComponent(MeshRenderer);
        part.geometry = new SphereGeometry(1, 64, 48);
        part.material = material;
        model.addChild(child);
    };
    const lit = (r: number, g: number, b: number, name: string) => { const m = new LitMaterial(); m.baseColor = new Color(r, g, b, 1); m.metallic = 0; m.roughness = 0.9; m.name = name; return m; };
    add(1.5, lit(1, 0.05, 0.05, 'red'));
    add(-1.5, lit(0.05, 1, 0.05, 'green'));
    scene.addChild(model);
    await settle(engine, 4);
    const built = clusterModelFromObject(model);
    model.destroy();
    expect(built.materials.length).tobe(2);
    expect(built.mesh.materialNames.join()).tobe('red,green');

    const object = new Object3D();
    const renderer = object.addComponent(ClusterRenderer);
    renderer.clusterMesh = built.mesh;
    renderer.materials = built.materials;
    scene.addChild(object);
    camera.lookAt(new Vector3(0, 7, 0.01), new Vector3(0, 0, 0));
    const flat = await shot(32, 18);
    noErrors();
    redRightGreenLeft(flat);

    // a map that tips every normal far over to one side: the lit tops go dark
    const canvas = new OffscreenCanvas(32, 32);
    const g = canvas.getContext('2d')!;
    g.fillStyle = 'rgb(250, 128, 140)';
    g.fillRect(0, 0, 32, 32);
    const texture = new BitmapTexture2D();
    texture.source = await createImageBitmap(await canvas.convertToBlob());
    for (const material of built.materials) (material as LitMaterial).normalMap = texture;
    const tipped = await shot(32, 18);
    noErrors();
    let changed = 0;
    for (let i = 0; i < flat.grid.length; i += 3) if (Math.abs(flat.grid[i] - tipped.grid[i]) + Math.abs(flat.grid[i + 1] - tipped.grid[i + 1]) > 0.08) changed++;
    if (changed < 6) throw new Error(`the normal map changed ${changed} cells: ${rows(flat)} // ${rows(tipped)}`);
    object.destroy();
    await settle(engine, 4);
    noErrors();
})

setTimeout(end, 500)
