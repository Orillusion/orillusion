import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, Engine3D, LitMaterial, MeshRenderer, Object3D, PassType, PlaneGeometry, PointLight, Scene3D, Vector3, View3D } from '@orillusion/core';
import { ClusterRenderer, clusterMeshFromGeometry } from '@orillusion/cluster';
import { SphereGeometry } from '@orillusion/core';
import { Baseline, captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// A cluster renderer in the passes that are off by default: the depth prepass, per-object
// motion vectors, point light shadows, and next to meshes the engine culls on the GPU.

const engine: Engine3D = await createVisualEngine({ render: { gpuCull: true, objectMotionVectors: true, zPrePass: true } });
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 400).replace(/[=?&;]/g, ' ')));
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 500);
camera.lookAt(new Vector3(0, 9, 0.01), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;

const lightObject = new Object3D();
lightObject.y = 6;
const light = lightObject.addComponent(PointLight);
light.intensity = 0.3;
light.range = 30;
light.castShadow = true;
scene.addChild(lightObject);

const lit = (r: number, g: number, b: number) => { const m = new LitMaterial(); m.baseColor = new Color(r, g, b, 1); m.metallic = 0; m.roughness = 0.9; return m; };
const floorObject = new Object3D();
const floor = floorObject.addComponent(MeshRenderer);
floor.geometry = new PlaneGeometry(40, 40);
floor.material = lit(0.8, 0.8, 0.8);
scene.addChild(floorObject);

// a plain mesh, which the engine's own GPU culling draws
const boxObject = new Object3D();
const box = boxObject.addComponent(MeshRenderer);
box.geometry = new BoxGeometry(1, 1, 1);
box.material = lit(0.1, 0.1, 1);
boxObject.x = -4; boxObject.y = 0.5;
scene.addChild(boxObject);

const mesh = clusterMeshFromGeometry(new SphereGeometry(1, 96, 64));
const object = new Object3D();
const renderer = object.addComponent(ClusterRenderer);
renderer.clusterMesh = mesh;
renderer.material = lit(1, 0.1, 0.1);
// beside the light, so that its shadow lies beside it on the floor
object.x = 3; object.y = 2.5;
scene.addChild(object);
engine.startRenderView(view);
await settle(engine, 12);

const shot = async (): Promise<Baseline> => { await settle(engine, 10); return captureGrid(engine, view, 32, 18); };
const cell = (b: Baseline, x: number, y: number) => [0, 1, 2].map(c => b.grid[(y * b.cols + x) * 3 + c]);
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };
const count = (b: Baseline, is: (c: number[]) => boolean) => { let n = 0; for (let y = 0; y < b.rows; y++) for (let x = 0; x < b.cols; x++) if (is(cell(b, x, y))) n++; return n; };
const isRed = (c: number[]) => c[0] > 0.15 && c[0] > c[1] * 2.5, isBlue = (c: number[]) => c[2] > 0.1 && c[2] > c[0] * 1.3;
const rows = (b: Baseline, channel = 0) => Array.from({ length: b.rows }, (_, y) => Array.from({ length: b.cols }, (_, x) => Math.min(9, Math.round(cell(b, x, y)[channel] * 9))).join('')).join(' / ');

await test('a geometry of the engine becomes a cluster mesh', async () => {
    if (mesh.triangleCount < 96 * 64) throw new Error(`${mesh.triangleCount} triangles`);
    if (mesh.levels < 3) throw new Error(`${mesh.levels} levels`);
    if (Math.abs(mesh.sphere[3] - 1) > 0.2) throw new Error(`radius ${mesh.sphere[3]}`);
})

await test('drawn with depth prepass, motion vectors and GPU culling of the other meshes on', async () => {
    const picture = await shot();
    noErrors();
    if (count(picture, isRed) < 6) throw new Error('no sphere: ' + rows(picture, 1) + ' // ' + rows(picture, 2));
    if (count(picture, isBlue) < 1) throw new Error('no box: ' + rows(picture, 2));
    for (const type of [PassType.COLOR, PassType.DEPTH, PassType.VELOCITY]) {
        const pass = renderer.material.getPass(type)?.[0];
        if (!pass?.pipeline || !pass.defineValue['USE_VERTEX_PULL']) throw new Error(`pass ${PassType[type]} does not pull its vertices`);
    }
    // the box keeps its vertex buffers
    expect(!!box.material.getPass(PassType.COLOR)[0].defineValue['USE_VERTEX_PULL']).tobe(false);
})

await test('casts a shadow from a point light', async () => {
    const withShadow = await shot();
    renderer.castShadow = false;
    const without = await shot();
    noErrors();
    let shadowed = 0;
    for (let y = 0; y < 18; y++) for (let x = 0; x < 32; x++) {
        if (isRed(cell(without, x, y)) || isBlue(cell(without, x, y))) continue;
        if (cell(withShadow, x, y)[1] < cell(without, x, y)[1] - 0.08) shadowed++;
    }
    if (shadowed < 4) throw new Error(`no shadow, ${shadowed} darker cells: ${rows(withShadow, 1)} // ${rows(without, 1)}`);
    renderer.castShadow = true;
})

await test('moving the object moves what is drawn', async () => {
    const half = (b: Baseline, from: number) => { let n = 0; for (let y = 0; y < b.rows; y++) for (let x = from; x < from + 16; x++) if (isRed(cell(b, x, y))) n++; return n; };
    const before = await shot();
    object.x = -3; object.z = 2;
    const after = await shot();
    noErrors();
    if (!(half(before, 16) > 3 && half(before, 0) === 0)) throw new Error(`expected on the right: ${half(before, 0)} | ${half(before, 16)} ` + rows(before, 1));
    if (!(half(after, 0) > 3 && half(after, 16) === 0)) throw new Error(`expected on the left: ${half(after, 0)} | ${half(after, 16)} ` + rows(after, 1));
    object.destroy();
    await settle(engine, 6);
    noErrors();
})

setTimeout(end, 500)
