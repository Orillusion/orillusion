// Builds the KTX2 fixtures in this folder, without an encoder: a KTX2 file is
// a container, and the images of a Basis Universal payload can be regrouped
// into faces and layers.
//
//   node test/assets/ktx2/build-fixtures.mjs [--yokohama=<cubemap_yokohama_blze.ktx2>]
//
// UASTC (uastc_zstd_1000x1392.ktx2): level 0 is zstd-decompressed and cut into
// 64x64 pieces (UASTC blocks are independent 16-byte 4x4 blocks). Each face /
// layer is a different piece; lower mip levels are smaller pieces of the same
// image, not downsampled versions of the level above. PIECES lists where each
// piece comes from, so a test can cut the same pieces out of the 2D file.
//
// ETC1S: slices cannot be cut, but each slice is self-contained given the
// file's codebooks, so whole mip levels can be kept or dropped. The source is
// an ETC1S cube map with six different faces, cubemap_yokohama_blze.ktx2 from
// the KTX-Software test resources (2048x2048, too large to keep here; pass its
// path to rebuild the ETC1S fixtures). Its levels 5.. (64x64 and down) become
// the cube fixture; the array fixture holds the same six images as layers; the
// cube array fixture has them twice, the second layer with the faces reversed.
//
// Raw fixtures (raw_*.ktx2): plain vkFormat data holding the image of
// pattern.mjs, without supercompression, with zlib and with Zstandard.
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { PATTERN_LEVELS, PATTERN_SIZE, patternTexel } from './pattern.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Top-left corner, in texels of the 1000x1392 source, of the piece used for face / layer i at mip level l. */
export const PIECES = {
    size: 64,
    origin: (image, level) => [64 + Math.floor(image / 6) * 64 + (image % 6) * 144, 256 + (image % 6) * 160 + level * 64],
};

function parse(file) {
    const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const u32 = o => dv.getUint32(o, true), u64 = o => Number(dv.getBigUint64(o, true));
    const header = {
        vkFormat: u32(12), typeSize: u32(16), width: u32(20), height: u32(24), depth: u32(28),
        layers: u32(32), faces: u32(36), levelCount: u32(40), scheme: u32(44),
    };
    const dfd = file.subarray(u32(48), u32(48) + u32(52));
    const kvd = file.subarray(u32(56), u32(56) + u32(60));
    const sgd = file.subarray(u64(64), u64(64) + u64(72));
    const levels = [];
    for (let i = 0; i < header.levelCount; i++) {
        const o = 80 + i * 24;
        levels.push({ data: file.subarray(u64(o), u64(o) + u64(o + 8)), uncompressedByteLength: u64(o + 16) });
    }
    return { header, dfd, kvd, sgd, levels };
}

const pad = (n, to) => (to - (n % to)) % to;

/**
 * @param levels level 0 first; each `{ data, uncompressedByteLength }` holds every image of the level,
 *        ordered by layer, then face
 */
function write(name, { width, height, layers, faces, scheme, dfd, kvd, sgd, levels, levelAlign, vkFormat = 0, typeSize = 1 }) {
    const indexEnd = 80 + levels.length * 24;
    const dfdOffset = indexEnd;
    const kvdOffset = dfdOffset + dfd.length;
    let cursor = kvdOffset + kvd.length;
    let sgdOffset = 0;
    if (sgd.length) { cursor += pad(cursor, 8); sgdOffset = cursor; cursor += sgd.length; }
    // The container stores the smallest level first.
    const offsets = new Array(levels.length);
    for (let i = levels.length - 1; i >= 0; i--) {
        cursor += pad(cursor, levelAlign);
        offsets[i] = cursor;
        cursor += levels[i].data.length;
    }
    const out = new Uint8Array(cursor);
    const dv = new DataView(out.buffer);
    out.set([0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A], 0);
    [vkFormat, typeSize, width, height, 0, layers, faces, levels.length, scheme].forEach((v, i) => dv.setUint32(12 + i * 4, v, true));
    dv.setUint32(48, dfdOffset, true); dv.setUint32(52, dfd.length, true);
    dv.setUint32(56, kvd.length ? kvdOffset : 0, true); dv.setUint32(60, kvd.length, true);
    dv.setBigUint64(64, BigInt(sgdOffset), true); dv.setBigUint64(72, BigInt(sgd.length), true);
    levels.forEach((level, i) => {
        dv.setBigUint64(80 + i * 24, BigInt(offsets[i]), true);
        dv.setBigUint64(88 + i * 24, BigInt(level.data.length), true);
        dv.setBigUint64(96 + i * 24, BigInt(level.uncompressedByteLength), true);
        out.set(level.data, offsets[i]);
    });
    out.set(dfd, dfdOffset);
    out.set(kvd, kvdOffset);
    if (sgd.length) out.set(sgd, sgdOffset);
    writeFileSync(join(here, name), out);
    console.log(`${name}: ${out.length} bytes, ${width}x${height}, ${faces} face(s), ${layers} layer(s), ${levels.length} level(s)`);
}

// ---- UASTC: cut pieces -------------------------------------------------------------
{
    const src = parse(readFileSync(join(here, 'uastc_zstd_1000x1392.ktx2')));
    if (src.header.scheme !== 2 || src.header.levelCount !== 1) throw new Error('unexpected UASTC source');
    const blocks = zstdDecompressSync(src.levels[0].data);
    const blocksX = Math.ceil(src.header.width / 4);
    /** A size x size texel piece whose top-left texel is (x, y); x and y are multiples of 4. */
    const piece = (x, y, size) => {
        const n = size / 4, out = new Uint8Array(n * n * 16);
        for (let row = 0; row < n; row++) {
            const from = ((y / 4 + row) * blocksX + x / 4) * 16;
            out.set(blocks.subarray(from, from + n * 16), row * n * 16);
        }
        return out;
    };
    const build = (name, faces, layers, levelCount) => {
        const images = faces * Math.max(layers, 1), levels = [];
        for (let level = 0; level < levelCount; level++) {
            const size = PIECES.size >> level, parts = [];
            for (let i = 0; i < images; i++) parts.push(piece(...PIECES.origin(i, level), size));
            const data = Buffer.concat(parts);
            levels.push({ data, uncompressedByteLength: data.length });
        }
        write(name, { width: PIECES.size, height: PIECES.size, layers, faces, scheme: 0, dfd: src.dfd, kvd: src.kvd, sgd: new Uint8Array(0), levels, levelAlign: 16 });
    };
    build('cube_uastc_64_mips.ktx2', 6, 0, 3);
    build('array_uastc_64x4_mips.ktx2', 1, 4, 3);
    build('cubearray_uastc_64x2_mips.ktx2', 6, 2, 3);
}

// ---- ETC1S: the small mip levels of a cube map with six different faces ------------
const yokohama = process.argv.find(a => a.startsWith('--yokohama='))?.slice(11);
if (!yokohama || !existsSync(yokohama)) {
    console.log('ETC1S fixtures kept as they are (no --yokohama=<cubemap_yokohama_blze.ktx2>)');
} else {
    const src = parse(readFileSync(yokohama));
    if (src.header.scheme !== 1 || src.header.faces !== 6 || src.header.layers !== 0) throw new Error('unexpected ETC1S source');
    const firstLevel = Math.log2(src.header.width / 64);
    const sgdView = new DataView(src.sgd.buffer, src.sgd.byteOffset, src.sgd.byteLength);
    const DESC = 20;                                        // one image description: 5 x u32
    const codebooks = src.sgd.subarray(20 + src.header.levelCount * 6 * DESC);
    /** @param order source face shown by each image of a level, layer after layer */
    const build = (name, faces, layers, order) => {
        const kept = src.levels.slice(firstLevel);
        const copies = order.length / 6;                    // each copy of a level's data holds the six source faces
        const sgd = new Uint8Array(20 + kept.length * order.length * DESC + codebooks.length);
        sgd.set(src.sgd.subarray(0, 20), 0);                // codebook sizes
        const out = new DataView(sgd.buffer);
        const levels = kept.map((level, l) => {
            order.forEach((face, i) => {
                const from = 20 + ((firstLevel + l) * 6 + face) * DESC;
                const to = 20 + (l * order.length + i) * DESC, shift = Math.floor(i / 6) * level.data.length;
                const alphaLength = sgdView.getUint32(from + 16, true);
                out.setUint32(to, sgdView.getUint32(from, true), true);
                out.setUint32(to + 4, sgdView.getUint32(from + 4, true) + shift, true);
                out.setUint32(to + 8, sgdView.getUint32(from + 8, true), true);
                out.setUint32(to + 12, alphaLength ? sgdView.getUint32(from + 12, true) + shift : 0, true);
                out.setUint32(to + 16, alphaLength, true);
            });
            return { data: Buffer.concat(new Array(copies).fill(level.data)), uncompressedByteLength: 0 };
        });
        sgd.set(codebooks, 20 + kept.length * order.length * DESC);
        write(name, { width: 64, height: 64, layers, faces, scheme: 1, dfd: src.dfd, kvd: src.kvd, sgd, levels, levelAlign: 1 });
    };
    build('cube_etc1s_64_mips.ktx2', 6, 0, [0, 1, 2, 3, 4, 5]);
    build('array_etc1s_64x6_mips.ktx2', 1, 6, [0, 1, 2, 3, 4, 5]);
    build('cubearray_etc1s_64x2_mips.ktx2', 6, 2, [0, 1, 2, 3, 4, 5, 5, 4, 3, 2, 1, 0]);
}

// ---- raw vkFormat payloads: the image of pattern.mjs --------------------------------
{
    const half = (v) => {                                   // float -> IEEE half, for values in [0, 1]
        const f = new Float32Array([v]), bits = new Uint32Array(f.buffer)[0];
        const exponent = ((bits >> 23) & 0xff) - 127 + 15, mantissa = (bits >> 13) & 0x3ff;
        return exponent <= 0 ? 0 : (exponent << 10) | mantissa;
    };
    const FORMATS = {
        rgba8: { bytes: 4, typeSize: 1, texel: (out, o, c) => out.set(c, o) },
        rgb8: { bytes: 3, typeSize: 1, texel: (out, o, c) => out.set(c.slice(0, 3), o) },
        rgba16f: { bytes: 8, typeSize: 2, texel: (out, o, c) => c.forEach((v, k) => new DataView(out.buffer).setUint16(o + k * 2, half(v / 255), true)) },
    };
    /** Basic data format descriptor of an RGB(A) format with `bits` per channel. */
    const dfd = (channels, bits, float, srgb) => {
        const out = new Uint8Array(4 + 24 + 16 * channels), dv = new DataView(out.buffer);
        dv.setUint32(0, out.length, true);
        dv.setUint16(8, 2, true); dv.setUint16(10, 24 + 16 * channels, true);
        out.set([1, 1, srgb ? 2 : 1, 0], 12);              // RGBSDA, BT.709, transfer function, straight alpha
        out[20] = channels * bits / 8;                      // bytesPlane0
        for (let c = 0; c < channels; c++) {
            const o = 28 + c * 16, alpha = c === 3;
            dv.setUint16(o, c * bits, true);
            out[o + 2] = bits - 1;
            out[o + 3] = (alpha ? 15 : c) | (float ? 0xC0 : 0) | (alpha && srgb ? 0x10 : 0);
            dv.setUint32(o + 8, float ? 0xBF800000 : 0, true);
            dv.setUint32(o + 12, float ? 0x3F800000 : 2 ** bits - 1, true);
        }
        return out;
    };
    const build = (name, { format, vkFormat, faces, layers, scheme, srgb = false }) => {
        const f = FORMATS[format], images = faces * Math.max(layers, 1), levels = [];
        for (let level = 0; level < PATTERN_LEVELS; level++) {
            const size = PATTERN_SIZE >> level, raw = new Uint8Array(images * size * size * f.bytes);
            for (let i = 0; i < images; i++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
                f.texel(raw, ((i * size + y) * size + x) * f.bytes, patternTexel(i, level, x, y, PATTERN_SIZE));
            }
            const data = scheme === 2 ? zstdCompressSync(raw) : scheme === 3 ? deflateSync(raw) : raw;
            levels.push({ data, uncompressedByteLength: raw.length });
        }
        const lcm4 = f.bytes % 4 === 0 ? f.bytes : f.bytes * 4;
        write(name, {
            width: PATTERN_SIZE, height: PATTERN_SIZE, layers, faces, scheme, vkFormat, typeSize: f.typeSize,
            dfd: dfd(f.bytes / f.typeSize, f.typeSize * 8, format === 'rgba16f', srgb), kvd: new Uint8Array(0), sgd: new Uint8Array(0),
            levels, levelAlign: scheme ? 1 : lcm4,
        });
    };
    build('raw_rgba8_srgb_8_mips.ktx2', { format: 'rgba8', vkFormat: 43, faces: 1, layers: 0, scheme: 0, srgb: true });
    build('raw_rgba16f_cube_8_mips_zlib.ktx2', { format: 'rgba16f', vkFormat: 97, faces: 6, layers: 0, scheme: 3 });
    build('raw_rgb8_array_8x3_mips_zstd.ktx2', { format: 'rgb8', vkFormat: 23, faces: 1, layers: 3, scheme: 2 });
    build('raw_rgba8_cubearray_8x2_mips.ktx2', { format: 'rgba8', vkFormat: 37, faces: 6, layers: 2, scheme: 0 });
}
