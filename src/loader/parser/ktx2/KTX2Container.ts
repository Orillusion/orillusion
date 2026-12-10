/**
 * Header of a KTX2 file.
 * @group Loader
 */
export interface KTX2Header {
    /** Vulkan format of the payload; 0 when the payload has none (Basis Universal). */
    vkFormat: number;
    typeSize: number;
    width: number;
    height: number;
    /** 0 unless the texture is 3D. */
    depth: number;
    /** Number of array layers; 0 when the file is not an array texture. */
    layers: number;
    /** 6 for a cube map, else 1. */
    faces: number;
    /** Number of mip levels stored; 0 asks the reader to generate the chain from the one level stored. */
    levelCount: number;
    /** Supercompression scheme: 0 none, 1 BasisLZ (ETC1S), 2 Zstandard, 3 zlib. */
    scheme: number;
}

/**
 * Reads the KTX2 container: the header and where each mip level's bytes lie.
 * https://registry.khronos.org/KTX/specs/2.0/ktxspec.v2.html
 * @group Loader
 */
export class KTX2Container {
    private static readonly IDENTIFIER = [0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A];

    /** True when the bytes start with the KTX2 file identifier. */
    public static isKTX2(bytes: Uint8Array): boolean {
        return bytes.byteLength >= 12 && KTX2Container.IDENTIFIER.every((v, i) => bytes[i] === v);
    }

    public static readHeader(bytes: Uint8Array): KTX2Header {
        if (!KTX2Container.isKTX2(bytes) || bytes.byteLength < 80) throw new Error('KTX2Container: not a KTX2 file');
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const u32 = (offset: number) => view.getUint32(offset, true);
        return {
            vkFormat: u32(12), typeSize: u32(16), width: u32(20), height: u32(24), depth: u32(28),
            layers: u32(32), faces: u32(36), levelCount: u32(40), scheme: u32(44),
        };
    }

    /**
     * True for a Basis Universal payload — ETC1S (BasisLZ supercompression)
     * or UASTC (no Vulkan format) — which has to be transcoded.
     */
    public static isBasis(header: KTX2Header): boolean {
        return header.scheme === 1 || header.vkFormat === 0;
    }

    /**
     * The stored bytes of every mip level, largest level first, as views into
     * `bytes`. A level holds its images layer after layer, face after face,
     * supercompressed as a whole when the file uses a scheme.
     */
    public static levels(bytes: Uint8Array, header: KTX2Header): { data: Uint8Array, uncompressedByteLength: number }[] {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const u64 = (offset: number) => Number(view.getBigUint64(offset, true));
        const count = Math.max(1, header.levelCount);
        if (bytes.byteLength < 80 + count * 24) throw new Error('KTX2Container: truncated level index');
        const out: { data: Uint8Array, uncompressedByteLength: number }[] = [];
        for (let i = 0; i < count; i++) {
            const at = 80 + i * 24, offset = u64(at), length = u64(at + 8);
            if (offset + length > bytes.byteLength) throw new Error(`KTX2Container: level ${i} lies outside the file`);
            out.push({ data: bytes.subarray(offset, offset + length), uncompressedByteLength: u64(at + 16) });
        }
        return out;
    }
}
