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
    /** Encoded payload of this level (of its first image, when there are several). */
    data: Uint8Array;
    /**
     * Encoded payloads of every image of this level, for cube maps (6 faces
     * in the order +X, -X, +Y, -Y, +Z, -Z) and array textures (one per
     * layer). A 2D texture does not need it.
     */
    images?: Uint8Array[];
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
     * Check a mip chain against a format and upload it to `texture`.
     * Shared by the 2D, cube and array compressed texture classes.
     * @param images number of faces / layers every level must supply
     * @returns bytes the texture occupies in GPU memory
     */
    public static upload(device: GPUDevice, texture: GPUTexture, format: GPUTextureFormat, levels: CompressedTextureLevel[], images: number = 1): number {
        const block = CompressedTexture2D.blockSize(format);
        const bytes = CompressedTexture2D.bytesPerBlock(format);
        let total = 0;
        for (let i = 0; i < levels.length; i++) {
            const level = levels[i];
            const payloads = level.images ?? [level.data];
            if (payloads.length < images) throw new Error(`CompressedTexture: level ${i} has ${payloads.length} image(s), ${images} needed`);
            // A level smaller than one block still occupies a whole block.
            const blocksX = Math.ceil(level.width / block), blocksY = Math.ceil(level.height / block);
            const bytesPerRow = blocksX * bytes;
            for (let layer = 0; layer < images; layer++) {
                const data = payloads[layer];
                if (data.byteLength < bytesPerRow * blocksY) {
                    throw new Error(`CompressedTexture: level ${i} image ${layer} has ${data.byteLength} bytes, ${format} ${level.width}x${level.height} needs ${bytesPerRow * blocksY}`);
                }
                device.queue.writeTexture(
                    { texture, mipLevel: i, origin: { x: 0, y: 0, z: layer } },
                    data as BufferSource,
                    { bytesPerRow, rowsPerImage: blocksY },
                    { width: blocksX * block, height: blocksY * block, depthOrArrayLayers: 1 },
                );
                total += bytesPerRow * blocksY;
            }
        }
        return total;
    }

    /** Throw unless `width` x `height` fits the block size of `format`. */
    public static checkSize(format: GPUTextureFormat, width: number, height: number): void {
        const block = CompressedTexture2D.blockSize(format);
        if (block > 1 && (width % block !== 0 || height % block !== 0)) {
            throw new Error(`CompressedTexture: ${format} needs a size that is a multiple of ${block}, got ${width}x${height}`);
        }
    }

    /**
     * Create the GPU texture and upload every mip level.
     * @param format GPU format of the payloads
     * @param levels mip chain, largest level first; each level is half the previous one
     * @param ctx engine context that owns the texture
     */
    public create(format: GPUTextureFormat, levels: CompressedTextureLevel[], ctx?: Context3D): this {
        this._ensureBound(ctx);
        const { width, height } = levels[0];
        CompressedTexture2D.checkSize(format, width, height);

        this.mipmapCount = levels.length;
        this.createTextureDescriptor(width, height, levels.length, format, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC);
        this.gpuByteLength = CompressedTexture2D.upload(this._boundCtx!.device, this.getGPUTexture(), format, levels);
        this.noticeChange();
        return this;
    }
}
