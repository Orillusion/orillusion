import { BlendMode, Color, Material, RenderShaderPass, Shader, ShaderLib, Texture, Vector4 } from '@orillusion/core';
import { FlameRenderShader } from './FlameRenderShader';

export class FlameSimulatorMaterial extends Material {
    doubleSided: any;
    constructor() {
        super();

        ShaderLib.register("FlameRenderShader", FlameRenderShader);
        let shader = new Shader();
        let pass = new RenderShaderPass('FlameRenderShader', 'FlameRenderShader');
        pass.setShaderEntry(`VertMain`, `FragMain`)

        shader.addRenderPass(pass);
        shader.setUniformVector4(`transformUV1`, new Vector4(0, 0, 1, 1));
        shader.setUniformVector4(`transformUV2`, new Vector4(0, 0, 1, 1));
        shader.setUniformColor(`baseColor`, new Color());
        shader.setUniformFloat(`alphaCutoff`, 0.5);
        shader.setUniformFloat(`shadowBias`, 0.00035);

        let shaderState = pass.shaderState;
        shaderState.acceptShadow = false;
        shaderState.receiveEnv = false;
        shaderState.acceptGI = false;
        shaderState.useLight = false;

        this.shader = shader;

        // Fire gives light: each particle adds to what is behind it, so the order they are
        // drawn in does not matter, and none of them hides another.
        this.blendMode = BlendMode.ADD;
        this.depthWriteEnabled = false;
        this.transparent = true;
    }

    public set baseMap(value: Texture) {
        // this.onChange = true;
    }

    public set envMap(texture: Texture) {
        //not need env texture
    }

    public set shadowMap(texture: Texture) {
        //not need shadowMap texture
    }

    debug() {}

}
