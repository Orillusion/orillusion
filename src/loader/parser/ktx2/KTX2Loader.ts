import { Context3D, resolveDefaultCtx } from '../../../gfx/graphics/webGpu/Context3D';
import { GPUTextureFormat } from '../../../gfx/graphics/webGpu/WebGPUConst';
import { CompressedTexture2D } from '../../../textures/CompressedTexture2D';
import { CompressedTexture2DArray } from '../../../textures/CompressedTexture2DArray';
import { CompressedTextureCube } from '../../../textures/CompressedTextureCube';
import { TextureColorSpace } from '../../../textures/BitmapTexture2D';
import { CompressedTextureCubeArray } from '../../../textures/CompressedTextureCubeArray';
import { CompressedTextureLevel } from '../../../textures/CompressedTexture2D';
import { StringUtil } from '../../../util/StringUtil';
import { BasisTargetFormat, BasisTranscoder } from './BasisTranscoder';
import { KTX2Container, KTX2Header } from './KTX2Container';

/**
 * Texture a KTX2 file loads as: 2D, cube map, 2D array or cube map array, by what the file holds.
 * @group Loader
 */
export type KTX2Texture = CompressedTexture2D | CompressedTextureCube | CompressedTexture2DArray | CompressedTextureCubeArray;

/** A Vulkan format the loader uploads as it is. */
interface RawFormat {
    /** WebGPU format with the same memory layout. */
    format: string;
    /** The same data read with / without the sRGB transfer function, when both exist. */
    srgb?: string;
    linear?: string;
    /** Device feature family the format needs. */
    needs?: 'bc' | 'etc2' | 'astc';
    /** Three-channel source: bytes per channel. WebGPU has no RGB formats, so alpha = 1 is added. */
    rgb?: 1 | 2 | 4;
}

/** VkFormat value -> how to upload it. */
const RAW_FORMATS: Record<number, RawFormat> = {};
{
    const plain = (vk: number, format: string, rgb?: 1 | 2 | 4) => { RAW_FORMATS[vk] = { format, rgb }; };
    /** Two VkFormat values that differ only in the transfer function. */
    const pair = (linearVk: number, srgbVk: number, format: string, needs?: RawFormat['needs'], rgb?: 1) => {
        RAW_FORMATS[linearVk] = { format, srgb: format + '-srgb', linear: format, needs, rgb };
        RAW_FORMATS[srgbVk] = { format: format + '-srgb', srgb: format + '-srgb', linear: format, needs, rgb };
    };
    const block = (vk: number, format: string, needs: RawFormat['needs']) => { RAW_FORMATS[vk] = { format, needs }; };
    plain(9, 'r8unorm'); plain(10, 'r8snorm');
    plain(16, 'rg8unorm'); plain(17, 'rg8snorm');
    pair(23, 29, 'rgba8unorm', undefined, 1);               // R8G8B8, widened
    pair(37, 43, 'rgba8unorm'); plain(38, 'rgba8snorm');
    pair(44, 50, 'bgra8unorm');
    plain(64, 'rgb10a2unorm');
    plain(76, 'r16float'); plain(83, 'rg16float');
    plain(90, 'rgba16float', 2);                            // R16G16B16_SFLOAT, widened
    plain(97, 'rgba16float');
    plain(100, 'r32float'); plain(103, 'rg32float');
    plain(106, 'rgba32float', 4);                           // R32G32B32_SFLOAT, widened
    plain(109, 'rgba32float');
    plain(122, 'rg11b10ufloat'); plain(123, 'rgb9e5ufloat');
    // BC1 RGB and RGBA share the encoding; as RGBA, punch-through texels of an RGB file come out transparent.
    pair(131, 132, 'bc1-rgba-unorm', 'bc'); pair(133, 134, 'bc1-rgba-unorm', 'bc');
    pair(135, 136, 'bc2-rgba-unorm', 'bc'); pair(137, 138, 'bc3-rgba-unorm', 'bc');
    block(139, 'bc4-r-unorm', 'bc'); block(140, 'bc4-r-snorm', 'bc');
    block(141, 'bc5-rg-unorm', 'bc'); block(142, 'bc5-rg-snorm', 'bc');
    block(143, 'bc6h-rgb-ufloat', 'bc'); block(144, 'bc6h-rgb-float', 'bc');
    pair(145, 146, 'bc7-rgba-unorm', 'bc');
    pair(147, 148, 'etc2-rgb8unorm', 'etc2'); pair(149, 150, 'etc2-rgb8a1unorm', 'etc2'); pair(151, 152, 'etc2-rgba8unorm', 'etc2');
    block(153, 'eac-r11unorm', 'etc2'); block(154, 'eac-r11snorm', 'etc2');
    block(155, 'eac-rg11unorm', 'etc2'); block(156, 'eac-rg11snorm', 'etc2');
    // VK_FORMAT_ASTC_4x4_UNORM_BLOCK = 157, then UNORM / SRGB pairs in this order
    ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12']
        .forEach((size, i) => pair(157 + i * 2, 158 + i * 2, `astc-${size}-unorm`, 'astc'));
}

/**
 * Loads KTX2 textures.
 *
 * A Basis Universal payload (ETC1S or UASTC, the two encodings
 * `KHR_texture_basisu` allows) is transcoded in a Web Worker to the best
 * block-compressed format the device has — ASTC 4x4, BC7 or ETC2 — and to
 * RGBA8 when it has none.
 *
 * Any other payload is uploaded as it is: the 8-bit, half and 32-bit float
 * formats (three-channel ones get an alpha channel), the packed float formats
 * and the BC, ETC2 / EAC and ASTC block formats, when the device has them. It
 * may be supercompressed with zlib; Zstandard needs a browser that
 * decompresses it or a decoder in {@link zstdDecoder}. Integer formats and
 * 3D textures are not supported, and no mip levels are generated: a file
 * loads with the levels it stores.
 *
 * 2D textures, cube maps, 2D array textures and cube map arrays are supported.
 * @group Loader
 */
export class KTX2Loader {
    /**
     * Decoder for Zstandard-supercompressed raw payloads, used when set:
     * it gets one level's stored bytes and the size they inflate to. Without
     * it the loader asks the browser (`DecompressionStream('zstd')`), which
     * not every browser has. Basis Universal payloads do not need it; their
     * transcoder brings its own.
     */
    public static zstdDecoder: ((data: Uint8Array, uncompressedByteLength: number) => Uint8Array | Promise<Uint8Array>) | null = null;

    private static readonly GPU_FORMAT: Record<BasisTargetFormat, [string, string]> = {
        'astc-4x4': ['astc-4x4-unorm', 'astc-4x4-unorm-srgb'],
        'bc7': ['bc7-rgba-unorm', 'bc7-rgba-unorm-srgb'],
        'etc2-rgba8': ['etc2-rgba8unorm', 'etc2-rgba8unorm-srgb'],
        'etc2-rgb8': ['etc2-rgb8unorm', 'etc2-rgb8unorm-srgb'],
        'rgba8': ['rgba8unorm', 'rgba8unorm-srgb'],
    };

    /** GPU texture format for a transcode target, in its sRGB or linear variant. */
    public static gpuFormat(target: BasisTargetFormat, srgb: boolean): GPUTextureFormat {
        return this.GPU_FORMAT[target][srgb ? 1 : 0] as GPUTextureFormat;
    }

    /** True when the buffer starts with the KTX2 file identifier. */
    public static isKTX2(buffer: ArrayBuffer | Uint8Array): boolean {
        return KTX2Container.isKTX2(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength)));
    }

    /**
     * Create the texture of a KTX2 file, transcoding its payload when it is Basis Universal.
     * @param buffer contents of the .ktx2 file
     * @param ctx engine context that owns the texture; may be omitted while a single engine exists
     * @param colorSpace `'srgb'` for color data (base color, emissive), `'linear'` for
     *        data maps (normal, roughness...). When omitted, the transfer function
     *        stored in the file decides.
     * @returns a {@link CompressedTextureCube} for a cube map, a
     *        {@link CompressedTexture2DArray} for an array texture, a
     *        {@link CompressedTextureCubeArray} for a cube map array, else a
     *        {@link CompressedTexture2D}
     */
    public static async parse(buffer: ArrayBuffer | Uint8Array, ctx?: Context3D, colorSpace?: TextureColorSpace): Promise<KTX2Texture> {
        if (!this.isKTX2(buffer)) throw new Error('KTX2Loader: not a KTX2 file');
        ctx ??= resolveDefaultCtx();
        if (!ctx) throw new Error('KTX2Loader: no Context3D — with zero or several engines alive, pass the owning engine\'s context3D');
        const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        const header = KTX2Container.readHeader(bytes);
        if (!KTX2Container.isBasis(header)) return this.parseRaw(bytes, header, ctx, colorSpace);
        const result = await BasisTranscoder.transcode(buffer, ctx.textureCompression);
        const srgb = colorSpace ? colorSpace === 'srgb' : result.isSRGB;
        return this.createTexture(this.gpuFormat(result.target, srgb), result.levels, result.faces, result.layers, ctx);
    }

    private static createTexture(format: GPUTextureFormat, levels: CompressedTextureLevel[], faces: number, layers: number, ctx: Context3D): KTX2Texture {
        if (faces === 6 && layers > 0) return new CompressedTextureCubeArray().create(format, levels, ctx);
        if (faces === 6) return new CompressedTextureCube().create(format, levels, ctx);
        if (layers > 0) return new CompressedTexture2DArray().create(format, levels, ctx);
        return new CompressedTexture2D().create(format, levels, ctx);
    }

    /** A payload in a Vulkan format: inflate each level, split it into its images and upload them. */
    private static async parseRaw(bytes: Uint8Array, header: KTX2Header, ctx: Context3D, colorSpace?: TextureColorSpace): Promise<KTX2Texture> {
        const raw = RAW_FORMATS[header.vkFormat];
        if (!raw) throw new Error(`KTX2Loader: Vulkan format ${header.vkFormat} is not supported`);
        if (header.depth > 0) throw new Error('KTX2Loader: 3D KTX2 textures are not supported');
        if (header.faces !== 1 && header.faces !== 6) throw new Error(`KTX2Loader: KTX2 file with ${header.faces} faces`);
        if (raw.needs && !ctx.textureCompression[raw.needs]) {
            throw new Error(`KTX2Loader: this device can not sample ${raw.format} (no texture-compression-${raw.needs})`);
        }
        const format = ((colorSpace === 'srgb' ? raw.srgb : colorSpace === 'linear' ? raw.linear : null) ?? raw.format) as GPUTextureFormat;
        const [blockW, blockH, blockBytes] = CompressedTexture2D.formatLayout(format);
        const images = header.faces * Math.max(header.layers, 1);

        const levels: CompressedTextureLevel[] = [];
        const stored = KTX2Container.levels(bytes, header);
        for (let i = 0; i < stored.length; i++) {
            const width = Math.max(1, header.width >> i), height = Math.max(1, header.height >> i);
            const data = await this.inflate(stored[i].data, header.scheme, stored[i].uncompressedByteLength);
            const texels = width * height;
            const imageBytes = raw.rgb ? texels * 3 * raw.rgb : Math.ceil(width / blockW) * Math.ceil(height / blockH) * blockBytes;
            if (data.byteLength < imageBytes * images) {
                throw new Error(`KTX2Loader: level ${i} holds ${data.byteLength} bytes, ${images} image(s) of ${raw.format} ${width}x${height} need ${imageBytes * images}`);
            }
            const payloads: Uint8Array[] = [];
            for (let image = 0; image < images; image++) {
                const payload = data.subarray(image * imageBytes, (image + 1) * imageBytes);
                payloads.push(raw.rgb ? this.addAlpha(payload, texels, raw.rgb) : payload);
            }
            levels.push({ width, height, data: payloads[0], images: payloads });
        }
        const texture = this.createTexture(format, levels, header.faces, header.layers, ctx);
        // 32-bit float textures can only be filtered on devices that say so.
        if (/32float$/.test(format) && !ctx.device.features.has('float32-filterable')) {
            texture.textureBindingLayout.sampleType = 'unfilterable-float';
        }
        return texture;
    }

    /** RGB texels -> RGBA with alpha 1, for channels of 1, 2 (half float) or 4 (float) bytes. */
    private static addAlpha(rgb: Uint8Array, texels: number, channelBytes: 1 | 2 | 4): Uint8Array {
        const out = new Uint8Array(texels * 4 * channelBytes);
        // 1.0 as unorm8, IEEE half and IEEE float, little endian
        const one = channelBytes === 1 ? [0xFF] : channelBytes === 2 ? [0x00, 0x3C] : [0x00, 0x00, 0x80, 0x3F];
        const pixel = 3 * channelBytes;
        for (let t = 0; t < texels; t++) {
            out.set(rgb.subarray(t * pixel, (t + 1) * pixel), t * 4 * channelBytes);
            out.set(one, t * 4 * channelBytes + pixel);
        }
        return out;
    }

    /** Undo the supercompression of one level. */
    private static async inflate(data: Uint8Array, scheme: number, uncompressedByteLength: number): Promise<Uint8Array> {
        if (scheme === 0) return data;
        const stream = async (format: string) => new Uint8Array(await new Response(
            new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream(format as CompressionFormat))).arrayBuffer());
        if (scheme === 3) return stream('deflate');
        if (scheme === 2) {
            if (this.zstdDecoder) return this.zstdDecoder(data, uncompressedByteLength);
            let native: DecompressionStream | null = null;
            try { native = new DecompressionStream('zstd' as CompressionFormat); } catch { /* not in this browser */ }
            if (!native) throw new Error('KTX2Loader: this file is Zstandard-compressed and the browser has no decoder for it; set KTX2Loader.zstdDecoder');
            return stream('zstd');
        }
        throw new Error(`KTX2Loader: supercompression scheme ${scheme} is not supported`);
    }

    /**
     * Fetch a .ktx2 file and create its texture.
     * @param url file url
     * @param ctx engine context that owns the texture
     * @param colorSpace see {@link KTX2Loader.parse}
     * @param headers optional request headers
     */
    public static async load(url: string, ctx?: Context3D, colorSpace?: TextureColorSpace, headers?: HeadersInit): Promise<KTX2Texture> {
        const response = await fetch(url, { headers });
        if (!response.ok) throw new Error(`KTX2Loader: ${response.status} loading ${url}`);
        const texture = await this.parse(await response.arrayBuffer(), ctx, colorSpace);
        texture.name = StringUtil.getURLName(url);
        texture.url = url;
        return texture;
    }
}
