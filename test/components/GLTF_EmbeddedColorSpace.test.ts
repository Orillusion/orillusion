import { test, expect, end } from '../util'
import { BitmapTexture2D, Engine3D, LitMaterial, MeshRenderer } from '@orillusion/core';
import { buildGLB, encodeHalfPNG } from '@samples/utils/GLBBuilder';

const engine = await Engine3D.init({ canvasConfig: { devicePixelRatio: 1 } });
const define = (m: LitMaterial, name: string) => !!(m.shader.getDefaultColorShader() as any).defineValue[name];

/**
 * A quad whose baseColor, emissive and normal textures all point at one PNG
 * embedded through a bufferView. Color roles must decode it as sRGB, the
 * normal map must keep it linear.
 */
function buildEmbeddedImageGLB(png: ArrayBuffer): Blob {
    const parts: Uint8Array[] = [];
    const views: any[] = [];
    let offset = 0;
    const add = (a: ArrayBufferView) => {
        const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
        views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength });
        parts.push(bytes);
        const pad = (4 - (bytes.byteLength % 4)) % 4;
        if (pad) parts.push(new Uint8Array(pad));
        offset += bytes.byteLength + pad;
        return views.length - 1;
    };
    const vPos = add(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]));
    const vNor = add(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]));
    const vUv = add(new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]));
    const vIdx = add(new Uint16Array([0, 1, 2, 0, 2, 3]));
    const vImg = add(new Uint8Array(png));
    const bin = new Uint8Array(offset);
    let o = 0;
    for (const p of parts) { bin.set(p, o); o += p.byteLength; }
    const json = {
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ name: 'Quad', mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
        materials: [{
            pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 },
            emissiveTexture: { index: 1 },
            emissiveFactor: [1, 1, 1],
            normalTexture: { index: 2 },
        }],
        textures: [{ source: 0 }, { source: 0 }, { source: 0 }],
        images: [{ mimeType: 'image/png', bufferView: vImg }],
        accessors: [
            { bufferView: vPos, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] },
            { bufferView: vNor, componentType: 5126, count: 4, type: 'VEC3' },
            { bufferView: vUv, componentType: 5126, count: 4, type: 'VEC2' },
            { bufferView: vIdx, componentType: 5123, count: 6, type: 'SCALAR' },
        ],
        bufferViews: views,
        buffers: [{ byteLength: bin.byteLength }],
    };
    return buildGLB(json, bin.buffer);
}

await test('glTF: GLB-embedded baseColor and emissive textures load as sRGB, normal map stays linear', async () => {
    const png = await encodeHalfPNG(8, '#808080', '#ffffff');
    const root = await engine.res.loadGltf(URL.createObjectURL(buildEmbeddedImageGLB(png)));
    const m = root.getComponentsInChild(MeshRenderer)[0].material as LitMaterial;
    const base = m.baseMap as BitmapTexture2D;
    const emissive = m.emissiveMap as BitmapTexture2D;
    const normal = m.normalMap as BitmapTexture2D;
    expect(base.format).tobe('rgba8unorm-srgb');
    expect(base.colorSpace).tobe('srgb');
    expect(emissive.format).tobe('rgba8unorm-srgb');
    expect(define(m, 'USE_SRGB_ALBEDO')).tobe(true);
    expect(normal.format).tobe('rgba8unorm');
    expect(base === normal).tobe(false);
})

Engine3D.pause();
setTimeout(end, 500)
