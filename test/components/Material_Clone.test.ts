import { test, expect, end } from '../util'
import { BlendMode, BoxGeometry, CameraUtil, Color, Engine3D, GPUCullMode, InstanceDrawComponent, LitMaterial, MeshRenderer, Object3D, Scene3D, Uint8ArrayTexture, Vector3, View3D } from '@orillusion/core';
import { captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// What a material carries besides its colours: how it is drawn. glTF instancing and material
// variants clone materials, so a clone that forgets this draws foliage one-sided and glass opaque.

const engine: Engine3D = await createVisualEngine({});
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));

await test('LitMaterial.clone keeps the render state and the transmission values', async () => {
    const source = new LitMaterial();
    source.cullMode = GPUCullMode.none;
    source.blendMode = BlendMode.ALPHA;
    source.transparent = true;
    source.depthWriteEnabled = false;
    source.alphaCutoff = 0.3;
    source.transmissionFactor = 0.7;
    source.thicknessFactor = 2.5;
    const order = source.shader.getDefaultColorShader().renderOrder;
    const clone = source.clone() as LitMaterial;
    expect(clone.cullMode).tobe(GPUCullMode.none);
    expect(clone.blendMode).tobe(BlendMode.ALPHA);
    expect(clone.transparent).tobe(true);
    expect(clone.depthWriteEnabled).tobe(false);
    expect(clone.shader.getDefaultColorShader().renderOrder).tobe(order);
    expect(clone.transmissionFactor).toSubequal(0.7, 1e-6);
    expect(clone.thicknessFactor).toSubequal(2.5, 1e-6);
    // and a plain material's clone is still a plain one
    const plain = new LitMaterial().clone() as LitMaterial;
    expect(plain.cullMode).tobe(GPUCullMode.back);
    expect(plain.transparent).tobe(false);
})

await test('a base colour texture in an sRGB format is not decoded a second time by the shader', async () => {
    const material = new LitMaterial();
    const define = () => !!(material.shader.getDefaultColorShader() as any).defineValue['USE_SRGB_ALBEDO'];
    const texture = new Uint8ArrayTexture().create(8, 1, new Uint8Array(32).fill(128), false, engine.context3D);
    material.baseMap = texture;
    expect(define()).tobe(false);
    // what KTX2Loader hands out for an sRGB file on a device with ASTC, BC7 or ETC2
    for (const format of ['astc-4x4-unorm-srgb', 'bc7-rgba-unorm-srgb', 'etc2-rgba8unorm-srgb', 'rgba8unorm-srgb']) {
        const compressed: any = Object.create(texture);
        compressed.format = format;
        material.baseMap = compressed;
        expect(define()).tobe(true);
    }
    material.baseMap = texture;
    expect(define()).tobe(false);
})

await test('InstanceDrawComponent.reset takes in children added since, more than it started with', async () => {
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, 320 / 180, 0.1, 200);
    camera.lookAt(new Vector3(0, 10, 16), new Vector3(0, 0, 0));
    const view = new View3D();
    view.scene = scene; view.camera = camera;
    // Each holder its own: a destroyed holder takes what only it used along.
    const make = () => {
        const material = new LitMaterial();
        material.baseColor = new Color(0.9, 0.5, 0.2, 1); material.metallic = 0;
        material.emissiveColor = new Color(0.6, 0.3, 0.1, 1); material.emissiveIntensity = 1;
        return { geometry: new BoxGeometry(1, 1, 1), material };
    };
    let { geometry, material } = make();
    const add = (root: Object3D, i: number) => {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = geometry; mr.material = material;
        o.x = (i % 8 - 3.5) * 2; o.z = (Math.floor(i / 8) - 2) * 2;
        root.addChild(o);
    };
    // Reference: a holder that starts with all 40.
    const all = new Object3D();
    for (let i = 0; i < 40; i++) add(all, i);
    scene.addChild(all);
    all.addComponent(InstanceDrawComponent);
    engine.startRenderView(view);
    await settle(engine, 10);
    const reference = await captureGrid(engine, view, 32, 18);
    scene.removeChild(all);
    all.destroy();

    // The same 40, of which the holder knew two when it started.
    ({ geometry, material } = make());
    const grown = new Object3D();
    for (let i = 0; i < 4; i++) add(grown, i);
    scene.addChild(grown);
    const group = grown.addComponent(InstanceDrawComponent);
    await settle(engine, 6);
    for (let i = 4; i < 40; i++) add(grown, i);
    group.reset();
    await settle(engine, 10);
    const shot = await captureGrid(engine, view, 32, 18);
    if (errors.length) throw new Error(`GPU error: ${errors[0]}`);
    const range = Math.max(...reference.grid) - Math.min(...reference.grid);
    if (range < 0.1) throw new Error(`flat reference (range ${range.toFixed(3)})`);
    const d = compareGrids(reference, shot);
    const lit = (b: any) => { let n = 0; for (let i = 0; i < b.grid.length; i += 3) if (b.grid[i] > 0.15) n++; return n; };
    if (d.max > 0.02) throw new Error(`differs from a holder that started with all of them: max ${d.max.toFixed(4)} at ${d.worstCell}; cells showing boxes ${lit(reference)} against ${lit(shot)}`);
})

engine.dispose();
setTimeout(end, 500)
