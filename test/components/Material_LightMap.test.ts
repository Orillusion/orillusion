import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, GeometryBase, Color, Engine3D, LitMaterial, MeshRenderer, Object3D, PlaneGeometry, Scene3D, Uint8ArrayTexture, Vector3, View3D, VertexAttributeName } from '@orillusion/core';
import { Baseline, captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// LitMaterial.lightMap: baked light on the second UV set, added to the ambient diffuse light.

const engine: Engine3D = await createVisualEngine({});
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 400).replace(/[=?&;]/g, ' ')));
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 200);
camera.lookAt(new Vector3(0, 10, 0.01), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;
// No light and no sky: what shows is the light map.
const material = new LitMaterial();
material.baseColor = new Color(1, 1, 1, 1); material.roughness = 1; material.metallic = 0;
const plane = new Object3D();
const renderer = plane.addComponent(MeshRenderer);
const geometry = new PlaneGeometry(12, 6.75);
renderer.geometry = geometry;
renderer.material = material;
scene.addChild(plane);
engine.startRenderView(view);
await settle(engine, 8);

// Left half red, right half green.
const R = [255, 0, 0, 255], G = [0, 255, 0, 255];
const texture = new Uint8ArrayTexture().create(8, 1, new Uint8Array([...R, ...R, ...R, ...R, ...G, ...G, ...G, ...G]), false, engine.context3D);
const shot = async (): Promise<Baseline> => { await settle(engine, 6); return captureGrid(engine, view, 16, 9); };
const cell = (b: Baseline, x: number, y = 4) => [0, 1, 2].map(c => b.grid[(y * b.cols + x) * 3 + c]);
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };

const dark = await shot();

await test('without a light map and without lights the plane is dark', async () => {
    const c = cell(dark, 4);
    if (Math.max(...c) > 0.05) throw new Error(`expected dark, got ${c.map(v => v.toFixed(3))}`);
})

await test('the light map lights the surface through its base colour', async () => {
    material.lightMap = texture;
    expect(material.lightMap).tobe(texture);
    const lit = await shot();
    noErrors();
    const a = cell(lit, 2), b = cell(lit, 13);
    const sides = `${a.map(v => v.toFixed(3))} | ${b.map(v => v.toFixed(3))}`;
    // one half red and the other green (which is which depends on the plane's UV direction; the tone curve mixes a little of each into the other)
    const redGreen = a[0] > 0.1 && a[0] > a[1] * 3 && b[1] > 0.1 && b[1] > b[0] * 3;
    const greenRed = a[1] > 0.1 && a[1] > a[0] * 3 && b[0] > 0.1 && b[0] > b[1] * 3;
    if (!redGreen && !greenRed) throw new Error(`expected a red and a green half, got ${sides}`);

    material.baseColor = new Color(0.25, 0.25, 0.25, 1);
    const dim = await shot();
    const bright = Math.max(...cell(lit, 3)), dimmed = Math.max(...cell(dim, 3));
    if (!(dimmed < bright * 0.6)) throw new Error(`a darker base colour did not darken it: ${bright.toFixed(3)} -> ${dimmed.toFixed(3)}`);
    material.baseColor = new Color(1, 1, 1, 1);
})

await test('it is mapped with the second UV set', async () => {
    const before = await shot();
    // Mirror UV1 only: the halves swap. UV0 stays as it was.
    const uv1 = geometry.getAttribute(VertexAttributeName.TEXCOORD_1).data as Float32Array;
    for (let i = 0; i < uv1.length; i += 2) uv1[i] = 1 - uv1[i];
    geometry.vertexBuffer.upload(VertexAttributeName.TEXCOORD_1, geometry.getAttribute(VertexAttributeName.TEXCOORD_1));
    const after = await shot();
    noErrors();
    const a0 = cell(before, 2), a1 = cell(after, 2);
    if (!((a0[0] > a0[1]) !== (a1[0] > a1[1]))) throw new Error(`the halves did not swap: ${a0.map(v => v.toFixed(3))} -> ${a1.map(v => v.toFixed(3))}`);
})

await test('intensity scales it; null removes it', async () => {
    const one = Math.max(...cell(await shot(), 3));
    material.lightMapIntensity = 0.3;
    const less = Math.max(...cell(await shot(), 3));
    noErrors();
    if (!(less < one * 0.7)) throw new Error(`intensity 0.3: ${one.toFixed(3)} -> ${less.toFixed(3)}`);
    material.lightMap = null;
    expect(material.lightMap).tobe(null);
    const c = cell(await shot(), 3);
    noErrors();
    if (Math.max(...c) > 0.05) throw new Error(`expected dark again, got ${c.map(v => v.toFixed(3))}`);
})

await test('a clone keeps the light map and its intensity', async () => {
    material.lightMapIntensity = 1;
    material.lightMap = texture;
    const original = await shot();
    material.lightMapIntensity = 0.3;
    const dimmed = await shot();
    const clone = material.clone() as LitMaterial;
    expect(clone.lightMap).tobe(texture);
    expect(clone.lightMapIntensity).tobe(0.3);
    renderer.material = clone;
    const cloned = await shot();
    noErrors();
    for (const x of [2, 13]) {
        const a = cell(dimmed, x), b = cell(cloned, x);
        for (let c = 0; c < 3; c++) if (Math.abs(a[c] - b[c]) > 0.02) throw new Error(`the clone looks different at ${x}: ${a.map(v => v.toFixed(3))} | ${b.map(v => v.toFixed(3))}`);
    }
    if (!(Math.max(...cell(cloned, 3)) < Math.max(...cell(original, 3)) * 0.7)) throw new Error('the clone lost the intensity');
    renderer.material = material;
    material.lightMapIntensity = 1;
})

await test('a mesh without a second UV set is mapped with its first', async () => {
    // The same plane, without TEXCOORD_1.
    const bare = new GeometryBase();
    bare.setIndices(new Uint16Array([0, 2, 1, 1, 2, 3]));
    bare.setAttribute(VertexAttributeName.position, new Float32Array([-6, 0, -3.375, 6, 0, -3.375, -6, 0, 3.375, 6, 0, 3.375]));
    bare.setAttribute(VertexAttributeName.normal, new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]));
    bare.setAttribute(VertexAttributeName.uv, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]));
    bare.addSubGeometry({ indexStart: 0, indexCount: 6, vertexStart: 0, vertexCount: 0, firstStart: 0, index: 0, topology: 0 });
    const single = new LitMaterial();
    single.baseColor = new Color(1, 1, 1, 1); single.roughness = 1; single.metallic = 0;
    single.lightMap = texture;
    renderer.geometry = bare;
    renderer.material = single;
    const lit = await shot();
    noErrors();
    const a = cell(lit, 2), b = cell(lit, 13);
    // Not one texel over the whole mesh: the halves differ.
    if (!((a[0] > a[1] * 3 && b[1] > b[0] * 3) || (a[1] > a[0] * 3 && b[0] > b[1] * 3))) throw new Error(`expected a red and a green half, got ${a.map(v => v.toFixed(3))} | ${b.map(v => v.toFixed(3))}`);
    renderer.geometry = geometry;
    renderer.material = material;
})

engine.dispose();
setTimeout(end, 500)
