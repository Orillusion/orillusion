#!/usr/bin/env node
// Builds a cluster mesh from a binary glTF:
//
//   orillusion-cluster <model.glb> [out.oclm] [--one-material] [--own-simplifier] [--position-bits 16] [--normal-bits 10] [--uv-bits 14]
//                      [--page-triangles 8192]
//
// All triangle primitives of the file become one mesh, with the transforms of their
// nodes applied. The mesh numbers the materials the primitives use, in the order of the
// file, and keeps their names; the materials themselves are made by the application.
// With --one-material the whole mesh is drawn with one. The coarser levels are made by
// meshoptimizer's simplifier, or with --own-simplifier by the builder's own. The file is
// cut into pages of about --page-triangles, which a reader can fetch one by one. Compressed
// files (Draco, meshopt) and files with external buffers are not read.
import { readFileSync, writeFileSync } from 'node:fs';
import { ClusterBuilder } from '../dist/builder.es.js';
import { meshoptSimplifier } from '../dist/meshopt.es.js';

const paths = [], flags = {};
for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--one-material') flags.oneMaterial = true;
    else if (arg === '--own-simplifier') flags.ownSimplifier = true;
    else if (/^--(position|normal|uv)-bits$/.test(arg)) flags[arg.slice(2, -5) + 'Bits'] = Number(process.argv[++i]);
    else if (arg === '--page-triangles') flags.pageTriangles = Number(process.argv[++i]);
    else if (arg.startsWith('--')) { console.error(`orillusion-cluster: unknown option ${arg}`); process.exit(1); }
    else paths.push(arg);
}
const [input, output = input?.replace(/\.glb$/i, '') + '.oclm'] = paths;
if (!input) {
    console.error('usage: orillusion-cluster <model.glb> [out.oclm] [--one-material] [--own-simplifier] [--position-bits 16] [--normal-bits 10] [--uv-bits 14] [--page-triangles 8192]');
    process.exit(1);
}

const fail = message => { console.error(`orillusion-cluster: ${message}`); process.exit(1); };

const file = readFileSync(input);
const bytes = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
const head = new DataView(bytes);
if (bytes.byteLength < 20 || head.getUint32(0, true) !== 0x46546c67) fail(`${input} is not a binary glTF (.glb)`);
let json = null, bin = null;
for (let at = 12; at + 8 <= bytes.byteLength;) {
    const length = head.getUint32(at, true), type = head.getUint32(at + 4, true);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, at + 8, length)));
    else if (type === 0x004e4942) bin = bytes.slice(at + 8, at + 8 + length);
    at += 8 + length;
}
if (!json || !bin) fail('the file has no JSON or no binary chunk');
for (const name of json.extensionsRequired ?? []) {
    if (name === 'KHR_draco_mesh_compression' || name === 'EXT_meshopt_compression') fail(`the file is compressed with ${name}: decompress it first`);
}

const SIZES = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const TYPES = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const SCALES = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

/** An accessor as numbers, `size` per element; normalized integers as fractions. */
function read(index) {
    const accessor = json.accessors[index];
    const size = SIZES[accessor.type], Type = TYPES[accessor.componentType];
    if (!size || !Type) fail(`accessor ${index} has a type that is not read`);
    const out = accessor.componentType === 5125 ? new Uint32Array(accessor.count * size) : new Float32Array(accessor.count * size);
    if (accessor.bufferView !== undefined) {
        const view = json.bufferViews[accessor.bufferView];
        if (view.buffer !== 0 || json.buffers[0].uri) fail('the file keeps data outside its binary chunk');
        const data = new DataView(bin, (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0));
        const width = Type.BYTES_PER_ELEMENT, stride = view.byteStride || width * size;
        const get = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[accessor.componentType];
        const scale = accessor.normalized ? SCALES[accessor.componentType] : 0;
        for (let i = 0; i < accessor.count; i++) {
            for (let k = 0; k < size; k++) {
                const v = data[get](i * stride + k * width, true);
                out[i * size + k] = scale ? Math.max(v / scale, -1) : v;
            }
        }
    }
    if (accessor.sparse) fail('sparse accessors are not read');
    return out;
}

function multiply(a, b) {
    const out = new Float64Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
        out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
    return out;
}

function local(node) {
    if (node.matrix) return Float64Array.from(node.matrix);
    const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1], [sx, sy, sz] = node.scale ?? [1, 1, 1], [tx, ty, tz] = node.translation ?? [0, 0, 0];
    return Float64Array.from([
        (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
        2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
        2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
        tx, ty, tz, 1,
    ]);
}

const positions = [], normals = [], uvs = [], indices = [], materials = [];
// The number the mesh gives each material of the file; -1 stands for a primitive without one.
const slots = new Map();
let vertexCount = 0, skipped = 0;

function add(node, parent) {
    const m = multiply(parent, local(node));
    const mesh = node.mesh !== undefined ? json.meshes[node.mesh] : null;
    for (const primitive of mesh?.primitives ?? []) {
        if ((primitive.mode ?? 4) !== 4 || primitive.attributes.POSITION === undefined) { skipped++; continue; }
        if (primitive.extensions?.KHR_draco_mesh_compression) fail('the file is compressed with KHR_draco_mesh_compression: decompress it first');
        const source = primitive.material ?? -1;
        if (!flags.oneMaterial && !slots.has(source)) slots.set(source, slots.size);
        const slot = flags.oneMaterial ? 0 : slots.get(source);
        const p = read(primitive.attributes.POSITION), count = p.length / 3;
        const index = primitive.indices !== undefined ? read(primitive.indices) : Uint32Array.from({ length: count }, (_, i) => i);
        let n = primitive.attributes.NORMAL !== undefined ? read(primitive.attributes.NORMAL) : null;
        if (!n) {
            // As the builder would, but for this primitive alone.
            n = new Float32Array(count * 3);
            for (let i = 0; i + 2 < index.length; i += 3) {
                const a = index[i] * 3, b = index[i + 1] * 3, c = index[i + 2] * 3;
                const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2], vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
                const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
                for (const v of [a, b, c]) { n[v] += x; n[v + 1] += y; n[v + 2] += z; }
            }
        }
        const uv = primitive.attributes.TEXCOORD_0 !== undefined ? read(primitive.attributes.TEXCOORD_0) : null;
        // Normals go by the inverse transpose: the cofactors of the upper 3 x 3.
        const c = [
            m[5] * m[10] - m[6] * m[9], m[6] * m[8] - m[4] * m[10], m[4] * m[9] - m[5] * m[8],
            m[2] * m[9] - m[1] * m[10], m[0] * m[10] - m[2] * m[8], m[1] * m[8] - m[0] * m[9],
            m[1] * m[6] - m[2] * m[5], m[2] * m[4] - m[0] * m[6], m[0] * m[5] - m[1] * m[4],
        ];
        const mirrored = m[0] * c[0] + m[1] * c[1] + m[2] * c[2] < 0;
        for (let i = 0; i < count; i++) {
            const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
            positions.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
            const a = n[i * 3], b = n[i * 3 + 1], d = n[i * 3 + 2];
            let nx = c[0] * a + c[3] * b + c[6] * d, ny = c[1] * a + c[4] * b + c[7] * d, nz = c[2] * a + c[5] * b + c[8] * d;
            if (mirrored) { nx = -nx; ny = -ny; nz = -nz; }
            const l = Math.hypot(nx, ny, nz) || 1;
            normals.push(nx / l, ny / l, nz / l);
            uvs.push(uv ? uv[i * 2] : 0, uv ? uv[i * 2 + 1] : 0);
        }
        for (let i = 0; i + 2 < index.length; i += 3) {
            // A mirroring transform turns the triangles over; turn them back.
            if (mirrored) indices.push(vertexCount + index[i], vertexCount + index[i + 2], vertexCount + index[i + 1]);
            else indices.push(vertexCount + index[i], vertexCount + index[i + 1], vertexCount + index[i + 2]);
            materials.push(slot);
        }
        vertexCount += count;
    }
    for (const child of node.children ?? []) add(json.nodes[child], m);
}

const identity = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const scene = json.scenes?.[json.scene ?? 0];
for (const root of scene?.nodes ?? (json.nodes ?? []).map((_, i) => i)) add(json.nodes[root], identity);
if (!indices.length) fail('the file has no triangles');

const start = performance.now();
const mesh = ClusterBuilder.build({
    positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices),
    materials,
    materialNames: [...slots.keys()].map(source => source < 0 ? '' : json.materials?.[source]?.name ?? `material ${source}`),
}, { simplifier: flags.ownSimplifier ? undefined : await meshoptSimplifier(), onProgress: (level, clusters) => process.stderr.write(`\rlevel ${level}: ${clusters} clusters   `) });
process.stderr.write('\r');
const data = new Uint8Array(await mesh.serialize(flags));
writeFileSync(output, data);
console.log(`${output}: ${mesh.triangleCount} triangles, ${mesh.clusterCount} clusters in ${mesh.levels} levels, ${(data.byteLength / 1048576).toFixed(2)} MB, ${((performance.now() - start) / 1000).toFixed(1)} s`
    + (skipped ? ` (${skipped} primitives that are not triangles were left out)` : ''));
if (mesh.materialCount > 1) console.log('materials: ' + mesh.materialNames.map((name, i) => `${i} ${JSON.stringify(name)}`).join(', '));
