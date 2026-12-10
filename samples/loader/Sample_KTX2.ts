import { BasisTranscoder, CompressedTexture2D, Engine3D, MeshRenderer, Object3D, PlaneGeometry, Scene3D, UnLitMaterial, Vector3 } from "@orillusion/core";
import { GUIHelp } from "@orillusion/debug/GUIHelp";
import { createExampleScene, createSceneParam } from "@samples/utils/ExampleScene";
import { buildKTX2QuadGLB } from "@samples/utils/GLBBuilder";
import etc1sUrl from "../../test/assets/ktx2/etc1s_512_mips.ktx2?url";
import uastcUrl from "../../test/assets/ktx2/uastc_zstd_1000x1392.ktx2?url";

// Sample to load KTX2 (Basis Universal) textures: stand-alone files and a glTF
// that references one through KHR_texture_basisu. The textures are transcoded
// in a Web Worker and stay block-compressed in GPU memory.
export class Sample_KTX2 {
    engine: Engine3D;
    scene: Scene3D;

    async run() {
        // Folder with basis_transcoder.js / .wasm; here the copy in the repository.
        BasisTranscoder.transcoderPath = '/packages/basis/';

        GUIHelp.init();
        const engine = this.engine = await Engine3D.init();
        let param = createSceneParam();
        param.camera.distance = 12;
        let ex = createExampleScene(engine, param);
        this.scene = ex.scene;
        engine.startRenderView(this.scene.view);

        const info: { [name: string]: string } = { device: JSON.stringify(engine.context3D.textureCompression) };

        // stand-alone .ktx2 files
        // (a cube map or array .ktx2 loads the same way and comes back as a
        // CompressedTextureCube / CompressedTexture2DArray)
        const etc1s = await engine.res.loadKTX2Texture(etc1sUrl, undefined, 'srgb') as CompressedTexture2D;
        const uastc = await engine.res.loadKTX2Texture(uastcUrl, undefined, 'srgb') as CompressedTexture2D;
        this.addQuad(etc1s, -4.5);
        this.addQuad(uastc, 0);
        info['ETC1S'] = this.describe(etc1s);
        info['UASTC'] = this.describe(uastc);

        // glTF with KHR_texture_basisu (built in memory around the same ETC1S file)
        const ktx2 = await (await fetch(etc1sUrl)).arrayBuffer();
        const model = await engine.res.loadGltf(URL.createObjectURL(buildKTX2QuadGLB(ktx2, 4)));
        model.x = 4.5; model.y = 2.5;
        this.scene.addChild(model);
        info['glTF'] = 'KHR_texture_basisu';

        GUIHelp.addFolder('KTX2');
        for (const key in info) GUIHelp.add(info, key);
        GUIHelp.open();
        GUIHelp.endFolder();
    }

    private describe(texture: CompressedTexture2D): string {
        const rgba = texture.width * texture.height * 4 * (texture.mipmapCount > 1 ? 4 / 3 : 1);
        return `${texture.format} ${texture.width}x${texture.height}, ${(texture.gpuByteLength / 1024).toFixed(0)} KB (RGBA8: ${(rgba / 1024).toFixed(0)} KB)`;
    }

    private addQuad(texture: CompressedTexture2D, x: number) {
        const obj = new Object3D();
        const mr = obj.addComponent(MeshRenderer);
        const h = 4, w = h * texture.width / texture.height;
        mr.geometry = new PlaneGeometry(w, h, 1, 1, Vector3.Z_AXIS);
        const mat = new UnLitMaterial(this.engine.context3D);
        mat.baseMap = texture;
        mr.material = mat;
        obj.x = x; obj.y = 2.5;
        this.scene.addChild(obj);
    }
}
