// Builds the cube and array KTX2 fixtures in this folder out of the two 2D
// fixtures, without an encoder: a KTX2 file is a container, and the images of
// a Basis Universal payload can be regrouped into faces and layers.
//
//   node test/assets/ktx2/build-fixtures.mjs
//
// UASTC (uastc_zstd_1000x1392.ktx2): level 0 is zstd-decompressed and cut into
// 64x64 pieces (UASTC blocks are independent 16-byte 4x4 blocks). Each face /
// layer is a different piece; lower mip levels are smaller pieces of the same
// image, not downsampled versions of the level above. PIECES lists where each
// piece comes from, so a test can cut the same pieces out of the 2D file.
//
// ETC1S (etc1s_512_mips.ktx2): slices cannot be cut, but each mip level's
// slice is self-contained given the file's codebooks. Levels 3.. (64x64 and
// down) of the 2D file become the mip chain, repeated for every face / layer:
// all faces of the ETC1S fixtures show the same image.
import { readFileSync, writeFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Top-left corner, in texels of the 1000x1392 source, of the piece used for face / layer i at mip level l. */
export const PIECES = {
    size: 64,
    origin: (image, level) => [64 + image * 144, 256 + image * 160 + level * 64],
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
function write(name, { width, height, layers, faces, scheme, dfd, kvd, sgd, levels, levelAlign }) {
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
    [0, 1, width, height, 0, layers, faces, levels.length, scheme].forEach((v, i) => dv.setUint32(12 + i * 4, v, true));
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
}

// ---- ETC1S: repeat the 64x64 mip chain ---------------------------------------------
{
    const src = parse(readFileSync(join(here, 'etc1s_512_mips.ktx2')));
    if (src.header.scheme !== 1) throw new Error('unexpected ETC1S source');
    const firstLevel = 3;                                   // 512 >> 3 = 64
    const sgdView = new DataView(src.sgd.buffer, src.sgd.byteOffset, src.sgd.byteLength);
    const DESC = 20;                                        // one image description: 5 x u32
    const codebooks = src.sgd.subarray(20 + src.header.levelCount * DESC);
    const build = (name, faces, layers) => {
        const images = faces * Math.max(layers, 1);
        const kept = src.levels.slice(firstLevel);
        const sgd = new Uint8Array(20 + kept.length * images * DESC + codebooks.length);
        sgd.set(src.sgd.subarray(0, 20), 0);                // codebook sizes
        const out = new DataView(sgd.buffer);
        const levels = kept.map((level, l) => {
            const from = 20 + (firstLevel + l) * DESC;      // this level's single image in the source
            const flags = sgdView.getUint32(from, true);
            const rgb = [sgdView.getUint32(from + 4, true), sgdView.getUint32(from + 8, true)];
            const alpha = [sgdView.getUint32(from + 12, true), sgdView.getUint32(from + 16, true)];
            for (let i = 0; i < images; i++) {
                const to = 20 + (l * images + i) * DESC, shift = i * level.data.length;
                out.setUint32(to, flags, true);
                out.setUint32(to + 4, rgb[0] + shift, true); out.setUint32(to + 8, rgb[1], true);
                out.setUint32(to + 12, alpha[1] ? alpha[0] + shift : 0, true); out.setUint32(to + 16, alpha[1], true);
            }
            const data = Buffer.concat(new Array(images).fill(level.data));
            return { data, uncompressedByteLength: 0 };
        });
        sgd.set(codebooks, 20 + kept.length * images * DESC);
        const size = src.header.width >> firstLevel;
        write(name, { width: size, height: size, layers, faces, scheme: 1, dfd: src.dfd, kvd: src.kvd, sgd, levels, levelAlign: 1 });
    };
    build('cube_etc1s_64_mips.ktx2', 6, 0);
    build('array_etc1s_64x3_mips.ktx2', 1, 3);
}
