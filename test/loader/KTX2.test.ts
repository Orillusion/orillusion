import { test, expect, end } from '../util'
import {
    BasisTranscoder, CameraUtil, CompressedTexture2D, Engine3D, GPUTextureFormat, KTX2Loader, LitMaterial, MeshRenderer, Object3D, PlaneGeometry, Scene3D,
    UnLitMaterial, Vector3, View3D,
} from '@orillusion/core';
import { buildKTX2QuadGLB } from '@samples/utils/GLBBuilder';
import { captureGrid, createVisualEngine, GRID_COLS, GRID_ROWS, settle } from '../visual/VisualHarness';

// Fixtures: Basis Universal sample textures (three.js examples/textures/compressed).
const ETC1S = '/test/assets/ktx2/etc1s_512_mips.ktx2';             // 512x512, ETC1S, 10 mip levels
const UASTC = '/test/assets/ktx2/uastc_zstd_1000x1392.ktx2';       // 1000x1392, UASTC + Zstandard, 1 level
BasisTranscoder.transcoderPath = '/packages/basis/';

const engine = await createVisualEngine();
const caps = engine.context3D.textureCompression;
console.log('[ktx2] device texture compression:', JSON.stringify(caps));
const fetchBuffer = async (url: string) => (await fetch(url)).arrayBuffer();

/** GPU format family the loader must choose on this device. */
function expectedFamily(isUASTC: boolean): string {
    const order = isUASTC ? [['astc', 'astc-4x4'], ['bc', 'bc7'], ['etc2', 'etc2']] : [['etc2', 'etc2'], ['bc', 'bc7'], ['astc', 'astc-4x4']];
    for (const [cap, family] of order) if ((caps as any)[cap]) return family;
    return 'rgba8unorm';
}

await test('BasisTranscoder.pickTarget follows device support, payload type and block alignment', async () => {
    const all = { astc: true, bc: true, etc2: true };
    expect(BasisTranscoder.pickTarget(true, true, 512, 512, all)).tobe('astc-4x4');
    expect(BasisTranscoder.pickTarget(true, true, 512, 512, { bc: true, etc2: true })).tobe('bc7');
    expect(BasisTranscoder.pickTarget(true, false, 512, 512, { etc2: true })).tobe('etc2-rgb8');
    expect(BasisTranscoder.pickTarget(false, true, 512, 512, all)).tobe('etc2-rgba8');
    expect(BasisTranscoder.pickTarget(false, false, 512, 512, all)).tobe('etc2-rgb8');
    expect(BasisTranscoder.pickTarget(false, false, 512, 512, { bc: true })).tobe('bc7');
    expect(BasisTranscoder.pickTarget(false, false, 512, 512, {})).tobe('rgba8');
    // Block formats need a size that is a multiple of 4.
    expect(BasisTranscoder.pickTarget(true, false, 510, 512, all)).tobe('rgba8');
    expect(BasisTranscoder.pickTarget(false, false, 512, 30, all)).tobe('rgba8');
})

await test('KTX2Loader.isKTX2 recognises the file identifier', async () => {
    expect(KTX2Loader.isKTX2(await fetchBuffer(ETC1S))).tobe(true);
    expect(KTX2Loader.isKTX2(new Uint8Array(64))).tobe(false);
    expect(KTX2Loader.isKTX2(new Uint8Array(4))).tobe(false);
})

await test('ETC1S .ktx2 loads as a compressed GPU texture with its full mip chain', async () => {
    const tex = await engine.res.loadKTX2Texture(ETC1S);
    expect(tex instanceof CompressedTexture2D).tobe(true);
    expect(tex.width).tobe(512); expect(tex.height).tobe(512);
    expect(tex.mipmapCount).tobe(10);
    const gpu = tex.getGPUTexture();
    expect(gpu.width).tobe(512); expect(gpu.height).tobe(512);
    expect(gpu.mipLevelCount).tobe(10);
    const family = expectedFamily(false);
    console.log('[ktx2] ETC1S ->', gpu.format, tex.gpuByteLength, 'bytes');
    expect((gpu.format as string).startsWith(family)).tobe(true);
    expect(tex.isCompressed).tobe(family !== 'rgba8unorm');
    // A compressed chain is well below the 512*512*4*4/3 bytes of RGBA8 with mips.
    if (tex.isCompressed) expect(tex.gpuByteLength < 512 * 512 * 4 * 0.4).tobe(true);
    // The pool returns the same texture for the same url + color space.
    expect(await engine.res.loadKTX2Texture(ETC1S) === tex).tobe(true);
})

await test('UASTC + Zstandard .ktx2 loads with the device\'s preferred UASTC target', async () => {
    const tex = await engine.res.loadKTX2Texture(UASTC);
    const gpu = tex.getGPUTexture();
    expect(gpu.width).tobe(1000); expect(gpu.height).tobe(1392);
    expect(gpu.mipLevelCount).tobe(1);
    console.log('[ktx2] UASTC ->', gpu.format, tex.gpuByteLength, 'bytes');
    expect((gpu.format as string).startsWith(expectedFamily(true))).tobe(true);
})

await test('colorSpace selects the sRGB or the linear variant of the GPU format', async () => {
    const srgb = await engine.res.loadKTX2Texture(ETC1S, undefined, 'srgb');
    const linear = await engine.res.loadKTX2Texture(ETC1S, undefined, 'linear');
    expect((srgb.format as string).endsWith('-srgb')).tobe(true);
    expect((linear.format as string).endsWith('-srgb')).tobe(false);
    expect(srgb !== linear).tobe(true);
})

await test('a device without compressed formats gets RGBA8 levels of the right size', async () => {
    const result = await BasisTranscoder.transcode(await fetchBuffer(ETC1S), {});
    expect(result.target).tobe('rgba8');
    expect(result.levels.length).tobe(10);
    expect(result.levels[0].data.byteLength).tobe(512 * 512 * 4);
    expect(result.levels[9].width).tobe(1);
    expect(result.levels[9].data.byteLength).tobe(4);
    const tex = new CompressedTexture2D().create(GPUTextureFormat.rgba8unorm, result.levels, engine.context3D);
    expect(tex.isCompressed).tobe(false);
    expect(tex.getGPUTexture().mipLevelCount).tobe(10);
})

await test('invalid data is rejected with an error instead of hanging', async () => {
    let message = '';
    try { await KTX2Loader.parse(new Uint8Array(256), engine.context3D); } catch (e) { message = e.message; }
    expect(message.includes('not a KTX2 file')).tobe(true);
    // Valid identifier, garbage body: the transcoder must report it.
    const broken = new Uint8Array(await fetchBuffer(ETC1S)).slice(0, 200);
    message = '';
    try { await KTX2Loader.parse(broken, engine.context3D); } catch (e) { message = e.message; }
    expect(message.length > 0).tobe(true);
    // The worker is still usable afterwards.
    const ok = await BasisTranscoder.transcode(await fetchBuffer(ETC1S), caps);
    expect(ok.width).tobe(512);
})

// ---- GPU: the compressed texture must render the same picture as its RGBA8 transcode ----
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 100);
camera.lookAt(new Vector3(0, 0, 4), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;

function quad(texture: CompressedTexture2D, x: number): UnLitMaterial {
    const o = new Object3D();
    const mr = o.addComponent(MeshRenderer);
    mr.geometry = new PlaneGeometry(1.4, 1.4, 1, 1, Vector3.Z_AXIS);
    const m = new UnLitMaterial();
    m.baseMap = texture;
    mr.material = m;
    o.x = x;
    scene.addChild(o);
    return m;
}

// Both quads lie in the z = 0 plane facing the camera, a quarter of the view width apart:
// the right one is the left one shifted by exactly 8 of the 32 grid columns (80 of 320
// pixels), so the cells they cover can be compared pairwise.
const halfWidth = Math.tan((50 / 2) * Math.PI / 180) * 4 * (320 / 180);
const left = quad(engine.res.whiteTexture as any, -halfWidth / 4);
const right = quad(engine.res.whiteTexture as any, halfWidth / 4);
engine.startRenderView(view);

/** Largest difference between the cells of the left quad and the matching cells of the right one. */
async function compareQuads(): Promise<{ max: number, range: number }> {
    await settle(engine, 8);
    const g = await captureGrid(engine, view, 32, 18);
    const cell = (x: number, y: number) => [0, 1, 2].map(k => g.grid[(y * 32 + x) * 3 + k]);
    // The left quad is centred on column 12 and spans 6.75 columns and rows; use the cells fully inside it.
    let max = 0, min = 1, peak = 0;
    for (let y = 6; y < 12; y++) {
        for (let x = 9; x < 15; x++) {
            const a = cell(x, y), b = cell(x + 8, y);
            for (let k = 0; k < 3; k++) { max = Math.max(max, Math.abs(a[k] - b[k])); min = Math.min(min, a[k]); peak = Math.max(peak, a[k]); }
        }
    }
    return { max, range: peak - min };
}

// Every block format the device has is exercised, not only the one the loader prefers.
const families = (['astc', 'bc', 'etc2'] as const).filter(f => caps[f]);
for (const [label, url] of [['ETC1S', ETC1S], ['UASTC', UASTC]]) {
    await test(`${label}: each compressed target [${families.join(', ') || 'none'}] renders the same image as the RGBA8 transcode`, async () => {
        const buffer = await fetchBuffer(url);
        const plain = await BasisTranscoder.transcode(buffer, {});
        expect(plain.target).tobe('rgba8');
        right.baseMap = new CompressedTexture2D().create(GPUTextureFormat.rgba8unorm_srgb, plain.levels, engine.context3D);
        for (const family of families) {
            const result = await BasisTranscoder.transcode(buffer, { [family]: true });
            const format = KTX2Loader.gpuFormat(result.target, true);
            if (!(format as string).startsWith(family === 'bc' ? 'bc7' : family)) throw new Error(`asked for ${family}, got ${format}`);
            left.baseMap = new CompressedTexture2D().create(format, result.levels, engine.context3D);
            const { max, range } = await compareQuads();
            const report = `${label} ${format} vs rgba8: max cell diff ${max.toFixed(4)}, range ${range.toFixed(3)}`;
            console.log('[ktx2] ' + report);
            // The quads must show the texture (not a flat fallback colour)...
            if (range < 0.1) throw new Error('quads look flat — ' + report);
            // ...and agree with each other. UASTC targets and ETC1S -> ETC2 are (near) exact.
            // ETC1S -> BC7 / ASTC is a re-encode whose error grows in the small mip levels a
            // quad of this size samples (measured 0.007 at level 0, 0.06 at the 64x64 level,
            // identical for BC7 and ASTC), so those two get a wider limit; a wrong upload
            // layout would be far beyond either.
            const limit = label === 'ETC1S' && family !== 'etc2' ? 0.09 : 0.04;
            if (max > limit) throw new Error(`compressed and RGBA8 quads differ (limit ${limit}) — ` + report);
        }
        // Guard against a false green: a different texture on one side must be noticed.
        left.baseMap = engine.res.whiteTexture;
        const changed = await compareQuads();
        if (changed.max < 0.1) throw new Error(`comparison did not notice a different texture (max ${changed.max.toFixed(4)})`);
    })
}

await test('glTF KHR_texture_basisu: the KTX2 image becomes the material\'s base color map', async () => {
    const blob = buildKTX2QuadGLB(await fetchBuffer(ETC1S));
    const root = await engine.res.loadGltf(URL.createObjectURL(blob));
    const mr = root.getComponentsInChild(MeshRenderer)[0];
    const baseMap = (mr.material as LitMaterial).baseMap as CompressedTexture2D;
    expect(baseMap instanceof CompressedTexture2D).tobe(true);
    expect(baseMap.width).tobe(512);
    expect(baseMap.getGPUTexture().mipLevelCount).tobe(10);
    // Base color is color data: hardware sRGB decode.
    expect((baseMap.format as string).endsWith('-srgb')).tobe(true);
    expect((baseMap.format as string).startsWith(expectedFamily(false))).tobe(true);
    // It renders without GPU validation errors (the test wrapper fails on any).
    root.y = 5;
    scene.addChild(root);
    await settle(engine, 5);
})

engine.dispose();
setTimeout(end, 500)
