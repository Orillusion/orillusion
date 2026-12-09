import { Context3D, resolveDefaultCtx } from '../../../gfx/graphics/webGpu/Context3D';
import { GPUTextureFormat } from '../../../gfx/graphics/webGpu/WebGPUConst';
import { CompressedTexture2D } from '../../../textures/CompressedTexture2D';
import { TextureColorSpace } from '../../../textures/BitmapTexture2D';
import { StringUtil } from '../../../util/StringUtil';
import { BasisTargetFormat, BasisTranscoder } from './BasisTranscoder';

/**
 * Loads KTX2 textures with a Basis Universal payload (ETC1S or UASTC, the two
 * encodings `KHR_texture_basisu` allows). The payload is transcoded in a Web
 * Worker to the best block-compressed format the device has — ASTC 4x4, BC7
 * or ETC2 — and to RGBA8 when it has none.
 * @group Loader
 */
export class KTX2Loader {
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
        const b = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength));
        const id = [0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A];
        return b.byteLength >= 12 && id.every((v, i) => b[i] === v);
    }

    /**
     * Transcode a KTX2 file and create its texture.
     * @param buffer contents of the .ktx2 file
     * @param ctx engine context that owns the texture; may be omitted while a single engine exists
     * @param colorSpace `'srgb'` for color data (base color, emissive), `'linear'` for
     *        data maps (normal, roughness...). When omitted, the transfer function
     *        stored in the file decides.
     */
    public static async parse(buffer: ArrayBuffer | Uint8Array, ctx?: Context3D, colorSpace?: TextureColorSpace): Promise<CompressedTexture2D> {
        if (!this.isKTX2(buffer)) throw new Error('KTX2Loader: not a KTX2 file');
        ctx ??= resolveDefaultCtx();
        if (!ctx) throw new Error('KTX2Loader: no Context3D — with zero or several engines alive, pass the owning engine\'s context3D');
        const result = await BasisTranscoder.transcode(buffer, ctx.textureCompression);
        const srgb = colorSpace ? colorSpace === 'srgb' : result.isSRGB;
        return new CompressedTexture2D().create(this.gpuFormat(result.target, srgb), result.levels, ctx);
    }

    /**
     * Fetch a .ktx2 file and create its texture.
     * @param url file url
     * @param ctx engine context that owns the texture
     * @param colorSpace see {@link KTX2Loader.parse}
     * @param headers optional request headers
     */
    public static async load(url: string, ctx?: Context3D, colorSpace?: TextureColorSpace, headers?: HeadersInit): Promise<CompressedTexture2D> {
        const response = await fetch(url, { headers });
        if (!response.ok) throw new Error(`KTX2Loader: ${response.status} loading ${url}`);
        const texture = await this.parse(await response.arrayBuffer(), ctx, colorSpace);
        texture.name = StringUtil.getURLName(url);
        texture.url = url;
        return texture;
    }
}
