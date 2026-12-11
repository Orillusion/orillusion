import { test, expect, end } from '../util'
import { BitmapTexture2D, BoxGeometry, CameraUtil, Color, Engine3D, LitMaterial, MeshRenderer, Object3D, PlaneGeometry, PointLight, Scene3D, UnLitMaterial, Vector3, View3D } from '@orillusion/core';
import { Baseline, captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// Things a map application needs of the engine: point lights under logarithmic depth,
// textures that let go of their decoded image, and the id of the item under the pointer.

const engine: Engine3D = await createVisualEngine({ render: { useLogDepth: true }, pick: { enable: true, mode: 'pixel' } });
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 400).replace(/[=?&;]/g, ' ')));
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
// the proportions of a map: the camera a kilometre up, the far plane much further
camera.perspective(50, 320 / 180, 1, 2e7);
camera.lookAt(new Vector3(0, 1200, 1), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;

const floorObject = new Object3D();
const floor = floorObject.addComponent(MeshRenderer);
floor.geometry = new PlaneGeometry(6000, 6000);
const grey = new LitMaterial();
grey.baseColor = new Color(0.8, 0.8, 0.8, 1); grey.metallic = 0; grey.roughness = 0.9;
floor.material = grey;
scene.addChild(floorObject);

// a red light over the left half, none over the right
const lightObject = new Object3D();
lightObject.x = -500; lightObject.y = 200;
const light = lightObject.addComponent(PointLight);
light.intensity = 6000; light.range = 800;
light.lightColor = new Color(1, 0, 0, 1);
scene.addChild(lightObject);
engine.startRenderView(view);
await settle(engine, 12);

const shot = async (): Promise<Baseline> => { await settle(engine, 8); return captureGrid(engine, view, 16, 9); };
const cell = (b: Baseline, x: number, y = 4) => [0, 1, 2].map(c => b.grid[(y * b.cols + x) * 3 + c]);

await test('a point light lights the floor with logarithmic depth', async () => {
    const on = await shot();
    light.enable = false;
    const off = await shot();
    light.enable = true;
    noErrors();
    // under the light red is added; far from it nothing changes
    const under = cell(on, 3)[0] - cell(off, 3)[0], away = cell(on, 13)[0] - cell(off, 13)[0];
    if (!(under > 0.1)) throw new Error(`no light under the lamp: ${cell(on, 3).map(v => v.toFixed(2))} against ${cell(off, 3).map(v => v.toFixed(2))}`);
    if (!(Math.abs(away) < 0.03)) throw new Error(`light far from the lamp: ${away.toFixed(3)}`);
})

await test('a texture lets go of its image after the upload, and is drawn all the same', async () => {
    const canvas = new OffscreenCanvas(8, 8);
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#00ff00';
    g.fillRect(0, 0, 8, 8);
    // decoded from a file's bytes, as a tile is (a bitmap taken from the canvas itself can
    // not be uploaded on the software renderer of the CI)
    const bitmap = await createImageBitmap(await canvas.convertToBlob());
    const texture = new BitmapTexture2D();
    texture.source = bitmap;
    await settle(engine, 2);
    expect(texture.releaseSource(engine.context3D)).tobe(true);
    expect(texture.releaseSource(engine.context3D)).tobe(false);
    expect(texture.sourceImageData == null).tobe(true);
    bitmap.close();
    const boxObject = new Object3D();
    const box = boxObject.addComponent(MeshRenderer);
    box.geometry = new BoxGeometry(400, 100, 400);
    const unlit = new UnLitMaterial();
    unlit.baseMap = texture;
    box.material = unlit;
    boxObject.x = 500; boxObject.y = 50;
    scene.addChild(boxObject);
    const picture = await shot();
    noErrors();
    const c = cell(picture, 12);
    if (!(c[1] > 0.4 && c[1] > c[0] * 2 && c[1] > c[2] * 2)) throw new Error(`the box is not green: ${c.map(v => v.toFixed(2))}`);
    boxObject.destroy();
})

await test('picking by pixel reports no item id for an ordinary mesh', async () => {
    const compute = (view.pickFire as any)._pickCompute;
    if (!compute) throw new Error('no pixel pick');
    // the answer is read back some frames later; the shader marks a finished one with 2s
    for (let i = 0; i < 30 && compute._outBuffer.outFloat32Array?.[12] !== 2; i++) {
        compute.compute(view);
        await settle(engine, 2);
    }
    noErrors();
    expect(compute._outBuffer.outFloat32Array[12]).tobe(2);
    expect(compute.getPickMeshSubID()).tobe(-1);
})

setTimeout(end, 500)
