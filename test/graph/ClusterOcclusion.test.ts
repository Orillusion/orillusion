import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, Engine3D, Matrix4, MeshRenderer, Object3D, Scene3D, SphereGeometry, UnLitMaterial, Vector3, View3D } from '@orillusion/core';
import { ClusterRenderer, clusterMeshFromGeometry } from '@orillusion/cluster';
import { captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// A cluster renderer leaves out what is hidden behind the opaque scene, and draws it in
// the very frame it comes into view.

const engine: Engine3D = await createVisualEngine({});
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 400).replace(/[=?&;]/g, ' ')));
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(60, 320 / 180, 0.5, 500);
camera.lookAt(new Vector3(0, 0, 20), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;

// A wall 15 in front of the camera, and a row of balls 10 behind the wall: the five in
// the middle are behind it, the two at the ends beside it, the two between half and half.
const wallObject = new Object3D();
const wall = wallObject.addComponent(MeshRenderer);
wall.geometry = new BoxGeometry(14, 12, 0.5);
const grey = new UnLitMaterial();
grey.baseColor = new Color(0.3, 0.3, 0.3, 1);
wall.material = grey;
wallObject.z = 5;
scene.addChild(wallObject);

const object = new Object3D();
const renderer = object.addComponent(ClusterRenderer);
renderer.clusterMesh = clusterMeshFromGeometry(new SphereGeometry(1.4, 96, 64));
const red = new UnLitMaterial();
red.baseColor = new Color(1, 0, 0, 1);
renderer.material = red;
// The finest clusters, small as the picture is.
renderer.errorThreshold = 0.01;
renderer.setInstances([-16, -12, -8, -4, 0, 4, 8, 12, 16].map(x => {
    const m = new Matrix4().identity();
    m.rawData[12] = x; m.rawData[14] = -5;
    return m;
}));
scene.addChild(object);
engine.startRenderView(view);
await settle(engine, 12);

const shot = async (frames = 8) => { await settle(engine, frames); return captureGrid(engine, view, 32, 18); };

await test('what is behind a wall is left out, and the picture is the same', async () => {
    const withIt = await shot();
    const stats = (await renderer.readStats())!;
    noErrors();
    renderer.occlusionCulling = false;
    const without = await shot();
    const all = (await renderer.readStats())!;
    renderer.occlusionCulling = true;
    noErrors();
    expect(stats.occludedInstances).tobe(5);
    expect(all.occludedInstances + all.occludedClusters + all.late).tobe(0);
    if (!(stats.triangles < all.triangles * 0.5 && stats.triangles > all.triangles * 0.2)) throw new Error(`${stats.triangles} triangles drawn of ${all.triangles}`);
    // Once it has settled nothing waits for the second look.
    expect(stats.late).tobe(0);
    const diff = compareGrids(withIt, without);
    if (diff.max > 0.004) throw new Error(`the picture differs by ${diff.max.toFixed(4)}`);
})

await test('what comes into view is drawn in the same frame, by the second look', async () => {
    await settle(engine, 6);
    // The wall goes; the frame after is looked at and no other.
    const original = renderer.cullLate.bind(renderer);
    let stopped: () => void;
    const frame = new Promise<void>(resolve => stopped = resolve);
    renderer.cullLate = (v: View3D, c: any) => {
        const drawn = original(v, c);
        if (drawn) { engine.pause(); renderer.cullLate = original; stopped(); }
        return drawn;
    };
    wallObject.y = 1000;
    await frame;
    await new Promise(r => setTimeout(r, 100));
    const stats = (await renderer.readStats())!;
    const first = await captureGrid(engine, view, 32, 18);
    engine.resume();
    renderer.occlusionCulling = false;
    const plain = await shot();
    const all = (await renderer.readStats())!;
    renderer.occlusionCulling = true;
    noErrors();
    // The first look still had the wall in its pyramid; the second found all of it.
    if (!(stats.late > 0)) throw new Error('nothing was drawn by the second look');
    expect(stats.occludedInstances).tobe(0);
    expect(stats.occludedClusters).tobe(0);
    expect(stats.triangles).tobe(all.triangles);
    const diff = compareGrids(first, plain);
    if (diff.max > 0.004) throw new Error(`the picture of that frame differs by ${diff.max.toFixed(4)}`);
    // And a frame on the first look draws it all.
    const settled = await shot();
    const later = (await renderer.readStats())!;
    expect(later.late).tobe(0);
    expect(later.triangles).tobe(all.triangles);
    if (compareGrids(settled, plain).max > 0.004) throw new Error('the picture differs once settled');
})

await test('the balls hide each other: a ball in front of another', async () => {
    // One large ball before the middle of the row, of the renderer itself.
    const m = new Matrix4().identity();
    m.rawData[0] = m.rawData[5] = m.rawData[10] = 4;
    m.rawData[14] = 6;
    const matrices = [m, ...[-4, 0, 4].map(x => {
        const each = new Matrix4().identity();
        each.rawData[12] = x; each.rawData[14] = -5;
        return each;
    })];
    renderer.setInstances(matrices);
    const withIt = await shot(10);
    const stats = (await renderer.readStats())!;
    renderer.occlusionCulling = false;
    const without = await shot();
    renderer.occlusionCulling = true;
    noErrors();
    if (!(stats.occludedInstances >= 1)) throw new Error('the ball behind the large one was drawn');
    if (compareGrids(withIt, without).max > 0.004) throw new Error('the picture differs');
})

await test('of an instance that is half behind the wall, the clusters behind it are left out', async () => {
    wallObject.y = 0;
    const m = new Matrix4().identity();
    m.rawData[0] = m.rawData[5] = m.rawData[10] = 3;
    m.rawData[12] = 8; m.rawData[14] = -5;
    renderer.setInstances([m]);
    const withIt = await shot(10);
    const stats = (await renderer.readStats())!;
    renderer.occlusionCulling = false;
    const without = await shot();
    const all = (await renderer.readStats())!;
    renderer.occlusionCulling = true;
    noErrors();
    expect(stats.occludedInstances).tobe(0);
    if (!(stats.occludedClusters > 0 && stats.triangles < all.triangles * 0.7)) throw new Error(`${stats.occludedClusters} clusters left out, ${stats.triangles} triangles drawn of ${all.triangles}`);
    if (compareGrids(withIt, without).max > 0.004) throw new Error('the picture differs');
})

await test('without draws that start at an instance of their own nothing is left out, and nothing breaks', async () => {
    ClusterRenderer.noFirstInstance = true;
    const other = new Object3D();
    const second = other.addComponent(ClusterRenderer);
    second.clusterMesh = renderer.clusterMesh;
    second.material = red.clone();
    const m = new Matrix4().identity();
    m.rawData[14] = -5;
    second.setInstances([m]);
    object.transform.enable = false;
    scene.addChild(other);
    await settle(engine, 8);
    const stats = (await second.readStats())!;
    ClusterRenderer.noFirstInstance = false;
    noErrors();
    expect(stats.occludedInstances).tobe(0);
    if (!(stats.clusters > 0)) throw new Error('nothing drawn');
    other.destroy();
})

setTimeout(end, 500)
