import { test, expect, end } from '../util'
import {
    BasisTranscoder, CameraUtil, CompressedTexture2DArray, CompressedTextureCube, GPUTextureFormat, KTX2Loader, Scene3D, SkyRenderer, Vector3, View3D,
} from '@orillusion/core';
import { captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// KTX2 cube maps and 2D array textures. The fixtures are regrouped from the two 2D fixtures by
// test/assets/ktx2/build-fixtures.mjs, so the 2D files tell what every face / layer must hold:
//   UASTC: face / layer i of mip level l is the 64>>l square of the 1000x1392 image whose
//          top-left texel is ORIGIN(i, l);
//   ETC1S: every face / layer of mip level l is mip level 3 + l of the 512x512 image.
const SRC_UASTC = '/test/assets/ktx2/uastc_zstd_1000x1392.ktx2';
const SRC_ETC1S = '/test/assets/ktx2/etc1s_512_mips.ktx2';
const ORIGIN = (image: number, level: number) => [64 + image * 144, 256 + image * 160 + level * 64];
BasisTranscoder.transcoderPath = '/packages/basis/';

const engine = await createVisualEngine();
const device = engine.context3D.device;
const caps = engine.context3D.textureCompression;
const fetchBuffer = async (url: string) => (await fetch(url)).arrayBuffer();
const families = (['astc', 'bc', 'etc2'] as const).filter(f => caps[f]);

const srcUASTC = await BasisTranscoder.transcode(await fetchBuffer(SRC_UASTC), {});
const srcETC1S = await BasisTranscoder.transcode(await fetchBuffer(SRC_ETC1S), {});

/** RGBA8 pixels every image of every level must decode to. */
function expectedImages(kind: 'UASTC' | 'ETC1S', images: number, levels: number): Uint8Array[][] {
    const out: Uint8Array[][] = [];
    for (let l = 0; l < levels; l++) {
        const size = 64 >> l, row: Uint8Array[] = [];
        for (let i = 0; i < images; i++) {
            if (kind === 'ETC1S') { row.push(srcETC1S.levels[3 + l].data); continue; }
            const [x0, y0] = ORIGIN(i, l), px = new Uint8Array(size * size * 4), src = srcUASTC.levels[0].data;
            for (let y = 0; y < size; y++) px.set(src.subarray(((y0 + y) * srcUASTC.width + x0) * 4, ((y0 + y) * srcUASTC.width + x0 + size) * 4), y * size * 4);
            row.push(px);
        }
        out.push(row);
    }
    return out;
}

const FIXTURES = [
    { name: 'cube UASTC', url: '/test/assets/ktx2/cube_uastc_64_mips.ktx2', kind: 'UASTC' as const, faces: 6, layers: 0, levels: 3 },
    { name: 'array UASTC', url: '/test/assets/ktx2/array_uastc_64x4_mips.ktx2', kind: 'UASTC' as const, faces: 1, layers: 4, levels: 3 },
    { name: 'cube ETC1S', url: '/test/assets/ktx2/cube_etc1s_64_mips.ktx2', kind: 'ETC1S' as const, faces: 6, layers: 0, levels: 7 },
    { name: 'array ETC1S', url: '/test/assets/ktx2/array_etc1s_64x3_mips.ktx2', kind: 'ETC1S' as const, faces: 1, layers: 3, levels: 7 },
];

// ---- a probe that samples the GPU texture directly --------------------------------------
// One 8x8 tile per face / layer, each texel a bilinear sample at uv = (i + 0.5) / 8 of one mip level.
const TILE = 8;
const probeShader = (cube: boolean) => /*wgsl*/`
    struct Params { level: f32, pad0: f32, pad1: f32, pad2: f32 };
    @group(0) @binding(0) var<uniform> params: Params;
    @group(0) @binding(1) var smp: sampler;
    @group(0) @binding(2) var tex: ${cube ? 'texture_cube<f32>' : 'texture_2d_array<f32>'};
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
        var dir = vec3<f32>(1.0, -t, -s);
        if (image == 1u) { dir = vec3<f32>(-1.0, -t, s); }
        if (image == 2u) { dir = vec3<f32>(s, 1.0, t); }
        if (image == 3u) { dir = vec3<f32>(s, -1.0, -t); }
        if (image == 4u) { dir = vec3<f32>(s, -t, 1.0); }
        if (image == 5u) { dir = vec3<f32>(-s, -t, -1.0); }
        return textureSampleLevel(tex, smp, dir, params.level);
        ` : /*wgsl*/`
        return textureSampleLevel(tex, smp, uv, image, params.level);
        `}
    }
`;
const probePipelines = new Map<boolean, GPURenderPipeline>();
const probeSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'nearest', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });

/** Sample `images` faces / layers of `texture` at `level`; returns images x 64 RGBA values in 0..1. */
async function probe(texture: GPUTexture, cube: boolean, images: number, level: number): Promise<Float32Array> {
    let pipeline = probePipelines.get(cube);
    if (!pipeline) {
        const module = device.createShaderModule({ code: probeShader(cube) });
        pipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] } });
        probePipelines.set(cube, pipeline);
    }
    const width = images * TILE;
    const target = device.createTexture({ size: [width, TILE], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(params, 0, new Float32Array([level, 0, 0, 0]));
    const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: params } },
            { binding: 1, resource: probeSampler },
            { binding: 2, resource: texture.createView({ dimension: cube ? 'cube' : '2d-array' }) },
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
const make = (cube: boolean, format: GPUTextureFormat, levels: any[]) =>
    cube ? new CompressedTextureCube().create(format, levels, engine.context3D) : new CompressedTexture2DArray().create(format, levels, engine.context3D);

for (const f of FIXTURES) {
    const cube = f.faces === 6, images = cube ? 6 : f.layers;
    const buffer = await fetchBuffer(f.url);
    const want = expectedImages(f.kind, images, f.levels);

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
        const texture = make(cube, GPUTextureFormat.rgba8unorm, plain.levels);
        const gpu = texture.getGPUTexture();
        expect(gpu.depthOrArrayLayers).tobe(images);
        expect(gpu.mipLevelCount).tobe(f.levels);
        expect(texture.isCompressed).tobe(false);
        for (let l = 0; l < 3; l++) {
            const got = await probe(gpu, cube, images, l);
            const d = maxDiff(got, expectedProbe(want[l], 64 >> l));
            if (d > 0.012) throw new Error(`level ${l}: sampled colors differ from the source pixels by ${d.toFixed(4)}`);
            if (f.kind === 'UASTC' && spread(got) < 0.2) throw new Error(`level ${l}: the probe read a flat image`);
        }
        // the orientation matters: the same data in another face order must not pass
        if (cube) {
            const swapped = plain.levels.map(lv => ({ ...lv, images: [lv.images[1], lv.images[0], ...lv.images.slice(2)] }));
            const wrong = await probe(make(true, GPUTextureFormat.rgba8unorm, swapped).getGPUTexture(), true, 6, 0);
            if (f.kind === 'UASTC' && maxDiff(wrong, expectedProbe(want[0], 64)) < 0.05) throw new Error('swapping two faces went unnoticed');
        }
    })

    await test(`${f.name}: each compressed target [${families.join(', ') || 'none'}] samples like the RGBA8 transcode`, async () => {
        const plain = await BasisTranscoder.transcode(buffer, {});
        const reference = make(cube, GPUTextureFormat.rgba8unorm, plain.levels).getGPUTexture();
        for (const family of families) {
            const result = await BasisTranscoder.transcode(buffer, { [family]: true });
            const format = KTX2Loader.gpuFormat(result.target, false);
            if (!(format as string).startsWith(family === 'bc' ? 'bc7' : family)) throw new Error(`asked for ${family}, got ${format}`);
            const texture = make(cube, format, result.levels);
            expect(texture.isCompressed).tobe(true);
            expect(texture.getGPUTexture().depthOrArrayLayers).tobe(images);
            // UASTC -> ASTC / BC7 and ETC1S -> ETC2 keep the blocks (measured: max 0.016, mean 0.0005).
            // The other pairs are re-encoded by the transcoder: single samples move by up to 0.24,
            // the mean by 0.005. A face or layer in the wrong place moves the mean far more.
            const native = f.kind === 'UASTC' ? family !== 'etc2' : family === 'etc2';
            const maxLimit = native ? 0.03 : 0.35, meanLimit = native ? 0.002 : 0.012;
            for (let l = 0; l < 3; l++) {
                const a = await probe(texture.getGPUTexture(), cube, images, l), b = await probe(reference, cube, images, l);
                const max = maxDiff(a, b), mean = meanDiff(a, b);
                if (max > maxLimit || mean > meanLimit) {
                    throw new Error(`${format} level ${l}: differs from RGBA8 by max ${max.toFixed(4)} (limit ${maxLimit}), mean ${mean.toFixed(4)} (limit ${meanLimit})`);
                }
            }
        }
    })

    await test(`${f.name}: KTX2Loader returns a ${cube ? 'CompressedTextureCube' : 'CompressedTexture2DArray'}`, async () => {
        const texture = await KTX2Loader.parse(buffer, engine.context3D);
        expect(texture instanceof (cube ? CompressedTextureCube : CompressedTexture2DArray)).tobe(true);
        expect(texture.width).tobe(64);
        expect(texture.getGPUTexture().depthOrArrayLayers).tobe(images);
        expect(texture.getGPUTexture().mipLevelCount).tobe(f.levels);
        expect(texture.textureBindingLayout.viewDimension).tobe(cube ? 'cube' : '2d-array');
        expect(texture.isCompressed).tobe(families.length > 0);
        // both source files declare sRGB
        expect((texture.format as string).endsWith('-srgb')).tobe(true);
        expect(texture.gpuByteLength > 0).tobe(true);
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

await test('a cube needs 6 images per level', async () => {
    const plain = await BasisTranscoder.transcode(await fetchBuffer('/test/assets/ktx2/array_uastc_64x4_mips.ktx2'), {});
    let message = '';
    try { new CompressedTextureCube().create(GPUTextureFormat.rgba8unorm, plain.levels, engine.context3D); } catch (e) { message = e.message; }
    expect(message.includes('6 needed')).tobe(true);
})

engine.dispose();
setTimeout(end, 500)
