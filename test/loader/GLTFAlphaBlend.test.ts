import { test, expect, end } from '../util'
import { BlendMode, Engine3D, LitMaterial, MeshRenderer, Object3D } from '@orillusion/core';
import { buildGLB } from '@samples/utils/GLBBuilder';

// A glTF material with alphaMode BLEND is loaded as three.js and Babylon.js load it: blended,
// in the transparent queue, without writing depth, so a blended surface does not hide the
// blended ones drawn after it. Opaque materials keep writing depth.

const engine = await Engine3D.init();

/** One quad per material. */
function file(materials: any[]): string {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const bin = new Uint8Array(48 + 48 + 12);
    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(normals.buffer), 48);
    bin.set(new Uint8Array(indices.buffer), 96);
    const json: any = {
        asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: materials.map((_, i) => i) }],
        nodes: materials.map((_, i) => ({ name: `node${i}`, mesh: i })),
        meshes: materials.map((_, i) => ({ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: i }] })),
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 48 }, { buffer: 0, byteOffset: 96, byteLength: 12 }],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
            { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' },
            { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
        ],
        materials,
    };
    return URL.createObjectURL(buildGLB(json, bin.buffer));
}

async function load(materials: any[]): Promise<LitMaterial[]> {
    const url = file(materials);
    const root = await engine.res.loadGltf(url) as Object3D;
    URL.revokeObjectURL(url);
    const renderers = root.getComponentsInChild(MeshRenderer);
    return materials.map(m => renderers.find(r => r.material?.name === m.name)?.material as LitMaterial);
}

await test('alphaMode BLEND: blended, transparent, no depth write', async () => {
    const [glass, tinted] = await load([
        { name: 'glass', alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.3] } },
        { name: 'tinted', alphaMode: 'BLEND' },
    ]);
    for (const m of [glass, tinted]) {
        if (!m) throw new Error('a primitive came without its material');
        expect(m.alphaMode).tobe('BLEND');
        expect(m.transparent).tobe(true);
        expect(m.blendMode).tobe(BlendMode.NORMAL);
        expect(m.depthWriteEnabled).tobe(false);
        expect(m.castShadow).tobe(false);
        expect(m.shader.getDefaultColorShader().renderOrder).tobe(3000);
    }
})

await test('opaque materials keep writing depth', async () => {
    const [solid] = await load([{ name: 'solid', alphaMode: 'OPAQUE' }]);
    if (!solid) throw new Error('a primitive came without its material');
    expect(solid.transparent).tobe(false);
    expect(solid.blendMode).tobe(BlendMode.NONE);
    expect(solid.depthWriteEnabled).tobe(true);
})

engine.dispose();
setTimeout(end, 500)
