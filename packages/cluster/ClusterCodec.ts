/**
 * How the pages of a cluster mesh file are packed: integers in place of floats, each
 * value as its difference from a guess, the bytes of a kind next to each other, and the
 * whole through deflate.
 *
 * A triangle that continues from an edge of one of the few before it in its cluster names
 * that edge and one more vertex; a vertex that is new there is guessed to lie across the
 * edge from the third corner of the other triangle (the parallelogram rule), in place and
 * in texture coordinates. Other new vertices are guessed to be where the one before is.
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
    /** Five whole numbers per vertex, the place and the texture coordinates as the file has them: later pages are guessed from them. */
    rounded: Int32Array;
}

const SECTIONS = 7;
/** Edges of the latest triangles of a cluster that the next one may continue from. */
const EDGES = 16;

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
 * Whole numbers below 2^`bits`, `components` to an element, as differences from a guess:
 * the low bytes of a component together, then its higher bytes. Element `i` is guessed
 * from the three elements `guess[i * 3 ..]` names (a + b - c) where there are such, and
 * to be the element before otherwise. `at(v, c)` is component `c` of element `v` of the
 * whole mesh; the elements packed here start at `start`.
 */
function packGuessed(at: (v: number, c: number) => number, start: number, count: number, components: number, bits: number, guess: Int32Array | null): Uint8Array {
    const width = Math.ceil(bits / 8);
    const size = 2 ** bits, half = size / 2;
    const out = new Uint8Array(count * components * width);
    for (let c = 0; c < components; c++) {
        for (let i = 0; i < count; i++) {
            let guessed = i > 0 ? at(start + i - 1, c) : 0;
            if (guess && guess[i * 3] >= 0) guessed = at(guess[i * 3], c) + at(guess[i * 3 + 1], c) - at(guess[i * 3 + 2], c);
            let d = (at(start + i, c) - guessed) % size;
            // The shorter way round.
            if (d >= half) d -= size; else if (d < -half) d += size;
            const zig = d < 0 ? -d * 2 - 1 : d * 2;
            for (let k = 0; k < width; k++) out[(c * width + k) * count + i] = (zig / 2 ** (8 * k)) & 255;
        }
    }
    return out;
}

/**
 * The reverse of {@link packGuessed}: into `out`, which holds `stride` numbers for every
 * element of the whole mesh, the components from `offset` on of the elements from `start`.
 */
function unpackGuessed(bytes: Uint8Array, out: Int32Array, stride: number, offset: number, start: number, count: number, components: number, bits: number, guess: Int32Array | null): void {
    const width = Math.ceil(bits / 8), size = 2 ** bits;
    if (bytes.length < count * components * width) throw new Error('ClusterMesh: a page is cut short');
    for (let c = 0; c < components; c++) {
        const o = offset + c;
        for (let i = 0; i < count; i++) {
            let zig = 0;
            for (let k = 0; k < width; k++) zig += bytes[(c * width + k) * count + i] * 2 ** (8 * k);
            const d = zig % 2 ? -(zig + 1) / 2 : zig / 2;
            let guessed = i > 0 ? out[(start + i - 1) * stride + o] : 0;
            if (guess && guess[i * 3] >= 0) guessed = out[guess[i * 3] * stride + o] + out[guess[i * 3 + 1] * stride + o] - out[guess[i * 3 + 2] * stride + o];
            out[(start + i) * stride + o] = (((guessed + d) % size) + size) % size;
        }
    }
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

    // Triangles: 0 for one whose corners follow one by one; else the edge it continues
    // from (counted back from the latest) and which of its corners comes first, and one
    // corner follows. A corner: 0 for the vertex no index named yet, 2 and up for one
    // this cluster named already (counted back from its latest), 1 for any other, whose
    // distance from the one before it of that kind in the cluster follows in a list of
    // its own.
    const triangles = new Bytes(), codes = new Bytes(), refs = new Bytes();
    let next = vertexStart;
    const local = new Map<number, number>();
    // For each new vertex the three it is guessed from, or -1.
    const guess = new Int32Array((vertexEnd - vertexStart) * 3).fill(-1);
    const edges = new Int32Array(EDGES * 3);
    let head = 0, lastRef = 0;
    const edge = (a: number, b: number, c: number) => {
        head = (head + 1) % EDGES;
        edges[head * 3] = a; edges[head * 3 + 1] = b; edges[head * 3 + 2] = c;
    };
    /** Write a corner; true when the vertex is new. */
    const corner = (v: number): boolean => {
        const at = local.get(v);
        if (at !== undefined) {
            codes.varint(2 + local.size - 1 - at);
            return false;
        }
        local.set(v, local.size);
        if (v === next) {
            codes.varint(0);
            next++;
            return true;
        }
        if (v > next) throw new Error('ClusterMesh: the vertices are not in the order the clusters use them');
        codes.varint(1);
        // Vertices met for the first time by one neighbour are near each other in number.
        const d = v - lastRef;
        refs.varint(d < 0 ? -d * 2 - 1 : d * 2);
        lastRef = v;
        return false;
    };
    for (let c = clusterStart; c < clusterEnd; c++) {
        const first = clusters[c * stride + 14], count = (clusters[c * stride + 15] & 0xffff) * 3;
        local.clear();
        edges.fill(-1);
        lastRef = next;
        for (let i = 0; i < count; i += 3) {
            const v = [indices[first + i], indices[first + i + 1], indices[first + i + 2]];
            let found = -1, turn = 0;
            for (let k = 0; k < EDGES && found < 0; k++) {
                const e = ((head - k + EDGES) % EDGES) * 3;
                if (edges[e] < 0) continue;
                for (let r = 0; r < 3; r++) {
                    if (v[r] === edges[e + 1] && v[(r + 1) % 3] === edges[e]) { found = k; turn = r; break; }
                }
            }
            if (found < 0) {
                triangles.varint(0);
                for (let j = 0; j < 3; j++) corner(v[j]);
                edge(v[0], v[1], v[2]); edge(v[1], v[2], v[0]); edge(v[2], v[0], v[1]);
                continue;
            }
            triangles.varint(1 + turn + 3 * found);
            const e = ((head - found + EDGES) % EDGES) * 3;
            const a = edges[e], b = edges[e + 1], opposite = edges[e + 2], z = v[(turn + 2) % 3];
            if (corner(z)) guess.set([a, b, opposite], (z - vertexStart) * 3);
            edge(a, z, b); edge(z, b, a);
        }
    }
    if (next !== vertexEnd) throw new Error('ClusterMesh: the vertices are not in the order the clusters use them');

    const count = vertexEnd - vertexStart;
    const normals = new Uint32Array(count * 2);
    const positionTop = 2 ** q.positionBits - 1, normalTop = 2 ** q.normalBits - 1, uvTop = 2 ** q.uvBits - 1;
    for (let i = 0; i < count; i++) {
        const o = (vertexStart + i) * 8;
        octEncode(vertices[o + 3], vertices[o + 4], vertices[o + 5], normalTop, normals, i * 2);
    }
    // Of any vertex of the mesh: a guess may name one of an earlier page.
    const position = (v: number, k: number) => Math.min(positionTop, Math.max(0, Math.round((vertices[v * 8 + k] - q.origin[k]) / q.step)));
    const uv = (v: number, k: number) => Math.min(uvTop, Math.max(0, Math.round((vertices[v * 8 + 6 + k] - q.uvMin[k]) / q.uvStep[k])));
    const sections = [table, triangles.done(), codes.done(), refs.done(),
        packGuessed(position, vertexStart, count, 3, q.positionBits, guess),
        packGuessed((v, k) => normals[(v - vertexStart) * 2 + k], vertexStart, count, 2, q.normalBits, null),
        packGuessed(uv, vertexStart, count, 2, q.uvBits, guess)];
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

/**
 * The reverse of {@link encodeClusterPage}.
 * @param earlier writes into `out`, from `at` on, the five whole numbers ({@link ClusterPageData.rounded})
 * of a vertex of an earlier page: this page is guessed from some of those
 */
export function decodeClusterPage(page: Uint8Array, stride: number, clusterCount: number, indexCount: number,
    vertexStart: number, vertexCount: number, q: ClusterQuantization, earlier: (vertex: number, out: Int32Array, at: number) => void): ClusterPageData {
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
    const [table, triangles, codes, refs, positionBytes, normalBytes, uvBytes] = sections;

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
    let next = vertexStart, triangleAt = 0, codeAt = 0, refAt = 0, out = 0;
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
    let after = 0, lastRef = 0, wasNew = false;
    const end = vertexStart + vertexCount;
    const corner = (): number => {
        const code = varint(codes, codeAt);
        codeAt = after;
        wasNew = code === 0;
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
        if (!(v >= 0 && v < end)) throw new Error('ClusterMesh: a page names a vertex that is not there');
        return v;
    };
    const guess = new Int32Array(vertexCount * 3).fill(-1);
    const edges = new Int32Array(EDGES * 3);
    let head = 0;
    const edge = (a: number, b: number, c: number) => {
        head = (head + 1) % EDGES;
        edges[head * 3] = a; edges[head * 3 + 1] = b; edges[head * 3 + 2] = c;
    };
    for (let c = 0; c < n; c++) {
        const count = (clusters[c * stride + 15] & 0xffff) * 3;
        if (out + count > indexCount) throw new Error('ClusterMesh: a page holds more indices than its header says');
        local.length = 0;
        edges.fill(-1);
        lastRef = next;
        for (let i = 0; i < count; i += 3) {
            const code = varint(triangles, triangleAt);
            triangleAt = after;
            if (code === 0) {
                const v0 = corner(), v1 = corner(), v2 = corner();
                indices[out++] = v0; indices[out++] = v1; indices[out++] = v2;
                edge(v0, v1, v2); edge(v1, v2, v0); edge(v2, v0, v1);
                continue;
            }
            const turn = (code - 1) % 3, found = (code - 1 - turn) / 3;
            if (found >= EDGES) throw new Error('ClusterMesh: a page names an edge that is not there');
            const e = ((head - found + EDGES) % EDGES) * 3;
            const a = edges[e], b = edges[e + 1], opposite = edges[e + 2];
            if (a < 0) throw new Error('ClusterMesh: a page names an edge that is not there');
            const z = corner();
            if (wasNew) guess.set([a, b, opposite], (z - vertexStart) * 3);
            // The corners in the order they were written down: b, a, z turned back.
            const turned = [b, a, z];
            for (let j = 0; j < 3; j++) indices[out++] = turned[(j + 3 - turn) % 3];
            edge(a, z, b); edge(z, b, a);
        }
    }
    if (out !== indexCount || next !== end) throw new Error('ClusterMesh: a page does not hold what its header says');

    // The vertices the guesses name, numbered for this page alone: those of earlier
    // pages first, then its own.
    const outside = new Map<number, number>();
    for (let i = 0; i < guess.length; i++) if (guess[i] >= 0 && guess[i] < vertexStart && !outside.has(guess[i])) outside.set(guess[i], outside.size);
    const first = outside.size;
    const own = new Int32Array((first + vertexCount) * 5);
    for (const [vertex, at] of outside) earlier(vertex, own, at * 5);
    for (let i = 0; i < guess.length; i++) if (guess[i] >= 0) guess[i] = guess[i] < vertexStart ? outside.get(guess[i])! : guess[i] - vertexStart + first;
    unpackGuessed(positionBytes, own, 5, 0, first, vertexCount, 3, q.positionBits, guess);
    unpackGuessed(uvBytes, own, 5, 3, first, vertexCount, 2, q.uvBits, guess);
    const rounded = own.slice(first * 5);
    const normals = new Int32Array(vertexCount * 2);
    unpackGuessed(normalBytes, normals, 2, 0, 0, vertexCount, 2, q.normalBits, null);
    const normalTop = 2 ** q.normalBits - 1;
    const vertices = new Float32Array(vertexCount * 8);
    for (let i = 0; i < vertexCount; i++) {
        const o = i * 8, r = i * 5;
        for (let k = 0; k < 3; k++) vertices[o + k] = q.origin[k] + rounded[r + k] * q.step;
        octDecode(normals[i * 2], normals[i * 2 + 1], normalTop, vertices, o + 3);
        for (let k = 0; k < 2; k++) vertices[o + 6 + k] = q.uvMin[k] + rounded[r + 3 + k] * q.uvStep[k];
    }
    return { clusters, indices, vertices, rounded };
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
