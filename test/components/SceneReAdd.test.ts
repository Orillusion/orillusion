import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, DirectLight, InstanceDrawComponent, LitMaterial, MeshRenderer, Object3D, Scene3D, Vector3, View3D } from '@orillusion/core';
import { captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// An object taken out of the scene and added back must be drawn again.
const engine = await createVisualEngine();
const scene = new Scene3D();
const view = new View3D();
view.scene = scene;
view.camera = CameraUtil.createCamera3DObject(scene, 'camera');
view.camera.perspective(50, 320 / 180, 0.1, 100);
view.camera.lookAt(new Vector3(0, 0, 9), new Vector3(0, 0, 0));
{
    const o = new Object3D();
    o.rotationX = 35; o.rotationY = 150;
    o.addComponent(DirectLight).intensity = 4;
    scene.addChild(o);
}
engine.startRenderView(view);

const shot = async () => {
    await settle(engine, 8);
    return captureGrid(engine, view, 32, 18);
};
let full: any = null;
const contrast = (g: { grid: number[] }) => Math.max(...g.grid) - Math.min(...g.grid);

function boxes(instanced: boolean): Object3D {
    const group = new Object3D();
    const geometry = new BoxGeometry(1.5, 1.5, 1.5), material = new LitMaterial();
    for (let i = 0; i < 3; i++) {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = geometry; mr.material = material;
        o.x = i * 2.5 - 2.5; o.rotationY = 30;
        group.addChild(o);
    }
    if (instanced) group.addComponent(InstanceDrawComponent);
    return group;
}

for (const instanced of [false, true]) {
    await test(`${instanced ? 'instanced group' : 'mesh renderers'}: removeChild then addChild draws the same image again`, async () => {
        const group = boxes(instanced);
        const renderers = group.getComponentsInChild(MeshRenderer);
        scene.addChild(group);
        const first = await shot();
        if (contrast(first) < 0.1) throw new Error(`nothing drawn on first add (contrast ${contrast(first)})`);
        full ||= first;

        scene.removeChild(group);
        const removed = await shot();
        if (contrast(removed) > 0.01) throw new Error(`still drawn after removeChild (contrast ${contrast(removed)})`);
        // being out of the scene is not the same as being disabled (an instanced group disables its members itself)
        if (!instanced) expect(renderers.every(r => r.enable)).tobe(true);

        scene.addChild(group);
        const again = await shot();
        const d = compareGrids(first, again);
        if (d.max > 0.01) throw new Error(`image after re-adding differs from the first one: max ${d.max}, contrast ${contrast(again)}`);

        // and once more, to a different parent
        scene.removeChild(group);
        const holder = new Object3D();
        scene.addChild(holder);
        holder.addChild(group);
        const third = await shot();
        if (compareGrids(first, third).max > 0.01) throw new Error(`image under a new parent differs: max ${compareGrids(first, third).max}`);
        scene.removeChild(holder);
        await settle(engine, 2);
    })
}

await test('a renderer disabled by the user stays disabled across removeChild / addChild', async () => {
    const group = boxes(false);
    const renderers = group.getComponentsInChild(MeshRenderer);
    renderers[0].enable = false;
    scene.addChild(group);
    const two = await shot();
    scene.removeChild(group);
    await settle(engine, 2);
    scene.addChild(group);
    const again = await shot();
    expect(renderers[0].enable).tobe(false);
    expect(renderers[1].enable && renderers[2].enable).tobe(true);
    if (compareGrids(two, again).max > 0.01) throw new Error(`image differs: max ${compareGrids(two, again).max}`);
    renderers[0].enable = true;
    const three = await shot();
    if (compareGrids(two, full).max < 0.05) throw new Error('the disabled box was drawn');
    if (compareGrids(three, full).max > 0.01) throw new Error(`enabling the box again did not restore the full image: max ${compareGrids(three, full).max}, vs two ${compareGrids(two, three).max}`);
    scene.removeChild(group);
})

setTimeout(end, 500)
