import { Context3D } from '../gfx/graphics/webGpu/Context3D';
import { Texture } from '../gfx/graphics/webGpu/core/texture/Texture';
import { GPUTextureFormat } from '../gfx/graphics/webGpu/WebGPUConst';
import { CompressedTexture2D, CompressedTextureLevel } from './CompressedTexture2D';

/**
 * 2D array texture whose layers and mip chain are supplied already encoded in
 * the GPU format — block-compressed (BC7, ETC2, ASTC 4x4) or plain
 * `rgba8unorm`. {@link KTX2Loader} produces it for a KTX2 array texture; it
 * binds as `texture_2d_array`, like {@link BitmapTexture2DArray}.
 *
 * No mip levels are generated: the file has to carry the mip chain.
 * @group Texture
 */
export class CompressedTexture2DArray extends Texture {

    /** True when `format` is a block-compressed GPU format. */
    public get isCompressed(): boolean {
        return CompressedTexture2D.blockSize(this.format) > 1;
    }

    /** Bytes this texture occupies in GPU memory, all layers and mip levels included. */
    public gpuByteLength: number = 0;

    constructor() {
        super();
        this.textureBindingLayout.viewDimension = '2d-array';
    }

    /**
     * Create the GPU texture and upload every layer of every mip level.
     * @param format GPU format of the payloads
     * @param levels mip chain, largest level first; `images` of each level holds one payload per layer
     * @param ctx engine context that owns the texture
     */
    public create(format: GPUTextureFormat, levels: CompressedTextureLevel[], ctx?: Context3D): this {
        this._ensureBound(ctx);
        const { width, height } = levels[0];
        CompressedTexture2D.checkSize(format, width, height);
        const layers = (levels[0].images ?? [levels[0].data]).length;

        this.numberLayer = layers;
        this.mipmapCount = levels.length;
        this.createTextureDescriptor(width, height, levels.length, format, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC, layers);
        // also for a single layer, where the base class would pick a plain 2D view
        this.viewDescriptor = { format, dimension: '2d-array' };
        this.gpuByteLength = CompressedTexture2D.upload(this._boundCtx!.device, this.getGPUTexture(), format, levels, layers);
        this.noticeChange();
        return this;
    }
}
