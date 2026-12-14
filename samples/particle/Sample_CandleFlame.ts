import {
    AtmosphericComponent, BloomPost, BoxGeometry, CameraUtil, Color, ComponentBase, CylinderGeometry, Engine3D, HoverCameraController, LitMaterial, MeshRenderer, Object3D, PlaneGeometry, PointLight,
    PostProcessingComponent, Scene3D, SphereGeometry, Time, UnLitMaterial, Vector3, Vector4, View3D
} from '@orillusion/core';

import {
    ParticleSystem, ParticleMaterial, ParticleStandardSimulator, EmitLocation, ParticleEmitterModule, ParticleGravityModifierModule, ParticleOverLifeColorModule, ParticleOverLifeScaleModule, ShapeType, SimulatorSpace
} from '@orillusion/particle';

/** A candle's light: warm, and never quite still. */
class Flicker extends ComponentBase {
    public light: PointLight;
    public base = 60;
    onUpdate() {
        const t = Time.time * 0.001;
        const wave = Math.sin(t * 9.1) * 0.5 + Math.sin(t * 23.7 + 1.3) * 0.3 + Math.sin(t * 3.1 + 0.7) * 0.2;
        this.light.intensity = this.base * (0.9 + 0.1 * wave);
        this.object3D.x = Math.sin(t * 5.3) * 0.15;
        this.object3D.z = Math.cos(t * 4.1) * 0.15;
    }
}

// A candle on the floor of a dim room: a particle flame on its wick, lighting the room
// with a warm point light that flickers and casts soft shadows.
export class Sample_CandleFlame {
    engine: Engine3D;
    lightObj: Object3D;
    async run() {
        const engine = this.engine = await Engine3D.init({
            setting: {
                shadow: {
                    enable: true,
                    autoUpdate: true,
                    updateFrameRate: 1,
                },
            },
        });

        let scene = new Scene3D();
        let sky = scene.addComponent(AtmosphericComponent);
        // A dim evening: the candle is the light that matters.
        sky.sunY = 0.12;
        let camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(60, engine.context3D.aspect, 0.1, 5000.0);

        let ctrl = camera.object3D.addComponent(HoverCameraController);
        ctrl.setCamera(30, -12, 42, new Vector3(0, 12, 51));

        await this.initScene(scene);
        let view = new View3D();
        view.scene = scene;
        view.camera = camera;

        engine.startRenderView(view);

        // the flame glows
        let post = scene.addComponent(PostProcessingComponent);
        let bloom = post.addPost(BloomPost);
        bloom.bloomIntensity = 0.8;
        bloom.luminanceThreshole = 0.9;
    }

    async addCandle(scene: Scene3D) {
        // the candle: wax and a wick, standing on the floor (whose top is at y = 2.5)
        let wax = new LitMaterial();
        wax.baseColor = new Color(0.95, 0.9, 0.8, 1);
        wax.roughness = 0.45;
        wax.metallic = 0;
        // wax lets the flame's light through: a faint warm glow of its own
        wax.emissiveMap = this.engine.res.whiteTexture;
        wax.emissiveColor = new Color(1.0, 0.72, 0.45, 1);
        wax.emissiveIntensity = 0.5;
        let candle = new Object3D();
        let candleMr = candle.addComponent(MeshRenderer);
        candleMr.geometry = new CylinderGeometry(1.6, 1.7, 9, 32, 1);
        candleMr.material = wax;
        candle.x = 0; candle.y = 2.5 + 4.5; candle.z = 51;
        scene.addChild(candle);

        let wickMat = new LitMaterial();
        wickMat.baseColor = new Color(0.08, 0.06, 0.05, 1);
        wickMat.roughness = 1;
        let wick = new Object3D();
        let wickMr = wick.addComponent(MeshRenderer);
        wickMr.geometry = new CylinderGeometry(0.08, 0.08, 0.8, 8, 1);
        wickMr.material = wickMat;
        wickMr.castShadow = false;
        wick.x = 0; wick.y = 2.5 + 9 + 0.35; wick.z = 51;
        scene.addChild(wick);

        // the glowing core of the flame, the brightest part
        let core = new Object3D();
        let coreMr = core.addComponent(MeshRenderer);
        coreMr.geometry = new SphereGeometry(0.22, 12, 12);
        let coreMat = new UnLitMaterial();
        coreMat.baseColor = new Color(1.0, 0.85, 0.55, 1);
        coreMr.material = coreMat;
        coreMr.castShadow = false;
        core.x = 0; core.y = 2.5 + 9 + 0.95; core.z = 51;
        core.scaleY = 1.8;
        scene.addChild(core);
    }

    async addParticleTo(scene: Scene3D) {
        // the flame, from the top of the wick
        let obj = new Object3D();
        obj.x = 0;
        obj.y = 2.5 + 9 + 0.7;
        obj.z = 51;
        scene.addChild(obj);

        let particleSystem = obj.addComponent(ParticleSystem);

        {
            let lightObj = this.lightObj = new Object3D();
            lightObj.y = 1.5;
            let pl = lightObj.addComponent(PointLight);
            pl.range = 140;
            pl.radius = 0.3;
            pl.intensity = 60;
            pl.castShadow = true;
            pl.realTimeShadow = true;
            // candlelight, about 1800 K
            pl.lightColor = new Color(1.0, 0.55, 0.22);
            let flicker = lightObj.addComponent(Flicker);
            flicker.light = pl;
            obj.addChild(lightObj);
        }

        let material = new ParticleMaterial();
        material.baseMap = await this.engine.res.loadTexture('particle/fx_a_glow_003.png');

        particleSystem.geometry = new PlaneGeometry(1.9, 1.9, 1, 1, Vector3.Z_AXIS);
        particleSystem.material = material;

        let simulator = particleSystem.useSimulator(ParticleStandardSimulator);
        simulator.simulatorSpace = SimulatorSpace.Local;

        let emitter = simulator.addModule(ParticleEmitterModule);
        emitter.maxParticle = 2000;
        emitter.duration = 10;
        emitter.emissionRate = 160;
        emitter.startLifecycle.setScalar(0.7);
        emitter.startVelocityY.setScalar(2.2);
        emitter.shapeType = ShapeType.Circle;
        emitter.radius = 0.18;
        emitter.emitLocation = EmitLocation.Shell;

        // hot air rises: the flame speeds up as it climbs
        simulator.addModule(ParticleGravityModifierModule).gravity = new Vector3(0, 2.5, 0);

        // wide at the base, a point at the tip
        let overLifeScale = simulator.addModule(ParticleOverLifeScaleModule);
        overLifeScale.scaleSegments = [new Vector4(1.0, 1.25, 1.0, 1), new Vector4(0.25, 0.4, 0.25, 1)];

        // white-yellow at the wick, orange then red, gone at the tip
        let overLifeColorModule = simulator.addModule(ParticleOverLifeColorModule);
        overLifeColorModule.startColor = new Color(1.0, 0.78, 0.4);
        overLifeColorModule.endColor = new Color(1.0, 0.18, 0.02);
        overLifeColorModule.startAlpha = 1.0;
        overLifeColorModule.endAlpha = 0.0;

        particleSystem.play();
    }

    async initScene(scene: Scene3D) {
        await this.addCandle(scene);
        await this.addParticleTo(scene);

        let chair = await this.engine.res.loadGltf('PBR/SheenChair/SheenChair.gltf');
        chair.scaleX = chair.scaleY = chair.scaleZ = 60;
        chair.transform.y = 0;
        scene.addChild(chair);

        let Duck = await this.engine.res.loadGltf('PBR/Duck/Duck.gltf');
        Duck.scaleX = Duck.scaleY = Duck.scaleZ = 0.15;
        Duck.transform.y = 0;
        Duck.transform.x = -16;
        Duck.transform.z = 36;
        scene.addChild(Duck);

        {
            let mat = new LitMaterial();
            mat.baseMap = this.engine.res.whiteTexture;
            mat.normalMap = this.engine.res.normalTexture;
            mat.aoMap = this.engine.res.whiteTexture;
            mat.roughness = 0.6;
            mat.metallic = 0;
            mat.baseColor = new Color(0.55, 0.5, 0.45, 1);

            let floor = new Object3D();
            let floorMr = floor.addComponent(MeshRenderer);
            floorMr.geometry = new BoxGeometry(1000, 5, 1000);
            floorMr.material = mat;
            scene.addChild(floor);

            let ball = new Object3D();
            let mr = ball.addComponent(MeshRenderer);
            mr.geometry = new SphereGeometry(6, 20, 20);
            mr.material = mat;
            scene.addChild(ball);
            ball.transform.x = -17;
            ball.transform.y = 34;
            ball.transform.z = 23;

            //walls
            const wall = (geometry: BoxGeometry, x: number, z: number) => {
                let w = new Object3D();
                let wmr = w.addComponent(MeshRenderer);
                wmr.geometry = geometry;
                wmr.material = mat;
                w.x = x; w.z = z;
                scene.addChild(w);
            };
            wall(new BoxGeometry(500, 500, 10), 0, -200);
            wall(new BoxGeometry(500, 500, 10), 0, 200);
            wall(new BoxGeometry(10, 500, 500), -200, 0);
            wall(new BoxGeometry(10, 500, 500), 200, 0);
        }
    }
}
