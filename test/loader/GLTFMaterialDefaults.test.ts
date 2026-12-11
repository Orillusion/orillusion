import { test, expect, end } from '../util'
import { BlendMode, Engine3D, GLTFParser, LitMaterial, MeshRenderer, Object3D } from '@orillusion/core';
import { buildGLB } from '@samples/utils/GLBBuilder';

// What a glTF material is when the file leaves things out. The engine keeps its own values
// (roughness 0.5; a non-metal without a pbrMetallicRoughness block) so that models look as
// they always did; GLTFParser.materialDefaults switches to glTF 2.0's (1 and 1). A primitive
// that names no material gets an opaque default.

const engine = await Engine3D.init();

/** One quad per material entry; `undefined` stands for a primitive without a material. */
function file(materials: any[]): string {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const bin = new Uint8Array(48 + 48 + 12);
    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(normals.buffer), 48);
    bin.set(new Uint8Array(indices.buffer), 96);
    const listed = materials.filter(m => m !== undefined);
    const json: any = {
        asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: materials.map((_, i) => i) }],
        nodes: materials.map((_, i) => ({ name: `node${i}`, mesh: i })),
        meshes: materials.map(m => ({ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, ...(m === undefined ? {} : { material: listed.indexOf(m) }) }] })),
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 48 }, { buffer: 0, byteOffset: 96, byteLength: 12 }],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
            { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' },
            { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
        ],
    };
    if (listed.length) json.materials = listed;
    return URL.createObjectURL(buildGLB(json, bin.buffer));
}

async function load(materials: any[]): Promise<LitMaterial[]> {
    const url = file(materials);
    const root = await engine.res.loadGltf(url) as Object3D;
    URL.revokeObjectURL(url);
    const renderers = root.getComponentsInChild(MeshRenderer);
    // by the material's name; the default material has one of its own
    return materials.map(m => renderers.find(r => r.material?.name === (m === undefined ? 'GLTF_DEFAULT_MATERIAL' : m.name))?.material as LitMaterial);
}

const MATERIALS = () => [
    { name: 'explicit', pbrMetallicRoughness: { metallicFactor: 0.25, roughnessFactor: 0.75 } },
    { name: 'noRoughness', pbrMetallicRoughness: { metallicFactor: 0 } },
    { name: 'noMetallic', pbrMetallicRoughness: { roughnessFactor: 0.3 } },
    { name: 'empty', pbrMetallicRoughness: {} },
    { name: 'noBlock' },
];

await test('factors the file leaves out get the values the engine always gave them', async () => {
    expect(GLTFParser.materialDefaults.metallicFactor).tobe(0);
    expect(GLTFParser.materialDefaults.roughnessFactor).tobe(0.5);
    const [explicit, noRoughness, noMetallic, empty, noBlock] = await load(MATERIALS());
    for (const m of [explicit, noRoughness, noMetallic, empty, noBlock]) if (!m) throw new Error('a primitive came without its material');
    expect(explicit.metallic).toSubequal(0.25, 1e-6);
    expect(explicit.roughness).toSubequal(0.75, 1e-6);
    expect(noRoughness.metallic).tobe(0);
    expect(noRoughness.roughness).toSubequal(0.5, 1e-6);
    expect(noMetallic.metallic).tobe(1);
    expect(noMetallic.roughness).toSubequal(0.3, 1e-6);
    expect(empty.metallic).tobe(1);
    expect(empty.roughness).toSubequal(0.5, 1e-6);
    expect(noBlock.metallic).tobe(0);
    expect(noBlock.roughness).toSubequal(0.5, 1e-6);
})

await test('a primitive without a material gets the opaque default, each file its own', async () => {
    const [first] = await load([undefined]);
    if (!first) throw new Error('no material on the primitive');
    expect(first.transparent).tobe(false);
    expect(first.blendMode).tobe(BlendMode.NONE);
    expect(first.metallic).tobe(1);
    expect(first.roughness).tobe(1);
    const [second] = await load([undefined]);
    expect(second === first).tobe(false);
    // the template is not written to
    expect('isParsed' in (GLTFParser.defaultMaterial as any)).tobe(false);
})

await test('GLTFParser.materialDefaults set to glTF 2.0\'s values reads the file to the letter', async () => {
    const own = GLTFParser.materialDefaults;
    GLTFParser.materialDefaults = { metallicFactor: 1, roughnessFactor: 1 };
    try {
        const [explicit, noRoughness, noMetallic, empty, noBlock] = await load(MATERIALS().map(m => ({ ...m, name: m.name + 'Spec' })));
        expect(explicit.roughness).toSubequal(0.75, 1e-6);
        expect(noRoughness.metallic).tobe(0);
        expect(noRoughness.roughness).tobe(1);
        expect(noMetallic.metallic).tobe(1);
        expect(empty.metallic).tobe(1);
        expect(empty.roughness).tobe(1);
        expect(noBlock.metallic).tobe(1);
        expect(noBlock.roughness).tobe(1);
    } finally {
        GLTFParser.materialDefaults = own;
    }
    expect(GLTFParser.materialDefaults.roughnessFactor).tobe(0.5);
})

engine.dispose();
setTimeout(end, 500)
