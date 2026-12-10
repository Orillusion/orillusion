import { test, expect, end } from '../util'
import {
    BasisTranscoder, CameraUtil, CompressedTexture2D, CompressedTexture2DArray, CompressedTextureCube, CompressedTextureCubeArray, GPUTextureFormat,
    KTX2Container, KTX2Loader, Scene3D, SkyRenderer, Vector3, View3D,
} from '@orillusion/core';
import { PATTERN_LEVELS, PATTERN_SIZE, patternTexel } from '../assets/ktx2/pattern.mjs';
import { captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// KTX2 cube maps, 2D array textures and cube map arrays, with Basis Universal and with raw
// payloads. The fixtures come from test/assets/ktx2/build-fixtures.mjs:
//   UASTC: face / layer i of mip level l is the 64>>l square of the 1000x1392 2D fixture whose
//          top-left texel is ORIGIN(i, l), so the 2D file tells what every image must hold;
//   ETC1S: the small mip levels of a cube map with six different faces. The array fixture holds
//          the same six images as layers, the cube array fixture holds them twice, the second
//          cube with the faces in reverse order;
//   raw:   the image of test/assets/ktx2/pattern.mjs.
const SRC_UASTC = '/test/assets/ktx2/uastc_zstd_1000x1392.ktx2';
const ORIGIN = (image: number, level: number) => [64 + Math.floor(image / 6) * 64 + (image % 6) * 144, 256 + (image % 6) * 160 + level * 64];
BasisTranscoder.transcoderPath = '/packages/basis/';

const engine = await createVisualEngine();
const device = engine.context3D.device;
const caps = engine.context3D.textureCompression;
const fetchBuffer = async (url: string) => (await fetch(url)).arrayBuffer();
const families = (['astc', 'bc', 'etc2'] as const).filter(f => caps[f]);

const srcUASTC = await BasisTranscoder.transcode(await fetchBuffer(SRC_UASTC), {});
/** The six ETC1S images, per mip level, as the transcoder reads them from the cube fixture. */
const etc1sFaces = (await BasisTranscoder.transcode(await fetchBuffer('/test/assets/ktx2/cube_etc1s_64_mips.ktx2'), {})).levels.map(l => l.images);

type Dimension = 'cube' | '2d-array' | 'cube-array';
interface Fixture { name: string; url: string; kind: 'UASTC' | 'ETC1S'; faces: number; layers: number; levels: number; order?: number[] }
const imagesOf = (f: { faces: number, layers: number }) => f.faces * Math.max(f.layers, 1);
const dimensionOf = (f: { faces: number, layers: number }): Dimension => f.faces === 6 ? (f.layers > 0 ? 'cube-array' : 'cube') : '2d-array';

/** RGBA8 pixels every image of every level must decode to. */
function expectedImages(f: Fixture): Uint8Array[][] {
    const out: Uint8Array[][] = [], images = imagesOf(f);
    for (let l = 0; l < f.levels; l++) {
        const size = 64 >> l, row: Uint8Array[] = [];
        for (let i = 0; i < images; i++) {
            if (f.kind === 'ETC1S') { row.push(etc1sFaces[l][f.order ? f.order[i] : i]); continue; }
            const [x0, y0] = ORIGIN(i, l), px = new Uint8Array(size * size * 4), src = srcUASTC.levels[0].data;
            for (let y = 0; y < size; y++) px.set(src.subarray(((y0 + y) * srcUASTC.width + x0) * 4, ((y0 + y) * srcUASTC.width + x0 + size) * 4), y * size * 4);
            row.push(px);
        }
        out.push(row);
    }
    return out;
}

const FIXTURES: Fixture[] = [
    { name: 'cube UASTC', url: '/test/assets/ktx2/cube_uastc_64_mips.ktx2', kind: 'UASTC', faces: 6, layers: 0, levels: 3 },
    { name: 'array UASTC', url: '/test/assets/ktx2/array_uastc_64x4_mips.ktx2', kind: 'UASTC', faces: 1, layers: 4, levels: 3 },
    { name: 'cube array UASTC', url: '/test/assets/ktx2/cubearray_uastc_64x2_mips.ktx2', kind: 'UASTC', faces: 6, layers: 2, levels: 3 },
    { name: 'cube ETC1S', url: '/test/assets/ktx2/cube_etc1s_64_mips.ktx2', kind: 'ETC1S', faces: 6, layers: 0, levels: 7 },
    { name: 'array ETC1S', url: '/test/assets/ktx2/array_etc1s_64x6_mips.ktx2', kind: 'ETC1S', faces: 1, layers: 6, levels: 7 },
    { name: 'cube array ETC1S', url: '/test/assets/ktx2/cubearray_etc1s_64x2_mips.ktx2', kind: 'ETC1S', faces: 6, layers: 2, levels: 7, order: [0, 1, 2, 3, 4, 5, 5, 4, 3, 2, 1, 0] },
];

// ---- a probe that samples the GPU texture directly --------------------------------------
// One 8x8 tile per face / layer, each texel a bilinear sample at uv = (i + 0.5) / 8 of one mip level.
const TILE = 8;
const probeShader = (dimension: Dimension) => { const cube = dimension !== '2d-array'; return /*wgsl*/`
    struct Params { level: f32, pad0: f32, pad1: f32, pad2: f32 };
    @group(0) @binding(0) var<uniform> params: Params;
    @group(0) @binding(1) var smp: sampler;
    @group(0) @binding(2) var tex: ${dimension === 'cube' ? 'texture_cube<f32>' : dimension === 'cube-array' ? 'texture_cube_array<f32>' : 'texture_2d_array<f32>'};
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
        return vec4<f32>(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
        let image = u32(p.x) / ${TILE}u;
        let uv = vec2<f32>(fract(p.x / ${TILE}.0), p.y / ${TILE}.0);
        ${cube ? /*wgsl*/`
        // texture coordinates of a cube face -> direction (WebGPU / Vulkan face layout)
        let s = uv.x * 2.0 - 1.0;
        let t = uv.y * 2.0 - 1.0;
        let face = image % 6u;
        var dir = vec3<f32>(1.0, -t, -s);
        if (face == 1u) { dir = vec3<f32>(-1.0, -t, s); }
        if (face == 2u) { dir = vec3<f32>(s, 1.0, t); }
        if (face == 3u) { dir = vec3<f32>(s, -1.0, -t); }
        if (face == 4u) { dir = vec3<f32>(s, -t, 1.0); }
        if (face == 5u) { dir = vec3<f32>(-s, -t, -1.0); }
        ${dimension === 'cube' ? 'return textureSampleLevel(tex, smp, dir, params.level);' : 'return textureSampleLevel(tex, smp, dir, image / 6u, params.level);'}
        ` : /*wgsl*/`
        return textureSampleLevel(tex, smp, uv, image, params.level);
        `}
    }
`; };
const probePipelines = new Map<Dimension, GPURenderPipeline>();
// Without filtering a cube sample never reaches into the neighbouring face.
const nearestSampler = device.createSampler({ addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
const probeSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'nearest', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });

/** Sample `images` faces / layers of `texture` at `level`; returns images x 64 RGBA values in 0..1. */
async function probe(texture: GPUTexture, dimension: Dimension, images: number, level: number, nearest: boolean = false): Promise<Float32Array> {
    let pipeline = probePipelines.get(dimension);
    if (!pipeline) {
        const module = device.createShaderModule({ code: probeShader(dimension) });
        pipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] } });
        probePipelines.set(dimension, pipeline);
    }
    const width = images * TILE;
    const target = device.createTexture({ size: [width, TILE], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(params, 0, new Float32Array([level, 0, 0, 0]));
    const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: params } },
            { binding: 1, resource: nearest ? nearestSampler : probeSampler },
            { binding: 2, resource: texture.createView({ dimension }) },
        ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    pass.setPipeline(pipeline); pass.setBindGroup(0, bindGroup); pass.draw(3); pass.end();
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buffer = device.createBuffer({ size: bytesPerRow * TILE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow }, { width, height: TILE });
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(buffer.getMappedRange());
    const out = new Float32Array(images * TILE * TILE * 4);
    for (let y = 0; y < TILE; y++) for (let x = 0; x < width; x++) {
        const image = Math.floor(x / TILE), o = ((image * TILE + y) * TILE + (x % TILE)) * 4;
        for (let k = 0; k < 4; k++) out[o + k] = raw[y * bytesPerRow + x * 4 + k] / 255;
    }
    buffer.unmap(); buffer.destroy(); target.destroy(); params.destroy();
    return out;
}

/** What the probe must read from RGBA8 images of `size`: each sample point lies on a texel corner, so it is the mean of 4 texels. */
function expectedProbe(images: Uint8Array[], size: number): Float32Array {
    const out = new Float32Array(images.length * TILE * TILE * 4), step = size / TILE;
    images.forEach((px, image) => {
        for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
            const cx = (x + 0.5) * step, cy = (y + 0.5) * step;
            for (let k = 0; k < 4; k++) {
                let sum = 0;
                for (const [dx, dy] of [[-1, -1], [0, -1], [-1, 0], [0, 0]]) sum += px[((cy + dy) * size + cx + dx) * 4 + k];
                out[((image * TILE + y) * TILE + x) * 4 + k] = sum / 4 / 255;
            }
        }
    });
    return out;
}
const maxDiff = (a: Float32Array, b: Float32Array) => {
    let m = a.length === b.length ? 0 : Infinity;
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
    return m;
};
const meanDiff = (a: Float32Array, b: Float32Array) => {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / a.length;
};
const spread = (a: Float32Array) => {
    let lo = 1, hi = 0;
    for (let i = 0; i < a.length; i++) if (i % 4 !== 3) { lo = Math.min(lo, a[i]); hi = Math.max(hi, a[i]); }
    return hi - lo;
};
const make = (dimension: Dimension, format: GPUTextureFormat, levels: any[]) =>
    (dimension === 'cube' ? new CompressedTextureCube() : dimension === 'cube-array' ? new CompressedTextureCubeArray() : new CompressedTexture2DArray())
        .create(format, levels, engine.context3D);
const classOf = (dimension: Dimension) => dimension === 'cube' ? CompressedTextureCube : dimension === 'cube-array' ? CompressedTextureCubeArray : CompressedTexture2DArray;
/** Mean absolute difference of two RGBA8 images, 0..1. */
const imageDiff = (a: Uint8Array, b: Uint8Array) => {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / a.length / 255;
};

await test('ETC1S fixtures: the six images are all different', async () => {
    for (let a = 0; a < 6; a++) for (let b = a + 1; b < 6; b++) {
        const d = imageDiff(etc1sFaces[0][a], etc1sFaces[0][b]);
        if (d < 0.03) throw new Error(`faces ${a} and ${b} are nearly the same image (mean difference ${d.toFixed(4)})`);
    }
})

for (const f of FIXTURES) {
    const dimension = dimensionOf(f), cube = dimension !== '2d-array', images = imagesOf(f);
    const buffer = await fetchBuffer(f.url);
    const want = expectedImages(f);

    await test(`${f.name}: every face / layer of every mip level transcodes to the image it was built from`, async () => {
        const plain = await BasisTranscoder.transcode(buffer, {});
        expect(plain.target).tobe('rgba8');
        expect(plain.faces).tobe(f.faces);
        expect(plain.layers).tobe(f.layers);
        expect(plain.levels.length).tobe(f.levels);
        for (let l = 0; l < f.levels; l++) {
            const level = plain.levels[l], size = Math.max(1, 64 >> l);
            expect(level.width).tobe(size);
            expect(level.images.length).tobe(images);
            expect(level.data === level.images[0]).tobe(true);
            for (let i = 0; i < images; i++) {
                const got = level.images[i], exp = want[l][i];
                if (got.length !== size * size * 4) throw new Error(`level ${l} image ${i}: ${got.length} bytes`);
                for (let b = 0; b < got.length; b++) if (got[b] !== exp[b]) throw new Error(`level ${l} image ${i} differs from its source at byte ${b}: ${got[b]} vs ${exp[b]}`);
            }
        }
    })

    await test(`${f.name}: uploaded as RGBA8, the GPU samples each face / layer / level where it belongs`, async () => {
        const plain = await BasisTranscoder.transcode(buffer, {});
        const texture = make(dimension, GPUTextureFormat.rgba8unorm, plain.levels);
        const gpu = texture.getGPUTexture();
        expect(gpu.depthOrArrayLayers).tobe(images);
        expect(gpu.mipLevelCount).tobe(f.levels);
        expect(texture.isCompressed).tobe(false);
        for (let l = 0; l < 3; l++) {
            const got = await probe(gpu, dimension, images, l);
            const d = maxDiff(got, expectedProbe(want[l], 64 >> l));
            if (d > 0.012) throw new Error(`level ${l}: sampled colors differ from the source pixels by ${d.toFixed(4)}`);
            if (spread(got) < 0.2) throw new Error(`level ${l}: the probe read a flat image`);
        }
        // the orientation matters: the same data in another face order must not pass
        if (cube) {
            const swapped = plain.levels.map(lv => ({ ...lv, images: [lv.images[1], lv.images[0], ...lv.images.slice(2)] }));
            const wrong = await probe(make(dimension, GPUTextureFormat.rgba8unorm, swapped).getGPUTexture(), dimension, images, 0);
            if (maxDiff(wrong, expectedProbe(want[0], 64)) < 0.05) throw new Error('swapping two faces went unnoticed');
        }
    })

    await test(`${f.name}: each compressed target [${families.join(', ') || 'none'}] samples like the RGBA8 transcode`, async () => {
        const plain = await BasisTranscoder.transcode(buffer, {});
        const reference = make(dimension, GPUTextureFormat.rgba8unorm, plain.levels).getGPUTexture();
        for (const family of families) {
            const result = await BasisTranscoder.transcode(buffer, { [family]: true });
            const format = KTX2Loader.gpuFormat(result.target, false);
            if (!(format as string).startsWith(family === 'bc' ? 'bc7' : family)) throw new Error(`asked for ${family}, got ${format}`);
            const texture = make(dimension, format, result.levels);
            expect(texture.isCompressed).tobe(true);
            expect(texture.getGPUTexture().depthOrArrayLayers).tobe(images);
            // UASTC -> ASTC / BC7 and ETC1S -> ETC2 keep the blocks (measured: max 0.016, mean 0.0005).
            // The other pairs are re-encoded by the transcoder: single samples move by up to 0.24,
            // the mean by 0.005. A face or layer in the wrong place moves the mean far more.
            const native = f.kind === 'UASTC' ? family !== 'etc2' : family === 'etc2';
            const maxLimit = native ? 0.03 : 0.35, meanLimit = native ? 0.002 : 0.012;
            for (let l = 0; l < 3; l++) {
                const a = await probe(texture.getGPUTexture(), dimension, images, l), b = await probe(reference, dimension, images, l);
                const max = maxDiff(a, b), mean = meanDiff(a, b);
                if (max > maxLimit || mean > meanLimit) {
                    throw new Error(`${format} level ${l}: differs from RGBA8 by max ${max.toFixed(4)} (limit ${maxLimit}), mean ${mean.toFixed(4)} (limit ${meanLimit})`);
                }
            }
        }
    })

    await test(`${f.name}: KTX2Loader returns a ${classOf(dimension).name}`, async () => {
        const plain = await BasisTranscoder.transcode(buffer, {});
        const texture = await KTX2Loader.parse(buffer, engine.context3D);
        expect(texture instanceof classOf(dimension)).tobe(true);
        expect(texture.width).tobe(64);
        expect(texture.getGPUTexture().depthOrArrayLayers).tobe(images);
        expect(texture.getGPUTexture().mipLevelCount).tobe(f.levels);
        expect(texture.textureBindingLayout.viewDimension).tobe(dimension);
        expect(texture.isCompressed).tobe(families.length > 0);
        // the color space the file declares
        expect((texture.format as string).endsWith('-srgb')).tobe(plain.isSRGB);
        expect(texture.gpuByteLength > 0).tobe(true);
        if (dimension === 'cube-array') expect((texture as CompressedTextureCubeArray).cubeCount).tobe(f.layers);
    })
}

await test('a KTX2 cube map works as sky and environment map', async () => {
    const cube = await KTX2Loader.parse(await fetchBuffer('/test/assets/ktx2/cube_uastc_64_mips.ktx2'), engine.context3D) as CompressedTextureCube;
    const scene = new Scene3D();
    scene.addComponent(SkyRenderer).map = cube;
    scene.envMap = cube;
    const view = new View3D();
    view.scene = scene;
    view.camera = CameraUtil.createCamera3DObject(scene, 'camera');
    view.camera.perspective(70, 320 / 180, 0.1, 100);
    view.camera.lookAt(new Vector3(0, 0, 0), new Vector3(1, 0.3, -1));
    engine.startRenderView(view);
    await settle(engine, 8);                        // the test wrapper fails on any GPU validation error
    const g = await captureGrid(engine, view, 32, 18);
    const range = Math.max(...g.grid) - Math.min(...g.grid);
    if (range < 0.1) throw new Error(`the sky is flat (range ${range.toFixed(3)})`);
})

await test('a cube needs 6 images per level, a cube array a multiple of 6', async () => {
    const plain = await BasisTranscoder.transcode(await fetchBuffer('/test/assets/ktx2/array_uastc_64x4_mips.ktx2'), {});
    let message = '';
    try { new CompressedTextureCube().create(GPUTextureFormat.rgba8unorm, plain.levels, engine.context3D); } catch (e) { message = e.message; }
    expect(message.includes('6 needed')).tobe(true);
    message = '';
    try { new CompressedTextureCubeArray().create(GPUTextureFormat.rgba8unorm, plain.levels, engine.context3D); } catch (e) { message = e.message; }
    expect(message.includes('multiple of 6')).tobe(true);
})

// ---- raw payloads -------------------------------------------------------------------------

const srgbToLinear = (v: number) => v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
/** What the probe must read from a raw fixture: the pattern, as the format hands it to a shader. */
function expectedPattern(images: number, level: number, srgb: boolean, alpha: boolean): Float32Array {
    const out = new Float32Array(images * TILE * TILE * 4), size = PATTERN_SIZE >> level;
    for (let i = 0; i < images; i++) for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
        // Level 0 is as large as a probe tile, so a sample sits on each texel; the other levels are flat.
        const c = patternTexel(i, level, level ? 0 : x, level ? 0 : y, PATTERN_SIZE), o = ((i * TILE + y) * TILE + x) * 4;
        for (let k = 0; k < 3; k++) out[o + k] = srgb ? srgbToLinear(c[k] / 255) : c[k] / 255;
        out[o + 3] = alpha ? c[3] / 255 : 1;
        if (size < 1) throw new Error('no such level');
    }
    return out;
}
console.log('[ktx2] DecompressionStream zstd:', (() => { try { new DecompressionStream('zstd' as any); return true; } catch { return false; } })());
const nativeZstd = (() => { try { new DecompressionStream('zstd' as any); return true; } catch { return false; } })();
/** The uncompressed bytes of level `level` of the zstd fixture (RGB8, 3 layers), for a stand-in decoder. */
function rgb8Level(level: number): Uint8Array {
    const size = PATTERN_SIZE >> level, out = new Uint8Array(3 * size * size * 3);
    for (let i = 0; i < 3; i++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) out.set(patternTexel(i, level, x, y, PATTERN_SIZE).slice(0, 3), ((i * size + y) * size + x) * 3);
    return out;
}

const RAW = [
    { name: 'RGBA8 sRGB, 2D', url: '/test/assets/ktx2/raw_rgba8_srgb_8_mips.ktx2', format: 'rgba8unorm-srgb', faces: 1, layers: 0, srgb: true, alpha: true, type: CompressedTexture2D },
    { name: 'RGBA16F cube, zlib', url: '/test/assets/ktx2/raw_rgba16f_cube_8_mips_zlib.ktx2', format: 'rgba16float', faces: 6, layers: 0, srgb: false, alpha: true, type: CompressedTextureCube },
    { name: 'RGB8 array, Zstandard', url: '/test/assets/ktx2/raw_rgb8_array_8x3_mips_zstd.ktx2', format: 'rgba8unorm', faces: 1, layers: 3, srgb: false, alpha: false, type: CompressedTexture2DArray, zstd: true },
    { name: 'RGBA8 cube array', url: '/test/assets/ktx2/raw_rgba8_cubearray_8x2_mips.ktx2', format: 'rgba8unorm', faces: 6, layers: 2, srgb: false, alpha: true, type: CompressedTextureCubeArray },
];

for (const r of RAW) {
    await test(`raw ${r.name}: loads as ${r.format} and samples the stored image at every level`, async () => {
        const buffer = await fetchBuffer(r.url);
        expect(KTX2Container.isBasis(KTX2Container.readHeader(new Uint8Array(buffer)))).tobe(false);
        const calls: number[][] = [];
        if (r.zstd) {
            if (!nativeZstd) {
                // No decoder anywhere: the loader has to say what is missing.
                let message = '';
                try { await KTX2Loader.parse(buffer, engine.context3D); } catch (e) { message = e.message; }
                if (!message.includes('zstdDecoder')) throw new Error(`expected a hint at KTX2Loader.zstdDecoder, got "${message}"`);
            }
            // A stand-in decoder that knows the answer: what is tested is that the loader hands
            // each level to the hook and uploads what comes back.
            KTX2Loader.zstdDecoder = (data, size) => { calls.push([data.byteLength, size]); return rgb8Level(calls.length - 1); };
        }
        try {
            const texture = await KTX2Loader.parse(buffer, engine.context3D);
            const images = imagesOf(r), dimension: Dimension = r.type === CompressedTexture2D ? '2d-array' : dimensionOf(r);
            expect(texture instanceof r.type).tobe(true);
            expect(texture.format).tobe(r.format);
            expect(texture.isCompressed).tobe(false);
            expect(texture.width).tobe(PATTERN_SIZE);
            expect(texture.getGPUTexture().mipLevelCount).tobe(PATTERN_LEVELS);
            expect(texture.getGPUTexture().depthOrArrayLayers).tobe(images);
            for (let l = 0; l < PATTERN_LEVELS; l++) {
                const d = maxDiff(await probe(texture.getGPUTexture(), dimension, images, l, true), expectedPattern(images, l, r.srgb, r.alpha));
                if (d > 0.006) throw new Error(`level ${l}: sampled colors differ from the stored image by ${d.toFixed(4)}`);
            }
            if (r.zstd) {
                expect(calls.length).tobe(PATTERN_LEVELS);
                for (let l = 0; l < PATTERN_LEVELS; l++) expect(calls[l][1]).tobe(rgb8Level(l).length);
            }
        } finally {
            KTX2Loader.zstdDecoder = null;
        }
        if (r.zstd && nativeZstd) {
            // This browser inflates Zstandard itself.
            const texture = await KTX2Loader.parse(buffer, engine.context3D);
            const d = maxDiff(await probe(texture.getGPUTexture(), '2d-array', 3, 0, true), expectedPattern(3, 0, false, false));
            if (d > 0.006) throw new Error(`native zstd: level 0 differs by ${d.toFixed(4)}`);
        }
    })
}

await test('raw: the caller can override the color space of a format that has both variants', async () => {
    const buffer = await fetchBuffer('/test/assets/ktx2/raw_rgba8_srgb_8_mips.ktx2');
    expect((await KTX2Loader.parse(buffer, engine.context3D, 'linear')).format).tobe('rgba8unorm');
    expect((await KTX2Loader.parse(buffer, engine.context3D, 'srgb')).format).tobe('rgba8unorm-srgb');
    // a format without an sRGB variant stays what it is
    const float = await fetchBuffer('/test/assets/ktx2/raw_rgba16f_cube_8_mips_zlib.ktx2');
    expect((await KTX2Loader.parse(float, engine.context3D, 'srgb')).format).tobe('rgba16float');
})

/** A KTX2 file around ready-made level payloads (no data format descriptor: this loader does not read it). */
function wrapKTX2(vkFormat: number, width: number, height: number, faces: number, layers: number, levels: Uint8Array[][], depth: number = 0): ArrayBuffer {
    const datas = levels.map(images => { const all = new Uint8Array(images.reduce((n, d) => n + d.byteLength, 0)); let at = 0; for (const d of images) { all.set(d, at); at += d.byteLength; } return all; });
    let cursor = 80 + levels.length * 24;
    const offsets: number[] = [];
    for (let i = levels.length - 1; i >= 0; i--) { cursor += (16 - cursor % 16) % 16; offsets[i] = cursor; cursor += datas[i].byteLength; }
    const out = new Uint8Array(cursor), view = new DataView(out.buffer);
    out.set([0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A], 0);
    [vkFormat, 1, width, height, depth, layers, faces, levels.length, 0].forEach((v, i) => view.setUint32(12 + i * 4, v, true));
    datas.forEach((d, i) => {
        view.setBigUint64(80 + i * 24, BigInt(offsets[i]), true);
        view.setBigUint64(88 + i * 24, BigInt(d.byteLength), true);
        view.setBigUint64(96 + i * 24, BigInt(d.byteLength), true);
        out.set(d, offsets[i]);
    });
    return out.buffer;
}

await test(`raw block formats [${families.join(', ') || 'none'}]: the blocks are uploaded untouched`, async () => {
    // The transcoder makes the blocks; wrapped as a raw file in that format, the loader must
    // give the same texture as creating it from the blocks directly.
    const source = await fetchBuffer('/test/assets/ktx2/cube_uastc_64_mips.ktx2');
    const VK: Record<string, [number, number]> = { 'astc-4x4': [157, 158], 'bc7': [145, 146], 'etc2-rgba8': [151, 152], 'etc2-rgb8': [147, 148] };
    for (const family of families) {
        const result = await BasisTranscoder.transcode(source, { [family]: true });
        const [linearVk, srgbVk] = VK[result.target];
        const direct = make('cube', KTX2Loader.gpuFormat(result.target, false), result.levels).getGPUTexture();
        for (const srgb of [false, true]) {
            const file = wrapKTX2(srgb ? srgbVk : linearVk, 64, 64, 6, 0, result.levels.map(l => l.images));
            const texture = await KTX2Loader.parse(file, engine.context3D);
            expect(texture instanceof CompressedTextureCube).tobe(true);
            expect(texture.format).tobe(KTX2Loader.gpuFormat(result.target, srgb));
            expect(texture.isCompressed).tobe(true);
            expect(texture.getGPUTexture().mipLevelCount).tobe(3);
            if (srgb) continue;
            for (let l = 0; l < 3; l++) {
                const d = maxDiff(await probe(texture.getGPUTexture(), 'cube', 6, l), await probe(direct, 'cube', 6, l));
                if (d > 0) throw new Error(`${texture.format} level ${l}: differs from the directly created texture by ${d}`);
            }
        }
    }
    // A format the device does not have is refused with the reason.
    const missing = (['astc', 'bc', 'etc2'] as const).find(f => !caps[f]);
    if (missing) {
        const vk = { astc: 157, bc: 145, etc2: 151 }[missing];
        let message = '';
        try { await KTX2Loader.parse(wrapKTX2(vk, 4, 4, 1, 0, [[new Uint8Array(16)]]), engine.context3D); } catch (e) { message = e.message; }
        if (!message.includes(`texture-compression-${missing}`)) throw new Error(`expected a missing-feature error, got "${message}"`);
    }
})

await test('raw: what can not be loaded is refused with the reason', async () => {
    const fails = async (file: ArrayBuffer, hint: string) => {
        let message = '';
        try { await KTX2Loader.parse(file, engine.context3D); } catch (e) { message = e.message; }
        if (!message.includes(hint)) throw new Error(`expected an error about "${hint}", got "${message}"`);
    };
    const texels = new Uint8Array(4 * 4 * 4);
    await fails(wrapKTX2(41, 4, 4, 1, 0, [[texels]]), 'Vulkan format 41');                // R8G8B8A8_UINT
    await fails(wrapKTX2(37, 4, 4, 1, 0, [[texels]], 2), '3D');
    await fails(wrapKTX2(37, 8, 8, 1, 0, [[texels]]), 'need 256');                        // too few bytes for 8x8
    const truncated = new Uint8Array(wrapKTX2(37, 4, 4, 1, 0, [[texels]])).slice(0, 120);
    await fails(truncated.buffer, 'outside the file');
})

await test('formatLayout: block size and bytes per block of the formats a raw file can carry', async () => {
    const layout = (format: string) => CompressedTexture2D.formatLayout(format).join(',');
    expect(layout('r8unorm')).tobe('1,1,1');
    expect(layout('rg8snorm')).tobe('1,1,2');
    expect(layout('bgra8unorm-srgb')).tobe('1,1,4');
    expect(layout('rg16float')).tobe('1,1,4');
    expect(layout('rgba16float')).tobe('1,1,8');
    expect(layout('rgba32float')).tobe('1,1,16');
    expect(layout('rg11b10ufloat')).tobe('1,1,4');
    expect(layout('rgb9e5ufloat')).tobe('1,1,4');
    expect(layout('rgb10a2unorm')).tobe('1,1,4');
    expect(layout('bc1-rgba-unorm-srgb')).tobe('4,4,8');
    expect(layout('bc4-r-unorm')).tobe('4,4,8');
    expect(layout('bc5-rg-unorm')).tobe('4,4,16');
    expect(layout('bc6h-rgb-ufloat')).tobe('4,4,16');
    expect(layout('etc2-rgb8a1unorm')).tobe('4,4,8');
    expect(layout('etc2-rgba8unorm-srgb')).tobe('4,4,16');
    expect(layout('eac-r11unorm')).tobe('4,4,8');
    expect(layout('eac-rg11snorm')).tobe('4,4,16');
    expect(layout('astc-4x4-unorm')).tobe('4,4,16');
    expect(layout('astc-10x6-unorm-srgb')).tobe('10,6,16');
    expect(layout('astc-12x12-unorm')).tobe('12,12,16');
})

engine.dispose();
setTimeout(end, 500)
