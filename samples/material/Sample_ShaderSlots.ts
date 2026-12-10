import { GUIHelp } from '@orillusion/debug/GUIHelp';
import {
    AtmosphericComponent, BoxGeometry, CameraUtil, Color, CylinderGeometry, DirectLight, Engine3D, HoverCameraController,
    LitMaterial, MeshRenderer, Object3D, Scene3D, SphereGeometry, Vector4, View3D,
} from '@orillusion/core';

/**
 * Shader slots: WGSL placed into LitMaterial without writing a shader.
 *
 * The stalks sway through a `vertex` slot. It runs in the depth prepass and the shadow maps
 * too, so the shadows on the ground sway with them. The sphere gets stripes through a
 * `surface` slot, lit like any base colour, with their number and colour as plain uniforms
 * (`setSlotParam`), and a rim glow through a `color` slot.
 */
class Sample_ShaderSlots {
    async run() {
        const engine = await Engine3D.init({ setting: { shadow: { enable: true, shadowBound: 40 } } });
        const scene = new Scene3D();
        scene.addComponent(AtmosphericComponent).sunY = 0.6;
        const camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(45, engine.aspect, 0.1, 500);
        camera.object3D.addComponent(HoverCameraController).setCamera(25, -20, 30);

        const lightObj = new Object3D();
        lightObj.rotationX = 45; lightObj.rotationY = 130;
        const light = lightObj.addComponent(DirectLight);
        light.intensity = 3; light.castShadow = true;
        scene.addChild(lightObj);

        const add = (geometry: any, material: LitMaterial, x: number, y: number, z: number) => {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry; mr.material = material;
            o.x = x; o.y = y; o.z = z;
            scene.addChild(o);
            return o;
        };

        const ground = new LitMaterial();
        ground.baseColor = new Color(0.55, 0.55, 0.5); ground.roughness = 0.9;
        add(new BoxGeometry(60, 0.2, 60), ground, 0, -0.1, 0);

        // Stalks that bend with height. The sway is in object space, where y = -3 is the foot.
        const stalk = new LitMaterial();
        stalk.baseColor = new Color(0.25, 0.6, 0.2); stalk.roughness = 0.8;
        stalk.setShaderSlots({
            vertexDeclarations: `const SWAY : f32 = 0.6;`,
            vertex: `
                let lift = (vertexPosition.y + 3.0) / 6.0;
                vertexPosition.x += sin(globalUniform.time * 0.002 + f32(vertex.index) * 1.7) * SWAY * lift * lift;`,
        });
        const stalkGeometry = new CylinderGeometry(0.12, 0.2, 6, 8, 12);
        for (let i = 0; i < 40; i++) add(stalkGeometry, stalk, -12 + (i % 8) * 1.4, 3, -8 + Math.floor(i / 8) * 1.6);

        // Stripes and a rim glow.
        const striped = new LitMaterial();
        striped.baseColor = new Color(0.9, 0.9, 0.9); striped.roughness = 0.5;
        striped.setShaderSlots({
            surface: `
                let stripe = step(0.5, fract(ORI_VertexVarying.vWorldPos.y * materialUniform.slotParam0.x));
                ORI_ShadingInput.BaseColor = vec4f(mix(ORI_ShadingInput.BaseColor.rgb, materialUniform.slotParam1.rgb, stripe), ORI_ShadingInput.BaseColor.a);`,
            color: `
                let rim = pow(1.0 - saturate(dot(normalize(ORI_VertexVarying.vWorldNormal), normalize(globalUniform.CameraPos.xyz - ORI_VertexVarying.vWorldPos.xyz))), 3.0);
                ORI_FragmentOutput.color = vec4f(ORI_FragmentOutput.color.rgb + materialUniform.slotParam2.rgb * rim * materialUniform.slotParam2.a, ORI_FragmentOutput.color.a);`,
        });
        const state = { stripes: 1.2, stripeR: 0.9, stripeG: 0.25, stripeB: 0.1, rim: 1.5 };
        const apply = () => {
            striped.setSlotParam(0, new Vector4(state.stripes, 0, 0, 0));
            striped.setSlotParam(1, new Vector4(state.stripeR, state.stripeG, state.stripeB, 0));
            striped.setSlotParam(2, new Vector4(0.3, 0.6, 1.0, state.rim));
        };
        apply();
        add(new SphereGeometry(4, 64, 64), striped, 8, 4, 0);

        const view = new View3D();
        view.scene = scene; view.camera = camera;
        engine.startRenderView(view);

        GUIHelp.init();
        const f = GUIHelp.addFolder('slot parameters (uniforms)');
        f.add(state, 'stripes', 0.2, 4, 0.01).onChange(apply);
        f.add(state, 'stripeR', 0, 1, 0.01).onChange(apply);
        f.add(state, 'stripeG', 0, 1, 0.01).onChange(apply);
        f.add(state, 'stripeB', 0, 1, 0.01).onChange(apply);
        f.add(state, 'rim', 0, 4, 0.01).onChange(apply);
        f.open();
    }
}

new Sample_ShaderSlots().run();
