import { Context3D } from '../gfx/graphics/webGpu/Context3D';
import { Texture } from '../gfx/graphics/webGpu/core/texture/Texture';
import { GPUTextureFormat } from '../gfx/graphics/webGpu/WebGPUConst';

/**
 * One mip level of a {@link CompressedTexture2D}.
 * @group Texture
 */
export interface CompressedTextureLevel {
    /** Width of this level in texels (not rounded up to the block size). */
    width: number;
    /** Height of this level in texels (not rounded up to the block size). */
    height: number;
    /** Encoded payload of this level. */
    data: Uint8Array;
}

/**
 * 2D texture whose mip chain is supplied by the caller, already encoded in the
 * GPU format — block-compressed (BC7, ETC2, ASTC 4x4) or plain `rgba8unorm`.
 * This is what {@link KTX2Loader} produces; the texture stays compressed in
 * GPU memory, so it takes 1/4 to 1/8 of the memory of the same image loaded
 * through {@link BitmapTexture2D}.
 *
 * No mip levels are generated: a block-compressed texture can not be rendered
 * to, so the file has to carry the mip chain it should be sampled with.
 * @group Texture
 */
export class CompressedTexture2D extends Texture {

    /** True when `format` is a block-compressed GPU format. */
    public get isCompressed(): boolean {
        return CompressedTexture2D.blockSize(this.format) > 1;
    }

    /** Bytes this texture occupies in GPU memory, all mip levels included. */
    public gpuByteLength: number = 0;

    /**
     * Block edge length in texels of a GPU texture format: 4 for the BC, ETC2
     * and ASTC 4x4 formats this class accepts, 1 for uncompressed formats.
     */
    public static blockSize(format: GPUTextureFormat | string): number {
        return /^(bc\d|etc2|eac|astc-4x4)/.test(format as string) ? 4 : 1;
    }

    /** Bytes per block of a 4x4 block format, or bytes per texel of `rgba8unorm`. */
    private static bytesPerBlock(format: GPUTextureFormat | string): number {
        const f = format as string;
        if (/^(bc1|bc4|etc2-rgb8unorm|etc2-rgb8a1unorm|eac-r11)/.test(f)) return 8;
        if (/^(bc|etc2|eac|astc-4x4)/.test(f)) return 16;
        return 4;
    }

    /**
     * Create the GPU texture and upload every mip level.
     * @param format GPU format of the payloads
     * @param levels mip chain, largest level first; each level is half the previous one
     * @param ctx engine context that owns the texture
     */
    public create(format: GPUTextureFormat, levels: CompressedTextureLevel[], ctx?: Context3D): this {
        this._ensureBound(ctx);
        const device = this._boundCtx!.device;
        const block = CompressedTexture2D.blockSize(format);
        const bytes = CompressedTexture2D.bytesPerBlock(format);
        const { width, height } = levels[0];
        if (block > 1 && (width % block !== 0 || height % block !== 0)) {
            throw new Error(`CompressedTexture2D: ${format} needs a size that is a multiple of ${block}, got ${width}x${height}`);
        }

        this.mipmapCount = levels.length;
        this.createTextureDescriptor(width, height, levels.length, format, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC);

        const texture = this.getGPUTexture();
        this.gpuByteLength = 0;
        for (let i = 0; i < levels.length; i++) {
            const level = levels[i];
            // A level smaller than one block still occupies a whole block.
            const blocksX = Math.ceil(level.width / block), blocksY = Math.ceil(level.height / block);
            const bytesPerRow = blocksX * bytes;
            if (level.data.byteLength < bytesPerRow * blocksY) {
                throw new Error(`CompressedTexture2D: level ${i} has ${level.data.byteLength} bytes, ${format} ${level.width}x${level.height} needs ${bytesPerRow * blocksY}`);
            }
            device.queue.writeTexture(
                { texture, mipLevel: i },
                level.data as BufferSource,
                { bytesPerRow, rowsPerImage: blocksY },
                { width: blocksX * block, height: blocksY * block, depthOrArrayLayers: 1 },
            );
            this.gpuByteLength += bytesPerRow * blocksY;
        }
        this.noticeChange();
        return this;
    }
}
