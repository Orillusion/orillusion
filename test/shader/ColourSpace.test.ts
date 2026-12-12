import { test, expect, end } from '../util'
import { BitmapTexture2D, CameraUtil, Engine3D, MeshRenderer, Object3D, PlaneGeometry, Scene3D, ShaderLib, UnLitMaterial, Vector3, View3D } from '@orillusion/core';
import { captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// Colours on their way from a picture to the screen, and the places in the engine's
// shaders that an application patches to blend in screen colours.

const engine: Engine3D = await createVisualEngine({});
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 100);
camera.lookAt(new Vector3(0, 2, 0.01), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;
engine.startRenderView(view);

await test('an unlit material decodes a picture as the graphics card does', async () => {
    // the same picture twice: decoded by the shader, and by the card (an sRGB texture)
    for (const rgb of [[124, 125, 109], [8, 40, 230]]) {
        const canvas = new OffscreenCanvas(8, 8);
        const g = canvas.getContext('2d')!;
        g.fillStyle = `rgb(${rgb.join()})`;
        g.fillRect(0, 0, 8, 8);
        const blob = await canvas.convertToBlob();
        const shown: number[][] = [];
        for (const colorSpace of ['linear', 'srgb'] as const) {
            const texture = new BitmapTexture2D(true, engine.context3D, colorSpace);
            await texture.loadFromBlob(blob);
            const object = new Object3D();
            const renderer = object.addComponent(MeshRenderer);
            renderer.geometry = new PlaneGeometry(20, 20);
            const material = new UnLitMaterial();
            material.baseMap = texture;
            if (colorSpace === 'srgb') material.shader.setDefine('USE_SRGB_ALBEDO', true);
            renderer.material = material;
            scene.addChild(object);
            await settle(engine, 10);
            const picture = await captureGrid(engine, view, 4, 4);
            shown.push([0, 1, 2].map(c => picture.grid[(1 * 4 + 1) * 3 + c]));
            object.destroy();
            await settle(engine, 2);
        }
        if (!(shown[1][2] > 0.02)) throw new Error(`nothing drawn: ${shown[1]}`);
        for (let c = 0; c < 3; c++) if (Math.abs(shown[0][c] - shown[1][c]) > 0.004) throw new Error(`${rgb}: the shader shows ${shown[0]}, the card ${shown[1]}`);
    }
})

await test('a cube of six pictures is decoded when sampled, unless it is said to hold data', async () => {
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    const faces = async (): Promise<string[]> => {
        const urls: string[] = [];
        for (let i = 0; i < 6; i++) {
            const canvas = new OffscreenCanvas(64, 64);
            const g = canvas.getContext('2d')!;
            g.fillStyle = `rgb(${40 * i}, 120, 200)`;
            g.fillRect(0, 0, 64, 64);
            urls.push(URL.createObjectURL(await canvas.convertToBlob()));
        }
        return urls;
    };
    const pictures = await engine.res.loadTextureCubeMaps(await faces());
    const data = await engine.res.loadTextureCubeMaps(await faces(), 'linear');
    await settle(engine, 4);
    expect(pictures.format).tobe('rgba8unorm-srgb');
    expect(data.format).tobe('rgba8unorm');
    if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
})

await test('the lines an application patches to keep the colour buffer in screen colours are where they were', async () => {
    // orillusion-gis replaces text at these places; tell it before one of them changes
    const anchors: [string, string][] = [
        ['Common_frag', 'frag();'],
        ['sky_fs_frag_wgsl', 'fragmentOutput.color = o_Target ;'],
        ['earthatm_fs_wgsl', 'color = pow(color, vec3<f32>(2.2));'],
        ['Quad_opaque_frag_wgsl', 'return FragmentOutput(color);'],
        ['Quad_premultiply_frag_wgsl', 'return FragmentOutput(color);'],
        // and here to tone map each light on its own, with TonemapPost off
        ['LightingFunction_frag', 'lighting = lighting * att;'],
    ];
    for (const [chunk, line] of anchors) {
        const code = ShaderLib.getShader(chunk);
        if (!code) throw new Error(`no chunk ${chunk}`);
        expect(code.split(line).length - 1).tobe(1);
    }
})

setTimeout(end, 500)
