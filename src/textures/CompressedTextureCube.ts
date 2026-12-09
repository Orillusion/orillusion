import { Context3D } from '../gfx/graphics/webGpu/Context3D';
import { TextureCube } from '../gfx/graphics/webGpu/core/texture/TextureCube';
import { GPUTextureFormat } from '../gfx/graphics/webGpu/WebGPUConst';
import { CompressedTexture2D, CompressedTextureLevel } from './CompressedTexture2D';

/**
 * Cube texture whose faces and mip chain are supplied already encoded in the
 * GPU format — block-compressed (BC7, ETC2, ASTC 4x4) or plain `rgba8unorm`.
 * {@link KTX2Loader} produces it for a KTX2 cube map; use it wherever a cube
 * texture goes, e.g. `scene.envMap` or `SkyRenderer.map`.
 *
 * No mip levels are generated: the file has to carry the mip chain. An
 * environment map sampled by roughness needs one.
 * @group Texture
 */
export class CompressedTextureCube extends TextureCube {

    /** True when `format` is a block-compressed GPU format. */
    public get isCompressed(): boolean {
        return CompressedTexture2D.blockSize(this.format) > 1;
    }

    /** Bytes this texture occupies in GPU memory, all faces and mip levels included. */
    public gpuByteLength: number = 0;

    /**
     * Create the GPU texture and upload every face of every mip level.
     * @param format GPU format of the payloads
     * @param levels mip chain, largest level first; `images` of each level holds
     *        the 6 faces in the order +X, -X, +Y, -Y, +Z, -Z
     * @param ctx engine context that owns the texture
     */
    public create(format: GPUTextureFormat, levels: CompressedTextureLevel[], ctx?: Context3D): this {
        this._ensureBound(ctx);
        const { width, height } = levels[0];
        if (width !== height) throw new Error(`CompressedTextureCube: faces must be square, got ${width}x${height}`);
        CompressedTexture2D.checkSize(format, width, height);

        this.mipmapCount = levels.length;
        this.createTextureDescriptor(width, height, levels.length, format, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC);
        this.gpuByteLength = CompressedTexture2D.upload(this._boundCtx!.device, this.getGPUTexture(), format, levels, 6);
        this.noticeChange();
        return this;
    }
}
