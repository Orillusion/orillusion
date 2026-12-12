/**
 * How the pages of a cluster mesh file are packed: integers in place of floats, each
 * value as its difference from the one before, the bytes of a kind next to each other,
 * and the whole through deflate.
 *
 * @internal
 */

/** How the vertices of a file were rounded. */
export interface ClusterQuantization {
    positionBits: number;
    normalBits: number;
    uvBits: number;
    /** Least position on each axis. */
    origin: number[];
    /** Length of one step of a position, the same on every axis. */
    step: number;
    uvMin: number[];
    /** Length of one step of a texture coordinate, on each axis. */
    uvStep: number[];
}

/** One page, unpacked. */
export interface ClusterPageData {
    /** Sixteen words per cluster; the first index of each is left for the reader to fill in. */
    clusters: Uint32Array;
    indices: Uint32Array;
    /** Eight floats per vertex. */
    vertices: Float32Array;
}

const SECTIONS = 6;

class Bytes {
    public data: Uint8Array = new Uint8Array(1024);
    public length: number = 0;

    public varint(value: number): void {
        if (this.length + 5 > this.data.length) {
            const grown = new Uint8Array(this.data.length * 2);
            grown.set(this.data);
            this.data = grown;
        }
        while (value >= 128) {
            this.data[this.length++] = (value & 127) | 128;
            value = Math.floor(value / 128);
        }
        this.data[this.length++] = value;
    }

    public done(): Uint8Array {
        return this.data.subarray(0, this.length);
    }
}

/**
 * Whole numbers below 2^`bits`, `components` to an element, as differences from the
 * element before: the low bytes of a component together, then its higher bytes.
 */
function packDeltas(values: Uint32Array, components: number, bits: number): Uint8Array {
    const count = values.length / components, width = Math.ceil(bits / 8);
    const size = 2 ** bits, half = size / 2;
    const out = new Uint8Array(count * components * width);
    for (let c = 0; c < components; c++) {
        let last = 0;
        for (let i = 0; i < count; i++) {
            const v = values[i * components + c];
            let d = v - last;
            last = v;
            // The shorter way round.
            if (d >= half) d -= size; else if (d < -half) d += size;
            const zig = d < 0 ? -d * 2 - 1 : d * 2;
            for (let k = 0; k < width; k++) out[(c * width + k) * count + i] = (zig / 2 ** (8 * k)) & 255;
        }
    }
    return out;
}

function unpackDeltas(bytes: Uint8Array, count: number, components: number, bits: number): Uint32Array {
    const width = Math.ceil(bits / 8), size = 2 ** bits;
    if (bytes.length < count * components * width) throw new Error('ClusterMesh: a page is cut short');
    const out = new Uint32Array(count * components);
    for (let c = 0; c < components; c++) {
        let last = 0;
        for (let i = 0; i < count; i++) {
            let zig = 0;
            for (let k = 0; k < width; k++) zig += bytes[(c * width + k) * count + i] * 2 ** (8 * k);
            const d = zig % 2 ? -(zig + 1) / 2 : zig / 2;
            last = (last + d + size) % size;
            out[i * components + c] = last;
        }
    }
    return out;
}

/** A direction as a point of the unit octahedron, unfolded onto a square of 2^`bits` steps. */
function octEncode(x: number, y: number, z: number, top: number, out: Uint32Array, at: number): void {
    const sum = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
    let u = x / sum, v = y / sum;
    if (z < 0) {
        const fu = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1), fv = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1);
        u = fu; v = fv;
    }
    out[at] = Math.round((u * 0.5 + 0.5) * top);
    out[at + 1] = Math.round((v * 0.5 + 0.5) * top);
}

function octDecode(a: number, b: number, top: number, out: Float32Array, at: number): void {
    let x = a / top * 2 - 1, y = b / top * 2 - 1;
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) {
        const fx = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1), fy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
        x = fx; y = fy;
    }
    const l = Math.hypot(x, y, z) || 1;
    out[at] = x / l; out[at + 1] = y / l; out[at + 2] = z / l;
}

/**
 * Pack the clusters `[clusterStart, clusterEnd)` of a mesh with the indices they use and
 * the vertices `[vertexStart, vertexEnd)`, which are the ones no earlier cluster used.
 */
export function encodeClusterPage(clusters: Uint32Array, indices: Uint32Array, vertices: Float32Array, stride: number,
    clusterStart: number, clusterEnd: number, vertexStart: number, vertexEnd: number, q: ClusterQuantization): Uint8Array {
    const n = clusterEnd - clusterStart;
    // Clusters: what differs from the cluster before, a column at a time. Neighbours in
    // the table often share the spheres and the error of what replaces them.
    const table = new Uint8Array(n * 15 * 4);
    for (let i = 0; i < n; i++) {
        const o = (clusterStart + i) * stride;
        for (let w = 0, column = 0; w < stride; w++) {
            if (w === 14) continue;
            let value = clusters[o + w];
            if (w < 14 && i > 0) value = (value ^ clusters[o - stride + w]) >>> 0;
            for (let k = 0; k < 4; k++) table[(column * 4 + k) * n + i] = (value >>> (8 * k)) & 255;
            column++;
        }
    }

    // Indices: 0 for the vertex no index named yet, 2 and up for one this cluster named
    // already (counted back from its latest), 1 for any other, whose distance from the
    // one before it of that kind in the cluster follows in a list of its own.
    const codes = new Bytes(), refs = new Bytes();
    let next = vertexStart;
    const local = new Map<number, number>();
    for (let c = clusterStart; c < clusterEnd; c++) {
        const first = clusters[c * stride + 14], count = (clusters[c * stride + 15] & 0xffff) * 3;
        local.clear();
        let lastRef = next;
        for (let i = 0; i < count; i++) {
            const v = indices[first + i];
            const at = local.get(v);
            if (at !== undefined) {
                codes.varint(2 + local.size - 1 - at);
                continue;
            }
            if (v === next) {
                codes.varint(0);
                next++;
            } else {
                if (v > next) throw new Error('ClusterMesh: the vertices are not in the order the clusters use them');
                codes.varint(1);
                // Vertices met for the first time by one neighbour are near each other in number.
                const d = v - lastRef;
                refs.varint(d < 0 ? -d * 2 - 1 : d * 2);
                lastRef = v;
            }
            local.set(v, local.size);
        }
    }
    if (next !== vertexEnd) throw new Error('ClusterMesh: the vertices are not in the order the clusters use them');

    const count = vertexEnd - vertexStart;
    const positions = new Uint32Array(count * 3), normals = new Uint32Array(count * 2), uvs = new Uint32Array(count * 2);
    const positionTop = 2 ** q.positionBits - 1, normalTop = 2 ** q.normalBits - 1, uvTop = 2 ** q.uvBits - 1;
    for (let i = 0; i < count; i++) {
        const o = (vertexStart + i) * 8;
        for (let k = 0; k < 3; k++) positions[i * 3 + k] = Math.min(positionTop, Math.max(0, Math.round((vertices[o + k] - q.origin[k]) / q.step)));
        octEncode(vertices[o + 3], vertices[o + 4], vertices[o + 5], normalTop, normals, i * 2);
        for (let k = 0; k < 2; k++) uvs[i * 2 + k] = Math.min(uvTop, Math.max(0, Math.round((vertices[o + 6 + k] - q.uvMin[k]) / q.uvStep[k])));
    }
    const sections = [table, codes.done(), refs.done(), packDeltas(positions, 3, q.positionBits), packDeltas(normals, 2, q.normalBits), packDeltas(uvs, 2, q.uvBits)];
    let bytes = SECTIONS * 4;
    for (const s of sections) bytes += s.length;
    const out = new Uint8Array(bytes);
    const lengths = new DataView(out.buffer);
    let at = SECTIONS * 4;
    sections.forEach((s, i) => {
        lengths.setUint32(i * 4, s.length, true);
        out.set(s, at);
        at += s.length;
    });
    return out;
}

/** The reverse of {@link encodeClusterPage}. */
export function decodeClusterPage(page: Uint8Array, stride: number, clusterCount: number, indexCount: number,
    vertexStart: number, vertexCount: number, q: ClusterQuantization): ClusterPageData {
    if (page.length < SECTIONS * 4) throw new Error('ClusterMesh: a page is cut short');
    const lengths = new DataView(page.buffer, page.byteOffset, SECTIONS * 4);
    const sections: Uint8Array[] = [];
    let at = SECTIONS * 4;
    for (let i = 0; i < SECTIONS; i++) {
        const length = lengths.getUint32(i * 4, true);
        if (at + length > page.length) throw new Error('ClusterMesh: a page is cut short');
        sections.push(page.subarray(at, at + length));
        at += length;
    }
    const [table, codes, refs, positionBytes, normalBytes, uvBytes] = sections;

    const n = clusterCount;
    if (table.length < n * 15 * 4) throw new Error('ClusterMesh: a page is cut short');
    const clusters = new Uint32Array(n * stride);
    for (let i = 0; i < n; i++) {
        const o = i * stride;
        for (let w = 0, column = 0; w < stride; w++) {
            if (w === 14) continue;
            const b = column * 4 * n + i;
            let value = (table[b] | (table[b + n] << 8) | (table[b + 2 * n] << 16) | (table[b + 3 * n] << 24)) >>> 0;
            if (w < 14 && i > 0) value = (value ^ clusters[o - stride + w]) >>> 0;
            clusters[o + w] = value;
            column++;
        }
    }

    const indices = new Uint32Array(indexCount);
    const local: number[] = [];
    let next = vertexStart, codeAt = 0, refAt = 0, out = 0;
    const varint = (bytes: Uint8Array, from: number): number => {
        // The value, with the place after it in `after`.
        let value = 0, scale = 1;
        for (; ;) {
            if (from >= bytes.length) throw new Error('ClusterMesh: a page is cut short');
            const b = bytes[from++];
            value += (b & 127) * scale;
            if (b < 128) break;
            scale *= 128;
        }
        after = from;
        return value;
    };
    let after = 0;
    for (let c = 0; c < n; c++) {
        const count = (clusters[c * stride + 15] & 0xffff) * 3;
        if (out + count > indexCount) throw new Error('ClusterMesh: a page holds more indices than its header says');
        local.length = 0;
        let lastRef = next;
        for (let i = 0; i < count; i++) {
            const code = varint(codes, codeAt);
            codeAt = after;
            let v: number;
            if (code >= 2) {
                v = local[local.length - 1 - (code - 2)];
            } else {
                if (code === 0) v = next++;
                else {
                    const zig = varint(refs, refAt);
                    refAt = after;
                    v = lastRef + (zig % 2 ? -(zig + 1) / 2 : zig / 2);
                    lastRef = v;
                }
                local.push(v);
            }
            if (!(v >= 0 && v < vertexStart + vertexCount)) throw new Error('ClusterMesh: a page names a vertex that is not there');
            indices[out++] = v;
        }
    }
    if (out !== indexCount || next !== vertexStart + vertexCount) throw new Error('ClusterMesh: a page does not hold what its header says');

    const positions = unpackDeltas(positionBytes, vertexCount, 3, q.positionBits);
    const normals = unpackDeltas(normalBytes, vertexCount, 2, q.normalBits);
    const uvs = unpackDeltas(uvBytes, vertexCount, 2, q.uvBits);
    const normalTop = 2 ** q.normalBits - 1;
    const vertices = new Float32Array(vertexCount * 8);
    for (let i = 0; i < vertexCount; i++) {
        const o = i * 8;
        for (let k = 0; k < 3; k++) vertices[o + k] = q.origin[k] + positions[i * 3 + k] * q.step;
        octDecode(normals[i * 2], normals[i * 2 + 1], normalTop, vertices, o + 3);
        for (let k = 0; k < 2; k++) vertices[o + 6 + k] = q.uvMin[k] + uvs[i * 2 + k] * q.uvStep[k];
    }
    return { clusters, indices, vertices };
}

async function pipe(bytes: Uint8Array, through: any): Promise<Uint8Array> {
    return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(through)).arrayBuffer());
}

export function deflate(bytes: Uint8Array): Promise<Uint8Array> {
    return pipe(bytes, new (globalThis as any).CompressionStream('deflate-raw'));
}

export function inflate(bytes: Uint8Array): Promise<Uint8Array> {
    return pipe(bytes, new (globalThis as any).DecompressionStream('deflate-raw'));
}
