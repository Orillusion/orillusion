import { test, expect, end } from '../util'
import { CameraUtil, Color, DirectLight, Engine3D, GeometryBase, GLTFSubParserMesh, LitMaterial, MeshRenderer, Object3D, Scene3D, UnLitMaterial, Vector3, VertexAttributeName, View3D } from '@orillusion/core';
import { buildGLB } from '@samples/utils/GLBBuilder';
import { Baseline, captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// Per-vertex colours: the `color` attribute multiplies the base colour of a material that
// asks for it (Material.vertexColors), and glTF COLOR_0 arrives as that attribute.

const engine: Engine3D = await createVisualEngine({});
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 100);
camera.lookAt(new Vector3(0, 0, 5), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;

/** A square facing the camera: left half red, right half green, by vertex colour. */
function square(colours: boolean): GeometryBase {
    const geo = new GeometryBase();
    // two quads side by side, so that the colours do not blend across the middle
    geo.setIndices(new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]));
    geo.setAttribute(VertexAttributeName.position, new Float32Array([-3, -2, 0, 0, -2, 0, 0, 2, 0, -3, 2, 0, 0, -2, 0, 3, -2, 0, 3, 2, 0, 0, 2, 0]));
    geo.setAttribute(VertexAttributeName.normal, new Float32Array(Array(8).fill([0, 0, 1]).flat()));
    geo.setAttribute(VertexAttributeName.uv, new Float32Array(16));
    if (colours) geo.setAttribute(VertexAttributeName.color, new Float32Array([...Array(4).fill([1, 0, 0, 1]).flat(), ...Array(4).fill([0, 1, 0, 1]).flat()]));
    geo.addSubGeometry({ indexStart: 0, indexCount: 12, vertexStart: 0, vertexCount: 0, firstStart: 0, index: 0, topology: 0 });
    return geo;
}

// Towards the squares, for the lit materials.
const lightObject = new Object3D();
lightObject.rotationY = 180;
lightObject.addComponent(DirectLight).intensity = 3;
scene.addChild(lightObject);

const object = new Object3D();
const renderer = object.addComponent(MeshRenderer);
renderer.geometry = square(true);
const unlit = new UnLitMaterial();
unlit.baseColor = new Color(1, 1, 1, 1);
renderer.material = unlit;
scene.addChild(object);
engine.startRenderView(view);
await settle(engine, 10);

const shot = async (): Promise<Baseline> => { await settle(engine, 6); return captureGrid(engine, view, 16, 9); };
const cell = (b: Baseline, x: number, y = 4) => [0, 1, 2].map(c => b.grid[(y * b.cols + x) * 3 + c]);
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };
const isRed = (c: number[]) => c[0] > 0.2 && c[0] > c[1] * 3, isGreen = (c: number[]) => c[1] > 0.2 && c[1] > c[0] * 3;
const isWhite = (c: number[]) => c[0] > 0.3 && Math.abs(c[0] - c[1]) < 0.05 && Math.abs(c[1] - c[2]) < 0.05;

await test('a geometry with colours is drawn plain until the material asks for them', async () => {
    expect(unlit.vertexColors).tobe(false);
    const plain = await shot();
    noErrors();
    if (!isWhite(cell(plain, 4)) || !isWhite(cell(plain, 11))) throw new Error(`expected white, got ${cell(plain, 4).map(v => v.toFixed(2))} | ${cell(plain, 11).map(v => v.toFixed(2))}`);
})

await test('UnLitMaterial.vertexColors multiplies the base colour by the vertex colour', async () => {
    unlit.vertexColors = true;
    expect(unlit.vertexColors).tobe(true);
    const coloured = await shot();
    noErrors();
    if (!isRed(cell(coloured, 4)) || !isGreen(cell(coloured, 11))) throw new Error(`expected red | green, got ${cell(coloured, 4).map(v => v.toFixed(2))} | ${cell(coloured, 11).map(v => v.toFixed(2))}`);
    // the base colour still counts
    unlit.baseColor = new Color(1, 1, 0, 1);
    const tinted = await shot();
    if (!isRed(cell(tinted, 4)) || !isGreen(cell(tinted, 11))) throw new Error('a yellow base colour should leave red and green as they are');
    unlit.baseColor = new Color(0, 0, 1, 1);
    const dark = await shot();
    if (Math.max(...cell(dark, 4)) > 0.05) throw new Error(`blue times red should be black, got ${cell(dark, 4).map(v => v.toFixed(2))}`);
    unlit.baseColor = new Color(1, 1, 1, 1);
    unlit.vertexColors = false;
    if (!isWhite(cell(await shot(), 4))) throw new Error('switching it off did not bring the plain colour back');
})

await test('a geometry without colours is drawn as if the switch were off; LitMaterial compiles with it', async () => {
    unlit.vertexColors = true;
    renderer.geometry = square(false);
    const plain = await shot();
    noErrors();
    if (!isWhite(cell(plain, 4)) || !isWhite(cell(plain, 11))) throw new Error(`expected white, got ${cell(plain, 4).map(v => v.toFixed(2))} | ${cell(plain, 11).map(v => v.toFixed(2))}`);
    renderer.geometry = square(true);
    if (!isRed(cell(await shot(), 4))) throw new Error('the colours did not come back with the geometry that has them');
    const lit = new LitMaterial();
    lit.baseColor = new Color(1, 1, 1, 1); lit.metallic = 0; lit.roughness = 1;
    lit.vertexColors = true;
    renderer.material = lit;
    const lighted = await shot();
    noErrors();
    expect(!!(lit.shader.getDefaultColorShader() as any).defineValue['USE_VERTEX_COLOR']).tobe(true);
    const a = cell(lighted, 4), b = cell(lighted, 11);
    if (!(a[0] > a[1] + 0.05 && b[1] > b[0] + 0.05)) throw new Error(`lit: expected a red and a green half, got ${a.map(v => v.toFixed(2))} | ${b.map(v => v.toFixed(2))}`);
    renderer.material = unlit;
    unlit.vertexColors = false;
})

await test('glTF COLOR_0 becomes four floats per vertex, whatever the file stores', async () => {
    const rgb8 = { data: new Uint8Array([255, 0, 0, 0, 255, 0]), numComponents: 3, normalize: true };
    GLTFSubParserMesh.colorToRGBA(rgb8);
    expect(Array.from(rgb8.data as any).join()).tobe('1,0,0,1,0,1,0,1');
    const rgba16 = { data: new Uint16Array([65535, 0, 0, 32768]), numComponents: 4, normalize: true };
    GLTFSubParserMesh.colorToRGBA(rgba16);
    expect((rgba16.data as any)[0]).tobe(1);
    expect((rgba16.data as any)[3]).toSubequal(0.5, 1e-4);
    const floats = new Float32Array([0.2, 0.4, 0.6, 1]);
    const rgba32 = { data: floats, numComponents: 4 };
    GLTFSubParserMesh.colorToRGBA(rgba32);
    expect(rgba32.data === floats).tobe(true);
})

await test('a glTF primitive with COLOR_0 is drawn in its colours', async () => {
    // One triangle pair with RGB bytes as COLOR_0 and an unlit white material.
    const positions = new Float32Array([-3, -2, 0, 0, -2, 0, 0, 2, 0, -3, 2, 0, 0, -2, 0, 3, -2, 0, 3, 2, 0, 0, 2, 0]);
    const normals = new Float32Array(Array(8).fill([0, 0, 1]).flat());
    const colours = new Uint8Array([...Array(4).fill([255, 0, 0, 255]).flat(), ...Array(4).fill([0, 255, 0, 255]).flat()]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    const bin = new Uint8Array(96 + 96 + 32 + 24);
    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(normals.buffer), 96);
    bin.set(colours, 192);
    bin.set(new Uint8Array(indices.buffer), 224);
    const json = {
        asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
        extensionsUsed: ['KHR_materials_unlit'],
        materials: [{ name: 'white', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0 }, emissiveFactor: [0, 0, 0], extensions: { KHR_materials_unlit: {} } }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, indices: 3, material: 0 }] }],
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 96 }, { buffer: 0, byteOffset: 96, byteLength: 96 }, { buffer: 0, byteOffset: 192, byteLength: 32 }, { buffer: 0, byteOffset: 224, byteLength: 24 }],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-3, -2, 0], max: [3, 2, 0] },
            { bufferView: 1, componentType: 5126, count: 8, type: 'VEC3' },
            { bufferView: 2, componentType: 5121, normalized: true, count: 8, type: 'VEC4' },
            { bufferView: 3, componentType: 5123, count: 12, type: 'SCALAR' },
        ],
    };
    const url = URL.createObjectURL(buildGLB(json, bin.buffer));
    object.transform.enable = false;
    const root = await engine.res.loadGltf(url) as Object3D;
    URL.revokeObjectURL(url);
    scene.addChild(root);
    const loaded = root.getComponentsInChild(MeshRenderer)[0];
    if (!loaded) throw new Error('the file gave no mesh');
    expect(loaded.geometry.hasAttribute(VertexAttributeName.color)).tobe(true);
    expect(loaded.material.vertexColors).tobe(true);
    const picture = await shot();
    noErrors();
    const a = cell(picture, 4), b = cell(picture, 11);
    // The file's material may be lit or unlit here; either way the halves differ as the colours do.
    if (!(a[0] > a[1] + 0.05 && b[1] > b[0] + 0.05)) throw new Error(`expected a red and a green half, got ${a.map(v => v.toFixed(2))} | ${b.map(v => v.toFixed(2))}`);
})

await test('a texture that cannot be loaded rejects, and is not kept', async () => {
    let message = '';
    const failed = await Promise.race([
        engine.res.loadTexture('/__missing__/nothing-here.png').then(() => 'loaded', e => { message = String(e?.message ?? e); return 'rejected'; }),
        new Promise<string>(r => setTimeout(() => r('still waiting'), 20000)),
    ]);
    if (failed !== 'rejected') throw new Error(`loadTexture of a missing file: ${failed}`);
    expect(message.length > 0).tobe(true);
    expect(!!engine.res.getTexture('/__missing__/nothing-here.png')).tobe(false);
})

await test('setClipPlanes rebuilds the projection at once', async () => {
    const before = camera.projectionMatrix.rawData.slice(0, 16);
    camera.far = 5;                 // a plain field: nothing happens yet
    expect(Array.from(camera.projectionMatrix.rawData.slice(0, 16)).join()).tobe(Array.from(before).join());
    camera.setClipPlanes(0.5, 5);
    expect(camera.near).tobe(0.5);
    expect(camera.far).tobe(5);
    if (Array.from(camera.projectionMatrix.rawData.slice(0, 16)).join() === Array.from(before).join()) throw new Error('the projection did not change');
    // field of view and aspect are kept
    expect(camera.projectionMatrix.rawData[0]).toSubequal(before[0], 1e-6);
    expect(camera.projectionMatrix.rawData[5]).toSubequal(before[5], 1e-6);
    camera.setClipPlanes(0.1, 100);
})

await test('pointer positions follow a canvas that moved on the page', async () => {
    const canvas = engine.context3D.canvas as HTMLCanvasElement;
    const at = (x: number, y: number) => canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, pointerId: 1, bubbles: true }));
    const start = canvas.getBoundingClientRect();
    at(start.left + 100, start.top + 40);
    expect(engine.inputSystem.mouseX).tobe(100);
    expect(engine.inputSystem.mouseY).tobe(40);
    const left = canvas.style.left, top = canvas.style.top;
    canvas.style.left = '60px'; canvas.style.top = '25px';
    try {
        const moved = canvas.getBoundingClientRect();
        expect(moved.left - start.left).tobe(60);
        at(moved.left + 100, moved.top + 40);
        expect(engine.inputSystem.mouseX).tobe(100);
        expect(engine.inputSystem.mouseY).tobe(40);
    } finally {
        canvas.style.left = left; canvas.style.top = top;
    }
})

engine.dispose();
setTimeout(end, 500)
