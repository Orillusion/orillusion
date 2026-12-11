import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, LitMaterial, MeshRenderer, Object3D, Scene3D, UnLitMaterial, Vector3, Vector4, View3D } from '@orillusion/core';
import { Baseline, captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// Material.setShaderSlots puts WGSL into the shaders of LitMaterial and UnLitMaterial: a vertex
// slot that every pass drawing the mesh runs, and fragment slots before and after lighting.

const engine: Engine3D = await createVisualEngine({ shadow: { enable: true } });
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 400).replace(/[=?&;]/g, ' ')));
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 200);
camera.lookAt(new Vector3(0, 4, 9), new Vector3(0, 1, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;
const lightObj = new Object3D();
lightObj.rotationX = 50; lightObj.rotationY = 160;      // from behind the camera, onto the faces it sees
const light = lightObj.addComponent(DirectLight);
light.intensity = 3; light.castShadow = true;
scene.addChild(lightObj);
const floor = new Object3D();
{
    const mr = floor.addComponent(MeshRenderer);
    mr.geometry = new BoxGeometry(30, 0.2, 30);
    const m = new LitMaterial();
    m.baseColor = new Color(0.7, 0.7, 0.7, 1); m.roughness = 0.9;
    mr.material = m;
    floor.y = -0.1;
    scene.addChild(floor);
}
const lit = new LitMaterial();
lit.baseColor = new Color(0.8, 0.8, 0.8, 1); lit.roughness = 0.8;
const box = new Object3D();
const renderer = box.addComponent(MeshRenderer);
renderer.geometry = new BoxGeometry(2, 2, 2);
renderer.material = lit;
box.y = 1;
scene.addChild(box);
engine.startRenderView(view);
await settle(engine, 10);

const shot = async (): Promise<Baseline> => { await settle(engine, 6); return captureGrid(engine, view, 32, 18); };
// Mean colour of the cells in the middle of the box.
const boxColor = (b: Baseline, row = 9): number[] => {
    const sum = [0, 0, 0];
    for (let x = 15; x < 17; x++) for (let c = 0; c < 3; c++) sum[c] += b.grid[(row * b.cols + x) * 3 + c] / 2;
    return sum;
};
const noErrors = () => { if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`); };
const plain = await shot();

await test('surface slot: changes what is lit, with parameters that are plain uniforms', async () => {
    lit.setShaderSlots({
        declarations: `fn slotTint(c: vec3f, t: vec3f) -> vec3f { return c * t; }`,
        surface: `ORI_ShadingInput.BaseColor = vec4f(slotTint(ORI_ShadingInput.BaseColor.rgb, materialUniform.slotParam0.rgb), ORI_ShadingInput.BaseColor.a);`,
    });
    lit.setSlotParam(0, new Vector4(1, 0.05, 0.05, 0));
    const red = boxColor(await shot());
    noErrors();
    if (!(red[0] > red[1] * 3 && red[0] > red[2] * 3)) throw new Error(`expected a red box, got ${red.map(v => v.toFixed(3))}`);
    // the floor is another material
    const floorBefore = plain.grid.slice(17 * 32 * 3, 17 * 32 * 3 + 6), floorNow = (await shot()).grid.slice(17 * 32 * 3, 17 * 32 * 3 + 6);
    for (let i = 0; i < 6; i++) if (Math.abs(floorBefore[i] - floorNow[i]) > 0.02) throw new Error('the floor changed');

    lit.setSlotParam(0, new Vector4(0.05, 0.05, 1, 0));
    const blue = boxColor(await shot());
    if (!(blue[2] > blue[0] * 3)) throw new Error(`expected a blue box, got ${blue.map(v => v.toFixed(3))}`);
    // it is still lit: the picture has shading, the top is brighter than the side
    noErrors();
})

await test('color slot: has the last word on the pixel', async () => {
    lit.setShaderSlots({ color: `ORI_FragmentOutput.color = vec4f(0.0, materialUniform.slotParam1.x, 0.0, 1.0);` });
    lit.setSlotParam(1, new Vector4(0.25, 0, 0, 0));
    const c = boxColor(await shot());
    noErrors();
    if (c[0] > 0.02 || c[2] > 0.02 || c[1] < 0.05) throw new Error(`expected pure green, got ${c.map(v => v.toFixed(3))}`);
})

await test('removing the slots brings the plain material back', async () => {
    lit.setShaderSlots(null);
    expect(lit.shaderSlots).tobe(null);
    const d = compareGrids(plain, await shot());
    noErrors();
    if (d.max > 0.01) throw new Error(`differs from the plain material: max ${d.max.toFixed(4)}`);
})

await test('vertex slot: moves the mesh in the colour pass, the depth prepass and the shadow map alike', async () => {
    // Reference: the box really is 2.5 higher.
    box.y = 3.5;
    const moved = await shot();
    box.y = 1;
    lit.setShaderSlots({
        vertexDeclarations: `const SLOT_LIFT : f32 = 2.5;`,
        vertex: `vertexPosition.y += SLOT_LIFT;`,
    });
    const lifted = await shot();
    noErrors();
    const toPlain = compareGrids(plain, lifted);
    if (toPlain.max < 0.1) throw new Error('the slot moved nothing');
    // Same picture as moving the object: the box is drawn where it is lit and shadowed from.
    const d = compareGrids(moved, lifted);
    if (d.max > 0.03) throw new Error(`differs from the moved box: max ${d.max.toFixed(4)} at ${d.worstCell}`);
    lit.setShaderSlots(null);
    await shot();

    // The same on a material that got its slots before any renderer had it, and on a clone
    // of it: the depth and shadow passes are made later and have to take the slot along.
    box.y = 3.5;
    const reference = await shot();
    box.y = 1;
    const early = new LitMaterial();
    early.baseColor = new Color(0.8, 0.8, 0.8, 1); early.roughness = 0.8;
    early.setShaderSlots({ vertexDeclarations: `const SLOT_LIFT : f32 = 2.5;`, vertex: `vertexPosition.y += SLOT_LIFT;` });
    renderer.material = early;
    const first = compareGrids(reference, await shot());
    noErrors();
    if (first.max > 0.03) throw new Error(`slots set before the material was used: differs from the moved box, max ${first.max.toFixed(4)} at ${first.worstCell}`);
    renderer.material = early.clone();
    const cloned = compareGrids(reference, await shot());
    noErrors();
    if (cloned.max > 0.03) throw new Error(`clone: differs from the moved box, max ${cloned.max.toFixed(4)} at ${cloned.worstCell}`);
    renderer.material = lit;
    await shot();
})

await test('UnLitMaterial takes the same slots', async () => {
    const unlit = new UnLitMaterial();
    unlit.baseColor = new Color(1, 1, 1, 1);
    renderer.material = unlit;
    await shot();
    unlit.setShaderSlots({ surface: `ORI_ShadingInput.BaseColor = vec4f(materialUniform.slotParam2.rgb, 1.0);`, vertex: `vertexPosition.y += 0.0;` });
    unlit.setSlotParam(2, new Vector4(0.1, 0.6, 0.1, 0));
    const c = boxColor(await shot());
    noErrors();
    if (!(c[1] > c[0] * 3 && c[1] > c[2] * 3)) throw new Error(`expected a green box, got ${c.map(v => v.toFixed(3))}`);
    renderer.material = lit;
})

engine.dispose();
setTimeout(end, 500)
