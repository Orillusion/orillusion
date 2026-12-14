import { test, expect, end } from '../util'
import { BlendMode, BoxGeometry, CameraUtil, Color, Engine3D, EntityCollect, MeshRenderer, Object3D, Scene3D, UnLitMaterial, Vector3, View3D } from '@orillusion/core';
import { createVisualEngine, settle } from '../visual/VisualHarness';

// The order of a renderer among the others: what the application sets stays, and equal
// orders are drawn as they were added.

const engine: Engine3D = await createVisualEngine({});
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(60, 320 / 180, 0.5, 500);
camera.lookAt(new Vector3(0, 0, 20), new Vector3(0, 0, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;
engine.startRenderView(view);

const material = (transparent: boolean) => {
    const m = new UnLitMaterial();
    m.baseColor = new Color(1, 0, 0, 0.5);
    if (transparent) m.blendMode = BlendMode.ALPHA;
    return m;
};
const add = (transparent: boolean, order?: number, name = ''): MeshRenderer => {
    const object = new Object3D();
    object.name = name;
    const renderer = object.addComponent(MeshRenderer);
    renderer.geometry = new BoxGeometry(1, 1, 1);
    renderer.material = material(transparent);
    if (order !== undefined) renderer.renderOrder = order;
    scene.addChild(object);
    return renderer;
};

await test('an order set before the object joins a scene is kept, and through new materials', async () => {
    const renderer = add(true, 200002);
    await settle(engine, 3);
    expect(renderer.renderOrder).tobe(200002);
    renderer.material = material(true);
    await settle(engine, 2);
    expect(renderer.renderOrder).tobe(200002);
    renderer.object3D.destroy();
})

await test('left alone the order follows the materials', async () => {
    const see = add(true), solid = add(false);
    await settle(engine, 3);
    expect(see.renderOrder).tobe(3000);
    expect(solid.renderOrder).tobe(0);
    solid.material = material(true);
    expect(solid.renderOrder).tobe(3000);
    see.object3D.destroy(); solid.object3D.destroy();
})

await test('a material that becomes blended on a renderer takes the renderer to the transparent ones', async () => {
    const renderer = add(false, undefined, 'late');
    await settle(engine, 3);
    const lists = () => EntityCollect.instance.getRenderNodes(scene, camera);
    expect(lists().opaqueList.includes(renderer)).tobe(true);
    renderer.material.blendMode = BlendMode.ALPHA;
    await settle(engine, 2);
    expect(renderer.renderOrder).tobe(3000);
    expect(lists().opaqueList.includes(renderer)).tobe(false);
    expect(lists().transparentList.includes(renderer)).tobe(true);
    // and back
    renderer.material.blendMode = BlendMode.NONE;
    await settle(engine, 2);
    expect(renderer.renderOrder).tobe(0);
    expect(lists().opaqueList.includes(renderer)).tobe(true);
    expect(lists().transparentList.includes(renderer)).tobe(false);
    renderer.object3D.destroy();
})

await test('transparent renderers are drawn by their order, equal ones as they were added', async () => {
    const made = [add(true, 3005, 'a'), add(true, 3001, 'b'), add(true, 3005, 'c'), add(true, 3001, 'd'), add(true, 3005, 'e')];
    await settle(engine, 3);
    const names = () => EntityCollect.instance.getRenderNodes(scene, camera).transparentList.map(node => node.object3D.name).join('');
    expect(names()).tobe('bdace');
    made[0].renderOrder = 3000;
    await settle(engine, 2);
    expect(names()).tobe('abdce');
    for (const each of made) each.object3D.destroy();
})

const at = (renderer: MeshRenderer, z: number) => { renderer.object3D.z = z; return renderer; };
const transparentNames = () => EntityCollect.instance.getRenderNodes(scene, camera).transparentList.map(node => node.object3D.name).join('');

await test('blended renderers of equal order are drawn from far to near, as the camera sees them now', async () => {
    // added near to far; the camera is at z = 20 looking towards -z
    const made = [at(add(true, undefined, 'n'), 5), at(add(true, undefined, 'm'), 0), at(add(true, undefined, 'f'), -5)];
    await settle(engine, 3);
    expect(transparentNames()).tobe('fmn');
    // from the other side the order turns round, without anything else changing
    camera.lookAt(new Vector3(0, 0, -20), new Vector3(0, 0, 0));
    await settle(engine, 2);
    expect(transparentNames()).tobe('nmf');
    // a renderer moving is noticed too
    made[0].object3D.z = -10;
    await settle(engine, 2);
    expect(transparentNames()).tobe('mfn');
    camera.lookAt(new Vector3(0, 0, 20), new Vector3(0, 0, 0));
    await settle(engine, 2);
    // the render order still comes first
    made[0].renderOrder = 3001;
    await settle(engine, 2);
    expect(transparentNames()).tobe('fmn');
    for (const each of made) each.object3D.destroy();
})

await test('a renderer with needSortOnCameraZ = false keeps to the order it was added in', async () => {
    const made = [at(add(true, undefined, 'n'), 5), at(add(true, undefined, 'm'), 0), at(add(true, undefined, 'f'), -5)];
    for (const each of made) each.needSortOnCameraZ = false;
    await settle(engine, 3);
    expect(transparentNames()).tobe('nmf');
    for (const each of made) each.object3D.destroy();
})

await test('an order a renderer sets in its constructor survives its initialisation', async () => {
    // As ParticleSystem does (3001): the component's init runs after the constructor.
    class Ordered extends MeshRenderer {
        constructor() { super(); this.renderOrder = 3001; }
    }
    const object = new Object3D();
    object.name = 'ordered';
    const renderer = object.addComponent(Ordered);
    renderer.geometry = new BoxGeometry(1, 1, 1);
    renderer.material = material(true);
    scene.addChild(object);
    await settle(engine, 3);
    expect(renderer.renderOrder).tobe(3001);
    expect(EntityCollect.instance.getRenderNodes(scene, camera).transparentList.includes(renderer)).tobe(true);
    object.destroy();
})

await test('opaque renderers too, once one has an order', async () => {
    const made = [add(false, undefined, 'a'), add(false, undefined, 'b'), add(false, undefined, 'c')];
    await settle(engine, 3);
    const names = () => EntityCollect.instance.getRenderNodes(scene, camera).opaqueList.map(node => node.object3D.name).join('');
    expect(names()).tobe('abc');
    made[0].renderOrder = 5;
    await settle(engine, 2);
    expect(names()).tobe('bca');
    for (const each of made) each.object3D.destroy();
})

setTimeout(end, 500)
