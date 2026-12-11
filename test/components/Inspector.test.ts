import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, GPUProfiler, KeyEvent, LitMaterial, MeshRenderer, Object3D, Scene3D, Vector3, View3D } from '@orillusion/core';
import { Inspector } from '@orillusion/inspector';
import { captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// The inspector panel: scene tree, properties of the selected object, per-pass timings.

const engine: Engine3D = await createVisualEngine({ shadow: { enable: true } });
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 200);
camera.lookAt(new Vector3(0, 4, 9), new Vector3(0, 1, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;
const lightObj = new Object3D();
lightObj.name = 'sun';
lightObj.rotationX = 50; lightObj.rotationY = 160;
lightObj.addComponent(DirectLight).intensity = 3;
scene.addChild(lightObj);
const group = new Object3D();
group.name = 'group';
scene.addChild(group);
const material = new LitMaterial();
material.baseColor = new Color(0.8, 0.2, 0.2, 1); material.roughness = 0.6;
const box = new Object3D();
box.name = 'box';
const renderer = box.addComponent(MeshRenderer);
renderer.geometry = new BoxGeometry(2, 2, 2);
renderer.material = material;
box.y = 1;
group.addChild(box);
engine.startRenderView(view);
await settle(engine, 8);

const inspector = new Inspector(engine, view, { interval: 50 });
const rows = () => Array.from(inspector.element.querySelectorAll<HTMLElement>('.row'));
const row = (name: string) => rows().find(r => r.firstChild!.textContent === name)!;
const field = (name: string) => inspector.element.querySelector<HTMLInputElement>(`input[data-field="${name}"]`)!;
const type = (input: HTMLInputElement, value: string) => { input.value = value; input.dispatchEvent(new Event('input')); };

await test('lists the scene as a tree, with the components of each object', async () => {
    const tree = inspector.tree();
    // (the scene may hold objects of its own next to these)
    const named = tree.filter(r => ['camera', 'sun', 'group', 'box'].includes(r.name));
    expect(named.map(r => `${r.depth}:${r.name}`)).toEqual(['0:camera', '0:sun', '0:group', '1:box']);
    expect(named[3].components).toEqual(['MeshRenderer']);
    expect(named[1].components).toEqual(['DirectLight']);
    expect(rows().length).tobe(tree.length);
    expect(row('box').style.paddingLeft).tobe('20px');
    expect(row('group').style.paddingLeft).tobe('8px');
})

await test('the tree follows the scene', async () => {
    const extra = new Object3D();
    extra.name = 'extra';
    group.addChild(extra);
    await new Promise(r => setTimeout(r, 150));
    expect(!!row('extra')).tobe(true);
    extra.destroy();
    await new Promise(r => setTimeout(r, 150));
    expect(!!row('extra')).tobe(false);
})

await test('clicking a row selects the object and shows its properties', async () => {
    row('box').click();
    expect(inspector.selected).tobe(box);
    expect(row('box').classList.contains('selected')).tobe(true);
    expect(field('name').value).tobe('box');
    expect(field('position.y').value).tobe('1');
    expect(field('material0.roughness').value).tobe('0.6');
    expect(field('material0.baseColor.r').value).tobe('0.8');
    expect(!!field('component.MeshRenderer')).tobe(true);
})

await test('editing a field changes the scene, and the picture', async () => {
    const before = await captureGrid(engine, view);
    type(field('position.x'), '3');
    expect(box.x).tobe(3);
    type(field('material0.baseColor.g'), '0.9');
    expect(material.baseColor.g).toSubequal(0.9, 1e-6);
    type(field('material0.roughness'), '0.9');
    expect(material.roughness).toSubequal(0.9, 1e-6);
    await settle(engine, 6);
    const after = await captureGrid(engine, view);
    if (compareGrids(before, after).max < 0.1) throw new Error('the picture did not change');

    // and a field follows a change made by the application
    box.y = 2.5;
    await new Promise(r => setTimeout(r, 150));
    expect(field('position.y').value).tobe('2.5');
})

await test('the enabled box hides the object', async () => {
    const shown = await captureGrid(engine, view);
    const enable = field('enable');
    enable.checked = false;
    enable.dispatchEvent(new Event('change'));
    expect(box.transform.enable).tobe(false);
    await settle(engine, 6);
    const hidden = await captureGrid(engine, view);
    { const d = compareGrids(shown, hidden); if (d.max < 0.1) throw new Error(`the box is still drawn (max ${d.max.toFixed(4)}, box at ${box.x},${box.y}, enable ${box.transform.enable}, renderer ${renderer.enable})`); }
    await new Promise(r => setTimeout(r, 150));
    expect(row('box').classList.contains('off')).tobe(true);
    enable.checked = true;
    enable.dispatchEvent(new Event('change'));
    expect(box.transform.enable).tobe(true);
})

await test('lists the render passes, with timings once they are switched on', async () => {
    const passRows = () => Array.from(inspector.element.querySelectorAll<HTMLElement>('tr[data-pass]'));
    const names = passRows().map(r => r.dataset.pass);
    for (const name of ['ColorPass', 'PostPass']) if (!names.includes(name)) throw new Error(`${name} is not listed: ${names.join(' ')}`);
    expect(!!engine.context3D.gpuProfiler?.enabled).tobe(false);
    const toggle = inspector.element.querySelector<HTMLInputElement>('label > input[type=checkbox]')!;
    const profile = Array.from(inspector.element.querySelectorAll<HTMLLabelElement>('label')).find(l => l.textContent!.includes('GPU timings'))!.querySelector('input')!;
    profile.checked = true;
    profile.dispatchEvent(new Event('change'));
    expect(engine.context3D.gpuProfiler!.enabled).tobe(true);
    await settle(engine, 12);
    await new Promise(r => setTimeout(r, 150));
    const color = passRows().find(r => r.dataset.pass === 'ColorPass')!;
    const cells = Array.from(color.querySelectorAll('td')).map(td => td.textContent);
    if (!/^\d+\.\d\d$/.test(cells[3]!)) throw new Error(`no CPU time for ColorPass: ${cells.join('|')}`);
    void toggle;
})

await test('destroy removes the panel and switches the timings off', async () => {
    inspector.destroy();
    expect(document.querySelector('.ori-inspector')).tobe(null);
    expect(!!engine.context3D.gpuProfiler?.enabled).tobe(false);
})

await test('keys typed into a field of the panel are not keys for the scene', async () => {
    const panel = new Inspector(engine, view, { interval: 50 });
    try {
        let downs = 0;
        const count = () => downs++;
        engine.inputSystem.addEventListener(KeyEvent.KEY_DOWN, count, null);
        Array.from(panel.element.querySelectorAll<HTMLElement>('.row')).find(r => r.firstChild!.textContent === 'box')!.click();
        const input = panel.element.querySelector<HTMLInputElement>('input[data-field="name"]')!;
        const press = (target: EventTarget, keyCode: number) => {
            for (const type of ['keydown', 'keyup']) target.dispatchEvent(new KeyboardEvent(type, { keyCode, bubbles: true } as any));
        };
        press(input, 87);
        expect(downs).tobe(0);
        press(document.body, 87);
        expect(downs).tobe(1);
        engine.inputSystem.removeEventListener(KeyEvent.KEY_DOWN, count, null);
    } finally {
        panel.destroy();
    }
})

await test('an object that was destroyed leaves the panel', async () => {
    const panel = new Inspector(engine, view, { interval: 50 });
    try {
        const doomed = new Object3D();
        doomed.name = 'doomed';
        scene.addChild(doomed);
        panel.refresh();
        Array.from(panel.element.querySelectorAll<HTMLElement>('.row')).find(r => r.firstChild!.textContent === 'doomed')!.click();
        expect(panel.selected).tobe(doomed);
        doomed.destroy();
        panel.refresh();
        expect(panel.selected).tobe(null);
    } finally {
        panel.destroy();
    }
})

await test('an application that profiles keeps its profiler through the panel\'s life', async () => {
    GPUProfiler.of(engine.context3D).enabled = true;
    const panel = new Inspector(engine, view, { interval: 50 });
    expect(engine.context3D.gpuProfiler!.enabled).tobe(true);
    panel.destroy();
    expect(engine.context3D.gpuProfiler!.enabled).tobe(true);
    GPUProfiler.of(engine.context3D).enabled = false;
})

await test('disposing the engine takes the panel down', async () => {
    const panel = new Inspector(engine, view, { interval: 30 });
    expect(engine.disposed).tobe(false);
    engine.dispose();
    expect(engine.disposed).tobe(true);
    await new Promise(r => setTimeout(r, 150));
    expect(document.querySelector('.ori-inspector')).tobe(null);
    void panel;
})

setTimeout(end, 500)
