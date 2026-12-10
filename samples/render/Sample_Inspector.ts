import {
    AtmosphericComponent, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, HoverCameraController, LitMaterial, MeshRenderer,
    Object3D, PointLight, Scene3D, SphereGeometry, TorusGeometry, View3D,
} from '@orillusion/core';
import { Inspector } from '@orillusion/inspector';

/**
 * The runtime inspector (`@orillusion/inspector`).
 *
 * Click a row of the scene tree on the right to select an object; its transform, components
 * and material values can be edited in place. Tick *GPU timings* to see what every render
 * pass costs on the GPU.
 */
class Sample_Inspector {
    async run() {
        const engine = await Engine3D.init({ setting: { shadow: { enable: true, shadowBound: 60 } } });
        const scene = new Scene3D();
        scene.addComponent(AtmosphericComponent).sunY = 0.6;
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(45, engine.aspect, 0.1, 500);
        camera.object3D.addComponent(HoverCameraController).setCamera(25, -20, 40);

        const sun = new Object3D();
        sun.name = 'sun';
        sun.rotationX = 45; sun.rotationY = 130;
        const light = sun.addComponent(DirectLight);
        light.intensity = 3; light.castShadow = true;
        scene.addChild(sun);

        const lamp = new Object3D();
        lamp.name = 'lamp';
        lamp.x = -6; lamp.y = 5; lamp.z = 4;
        const point = lamp.addComponent(PointLight);
        point.lightColor = new Color(1, 0.6, 0.3); point.intensity = 40; point.range = 20;
        scene.addChild(lamp);

        const add = (parent: Object3D, name: string, geometry: any, color: Color, x: number, y: number, z: number) => {
            const o = new Object3D();
            o.name = name;
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry;
            const m = new LitMaterial();
            m.name = name;
            m.baseColor = color; m.roughness = 0.6;
            mr.material = m;
            o.x = x; o.y = y; o.z = z;
            parent.addChild(o);
            return o;
        };
        add(scene, 'ground', new BoxGeometry(60, 0.2, 60), new Color(0.6, 0.6, 0.55), 0, -0.1, 0);
        const group = new Object3D();
        group.name = 'shapes';
        scene.addChild(group);
        const box = add(group, 'box', new BoxGeometry(4, 4, 4), new Color(0.85, 0.3, 0.25), -7, 2, 0);
        add(group, 'sphere', new SphereGeometry(2.5, 48, 48), new Color(0.3, 0.6, 0.9), 0, 2.5, 0);
        add(group, 'torus', new TorusGeometry(2.2, 0.8, 32, 64), new Color(0.9, 0.8, 0.3), 7, 3, 0).rotationX = 90;

        const view = new View3D();
        view.scene = scene; view.camera = camera;
        engine.startRenderView(view);

        const inspector = new Inspector(engine, view);
        inspector.select(box);
    }
}

new Sample_Inspector().run();
