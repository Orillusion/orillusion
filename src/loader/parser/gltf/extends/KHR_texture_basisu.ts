//https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_texture_basisu

import { CompressedTexture2D } from "../../../../textures/CompressedTexture2D";
import { TextureColorSpace } from "../../../../textures/BitmapTexture2D";
import { StringUtil } from "../../../../util/StringUtil";
import { KTX2Loader } from "../../ktx2/KTX2Loader";
import { GLTFSubParser } from "../GLTFSubParser";

/**
 * @internal
 * @group Loader
 */
export class KHR_texture_basisu {
    public static readonly MIME_TYPE = 'image/ktx2';

    /** True for an image that holds a KTX2 file and so can not go through the bitmap decoder. */
    public static isKTX2Image(image: { uri?: string, mimeType?: string }): boolean {
        return image?.mimeType === this.MIME_TYPE || (!!image?.uri && /\.ktx2($|\?)/i.test(image.uri));
    }

    /**
     * Resolve the texture's KTX2 image and transcode it. Returns null when the
     * texture does not use the extension.
     */
    public static async apply(parser: GLTFSubParser, textureInfo: any, colorSpace: TextureColorSpace): Promise<CompressedTexture2D | null> {
        const ext = textureInfo?.extensions?.['KHR_texture_basisu'];
        if (!ext || ext.source == null) return null;
        const image: any = parser.gltf.images?.[ext.source];
        if (!image) throw new Error(`KHR_texture_basisu: images[${ext.source}] is missing`);

        // One transcode per (image, color space): the same image may back several textures.
        const cache = (image.dktx2 ??= {});
        cache[colorSpace] ??= this.loadImage(parser, image, colorSpace);
        return cache[colorSpace];
    }

    private static async loadImage(parser: GLTFSubParser, image: any, colorSpace: TextureColorSpace): Promise<CompressedTexture2D> {
        let data: ArrayBuffer;
        if (image.bufferView != null) {
            data = parser.parseBufferView(image.bufferView);
            if (!data) throw new Error(`KHR_texture_basisu: bufferView ${image.bufferView} is missing`);
        } else if (image.uri) {
            let url = image.uri.startsWith('data:') ? image.uri : StringUtil.parseUrl(StringUtil.getPath(parser.initUrl ?? ''), image.uri);
            // The same hooks the other images of the file go through.
            const functions = parser.loaderFunctions;
            if (functions?.onUrl && !image.uri.startsWith('data:')) url = await functions.onUrl(url);
            const response = await fetch(url, functions?.headers ? { headers: functions.headers } : undefined);
            if (!response.ok) throw new Error(`KHR_texture_basisu: ${response.status} loading ${url}`);
            data = await response.arrayBuffer();
        } else {
            throw new Error('KHR_texture_basisu: image has neither bufferView nor uri');
        }
        const texture = await KTX2Loader.parse(data, parser.ctx, colorSpace);
        texture.name = image.name ?? (image.uri ? StringUtil.getURLName(image.uri) : `ktx2_${image.bufferView}`);
        return texture;
    }
}
