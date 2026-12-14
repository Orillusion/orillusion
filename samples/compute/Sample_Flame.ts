
import { AtmosphericComponent, BloomPost, CameraUtil, Color, ComponentBase, DirectLight, Engine3D, HoverCameraController, LitMaterial, MeshRenderer, Object3D, PlaneGeometry, PointLight, PostProcessingComponent, Scene3D, Time, Vector3, View3D } from "@orillusion/core";
import { GUIHelp } from "@orillusion/debug/GUIHelp";
import { FlameSimulator } from "./flame/FlameSimulator";
import { FlameSimulatorMaterial } from "./flame/FlameSimulatorMaterial";

/** The fire's light on the figure and the ground: warm, and never still. */
class Flicker extends ComponentBase {
    public light: PointLight;
    public base = 0.6;
    onUpdate() {
        const t = Time.time * 0.001;
        const wave = Math.sin(t * 11.3) * 0.5 + Math.sin(t * 27.1 + 1.7) * 0.3 + Math.sin(t * 4.3 + 0.4) * 0.2;
        this.light.intensity = this.base * (0.85 + 0.15 * wave);
    }
}

// A figure walking in place on fire: particles leave its animated, skinned surface, rise
// and curl in a noise field on the GPU, and burn out from white-yellow to dark red.
export class Demo_Flame {
    engine: Engine3D;
    constructor() { }

    protected mLastPoint: Vector3 = new Vector3();
    protected mVelocity: Vector3 = new Vector3();

    async run() {
        const engine = this.engine = await Engine3D.init({});

        GUIHelp.init();

        let scene = new Scene3D();
        let sky = scene.addComponent(AtmosphericComponent);
        // dusk, so the fire is what lights the scene
        sky.sunY = 0.1;
        await this.initScene(scene);

        let camera = CameraUtil.createCamera3DObject(scene);

        camera.perspective(60, engine.context3D.aspect, 0.01, 10000.0);
        let ctl = camera.object3D.addComponent(HoverCameraController);
        ctl.setCamera(20, -8, 4.5, new Vector3(0, 0.2, 0));

        let view = new View3D();
        view.scene = scene;
        view.camera = camera;
        engine.startRenderView(view);

        let post = scene.addComponent(PostProcessingComponent);
        let bloom = post.addPost(BloomPost);
        bloom.bloomIntensity = 0.7;
        bloom.luminanceThreshole = 0.8;
    }

    async initScene(scene: Scene3D) {
        let cesiumMan = await this.engine.res.loadGltf('gltfs/CesiumMan/CesiumMan.gltf');
        // cesiumMan.transform.localScale.set(10, 10, 10);
        cesiumMan.rotationX = -90;
        cesiumMan.rotationY = 180;
        cesiumMan.y = -0.8;
        scene.addChild(cesiumMan);

        {
            // the ground the figure stands on
            let obj = new Object3D();
            obj.y = -0.8;
            let mr = obj.addComponent(MeshRenderer);
            mr.geometry = new PlaneGeometry(40, 40, 1, 1, Vector3.Y_AXIS);
            let ground = new LitMaterial();
            ground.baseColor = new Color(0.35, 0.33, 0.3, 1);
            ground.roughness = 0.9;
            ground.metallic = 0;
            mr.material = ground;
            scene.addChild(obj);
        }

        {
            // the fire's light, at the figure's chest
            let obj = new Object3D();
            obj.y = 0.3;
            let light = obj.addComponent(PointLight);
            light.lightColor = new Color(1.0, 0.5, 0.18);
            light.range = 10;
            light.radius = 0.3;
            light.intensity = 0.6;
            obj.addComponent(Flicker).light = light;
            scene.addChild(obj);
        }

        {
            let obj = new Object3D();
            obj.rotationX = 120;
            obj.rotationY = 306;
            let light = obj.addComponent(DirectLight);
            light.intensity = 0.6;
            light.castShadow = true;
            scene.addChild(obj);
        }

        let emulation = cesiumMan.addComponent(FlameSimulator);
        emulation.alwaysRender = true;
        emulation.geometry = new PlaneGeometry(0.06, 0.06, 1.0, 1.0, Vector3.Z_AXIS);
        emulation.material = new FlameSimulatorMaterial();

    }

    async initComputeBuffer() { }
}
