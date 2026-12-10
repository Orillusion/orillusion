import { Context3D } from '../gfx/graphics/webGpu/Context3D';
import { Texture } from '../gfx/graphics/webGpu/core/texture/Texture';
import { GPUAddressMode, GPUTextureFormat } from '../gfx/graphics/webGpu/WebGPUConst';
import { CompressedTexture2D, CompressedTextureLevel } from './CompressedTexture2D';

/**
 * Cube map array whose faces and mip chain are supplied already encoded in
 * the GPU format. {@link KTX2Loader} produces it for a KTX2 cube map array;
 * it binds as `texture_cube_array`.
 *
 * No mip levels are generated: the file has to carry the mip chain.
 * @group Texture
 */
export class CompressedTextureCubeArray extends Texture {

    /** True when `format` is a block-compressed GPU format. */
    public get isCompressed(): boolean {
        return CompressedTexture2D.blockSize(this.format) > 1;
    }

    /** Bytes this texture occupies in GPU memory, all cubes, faces and mip levels included. */
    public gpuByteLength: number = 0;

    /** Number of cube maps in the array. */
    public cubeCount: number = 0;

    constructor() {
        super();
        this.textureBindingLayout.viewDimension = 'cube-array';
        this.addressModeU = this.addressModeV = this.addressModeW = GPUAddressMode.clamp_to_edge;
    }

    /**
     * Create the GPU texture and upload every face of every cube of every mip level.
     * @param format GPU format of the payloads
     * @param levels mip chain, largest level first; `images` of each level holds
     *        6 faces per cube (+X, -X, +Y, -Y, +Z, -Z), cube after cube
     * @param ctx engine context that owns the texture
     */
    public create(format: GPUTextureFormat, levels: CompressedTextureLevel[], ctx?: Context3D): this {
        this._ensureBound(ctx);
        const { width, height } = levels[0];
        if (width !== height) throw new Error(`CompressedTextureCubeArray: faces must be square, got ${width}x${height}`);
        CompressedTexture2D.checkSize(format, width, height);
        const images = (levels[0].images ?? [levels[0].data]).length;
        if (images === 0 || images % 6 !== 0) throw new Error(`CompressedTextureCubeArray: ${images} image(s) per level, a multiple of 6 needed`);

        this.cubeCount = images / 6;
        this.numberLayer = images;
        this.mipmapCount = levels.length;
        this.createTextureDescriptor(width, height, levels.length, format, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC, images);
        this.viewDescriptor = { format, dimension: 'cube-array' };
        this.gpuByteLength = CompressedTexture2D.upload(this._boundCtx!.device, this.getGPUTexture(), format, levels, images);
        this.noticeChange();
        return this;
    }
}
