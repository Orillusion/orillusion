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
 * GPU format — block-compressed (BC, ETC2 / EAC, ASTC) or uncompressed
 * (`rgba8unorm`, `rgba16float`, ...).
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
     * Block width in texels of a GPU texture format: 4 for the BC and ETC2
     * formats, 4 to 12 for ASTC, 1 for uncompressed formats.
     */
    public static blockSize(format: GPUTextureFormat | string): number {
        return CompressedTexture2D.formatLayout(format)[0];
    }

    /**
     * How a GPU texture format stores its texels: block width and height in
     * texels, and bytes per block. Uncompressed formats are 1 x 1 blocks.
     */
    public static formatLayout(format: GPUTextureFormat | string): [number, number, number] {
        const f = format as string;
        const astc = /^astc-(\d+)x(\d+)-/.exec(f);
        if (astc) return [+astc[1], +astc[2], 16];
        if (/^(bc1|bc4|etc2-rgb8unorm|etc2-rgb8a1unorm|eac-r11)/.test(f)) return [4, 4, 8];
        if (/^(bc\d|etc2|eac)/.test(f)) return [4, 4, 16];
        if (/^(rgb10a2|rg11b10|rgb9e5)/.test(f)) return [1, 1, 4];
        const plain = /^(rgba|bgra|rg|r)(8|16|32)/.exec(f);
        if (plain) return [1, 1, (plain[1].length > 2 ? 4 : plain[1].length) * +plain[2] / 8];
        throw new Error(`CompressedTexture: unknown texture format ${f}`);
    }

    /**
     * Check a mip chain against a format and upload it to `texture`.
     * Shared by the 2D, cube and array compressed texture classes.
     * @param images number of faces / layers every level must supply
     * @returns bytes the texture occupies in GPU memory
     */
    public static upload(device: GPUDevice, texture: GPUTexture, format: GPUTextureFormat, levels: CompressedTextureLevel[], images: number = 1): number {
        const [blockW, blockH, bytes] = CompressedTexture2D.formatLayout(format);
        let total = 0;
        for (let i = 0; i < levels.length; i++) {
            const level = levels[i];
            const payloads = level.images ?? [level.data];
            if (payloads.length < images) throw new Error(`CompressedTexture: level ${i} has ${payloads.length} image(s), ${images} needed`);
            // A level smaller than one block still occupies a whole block.
            const blocksX = Math.ceil(level.width / blockW), blocksY = Math.ceil(level.height / blockH);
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
                    { width: blocksX * blockW, height: blocksY * blockH, depthOrArrayLayers: 1 },
                );
                total += bytesPerRow * blocksY;
            }
        }
        return total;
    }

    /** Throw unless `width` x `height` fits the block size of `format`. */
    public static checkSize(format: GPUTextureFormat, width: number, height: number): void {
        const [blockW, blockH] = CompressedTexture2D.formatLayout(format);
        if (width % blockW !== 0 || height % blockH !== 0) {
            throw new Error(`CompressedTexture: ${format} needs a size that is a multiple of ${blockW}x${blockH}, got ${width}x${height}`);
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
