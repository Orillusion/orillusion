import { GUIHelp } from '@orillusion/debug/GUIHelp';
import {
    AtmosphericComponent, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, EXT_meshopt_compression, HoverCameraController, KelvinUtil,
    LitMaterial, MeshRenderer, Object3D, Scene3D, View3D,
} from '@orillusion/core';
import { buildInstancingDemoGLB, buildMeshoptDemoGLB } from '@samples/utils/MeshoptGLBBuilder';

/**
 * EXT_meshopt_compression and EXT_mesh_gpu_instancing — both .glb files are
 * generated in memory (see `samples/utils/MeshoptGLBBuilder.ts`):
 *
 *  - back row: a sphere and a box whose buffer views are meshopt-compressed
 *    (attribute, triangle and index-sequence streams, octahedral and
 *    exponential filters). They are decoded in a Web Worker.
 *  - front: 12 × 4 instances of a two-primitive mesh from one node with
 *    EXT_mesh_gpu_instancing; the instance rotations are meshopt-compressed
 *    quaternions. Each primitive is drawn with one instanced draw call.
 */
class Sample_GLTFMeshopt {
    async run() {
        // the decoder shipped in packages/meshopt; host this file with your application
        EXT_meshopt_compression.decoderPath = new URL('../../packages/meshopt/meshopt_decoder.js', import.meta.url).href;

        const engine = await Engine3D.init({ setting: { shadow: { enable: true, shadowBound: 40 } } });
        const scene = new Scene3D();
        scene.addComponent(AtmosphericComponent).sunY = 0.6;

        const camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(45, engine.aspect, 0.1, 500);
        camera.object3D.addComponent(HoverCameraController).setCamera(15, -20, 26);

        const lightObj = new Object3D();
        lightObj.rotationX = 40; lightObj.rotationY = 140;
        const light = lightObj.addComponent(DirectLight);
        light.lightColor = KelvinUtil.color_temperature_to_rgb(5600);
        light.intensity = 3.5; light.castShadow = true;
        scene.addChild(lightObj);

        const floor = new Object3D();
        const fm = floor.addComponent(MeshRenderer);
        fm.geometry = new BoxGeometry(40, 1, 40);
        const mat = new LitMaterial(); mat.baseColor = new Color(0.5, 0.5, 0.52); mat.roughness = 0.9; mat.metallic = 0;
        fm.material = mat; fm.castShadow = false;
        floor.y = -5;
        scene.addChild(floor);

        const plain = await buildMeshoptDemoGLB(false, 64);
        const packed = await buildMeshoptDemoGLB(true, 64);
        const meshes = await engine.res.loadGltf(URL.createObjectURL(packed.blob));
        meshes.y = 1; meshes.z = -7;
        scene.addChild(meshes);

        const instancing = await buildInstancingDemoGLB({ columns: 12, rows: 4, instanced: true, meshopt: true });
        const instances = await engine.res.loadGltf(URL.createObjectURL(instancing.blob));
        instances.z = 4;
        scene.addChild(instances);

        const view = new View3D();
        view.scene = scene;
        view.camera = camera;
        engine.startRenderView(view);

        GUIHelp.init();
        const f = GUIHelp.addFolder('EXT_meshopt_compression');
        const state = {
            plainBytes: plain.binBytes,
            meshoptBytes: packed.binBytes,
            ratio: (packed.binBytes / plain.binBytes * 100).toFixed(1) + '%',
            instances: instancing.count,
            meshRenderers: instances.getComponentsInChild(MeshRenderer).length,
        };
        f.add(state, 'plainBytes');
        f.add(state, 'meshoptBytes');
        f.add(state, 'ratio');
        f.open();
        const g = GUIHelp.addFolder('EXT_mesh_gpu_instancing');
        g.add(state, 'instances');
        g.add(state, 'meshRenderers');
        g.open();
    }
}

new Sample_GLTFMeshopt().run();
