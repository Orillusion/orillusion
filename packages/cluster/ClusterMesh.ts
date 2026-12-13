import { ClusterQuantization, decodeClusterPage, deflate, encodeClusterPage, inflate } from './ClusterCodec';

/** Floats per vertex of {@link ClusterMesh.vertices}: position, normal, uv. */
export const CLUSTER_VERTEX_STRIDE = 8;
/** 32-bit words per cluster of {@link ClusterMesh.clusters}. */
export const CLUSTER_STRIDE = 16;

const MAGIC = 0x4d4c434f; // "OCLM"
const VERSION = 4;

/** How {@link ClusterMesh.serialize} writes a mesh. */
export interface ClusterSerializeOptions {
    /** Steps along the longest side of the bounding box, as a power of two: 8 to 24. Default 16. */
    positionBits?: number;
    /** Precision of the normals: 6 to 16. Default 10. */
    normalBits?: number;
    /** Steps across the range of the texture coordinates, as a power of two: 8 to 16. Default 14. */
    uvBits?: number;
    /** Triangles of the first page, the least a reader needs to draw the mesh. Default 4096. */
    firstPageTriangles?: number;
    /**
     * Triangles of the other pages, about: each holds a piece of the surface at one level
     * of detail, and is fetched when a camera comes close to that piece. Smaller pages
     * fetch less that is not needed, in more requests. Default 8192.
     */
    pageTriangles?: number;
}

interface FileHeader {
    vertices: number;
    indices: number;
    clusters: number;
    maxTriangles: number;
    triangles: number;
    levels: number;
    sphere: number[];
    lodSphere: number[];
    min: number[];
    max: number[];
    materials: string[];
    quantization: ClusterQuantization;
    /** Pages, and the bytes of the list of them that follows the header. */
    pages: number;
    directory: number;
}

/** Where the pages of a file are, what each holds, and which are there. */
interface PageTable {
    count: number;
    /** For page `p`, from `[p]` up to `[p + 1]`: its clusters, indices, vertices and bytes (from the start of the file). */
    clusterStart: Uint32Array;
    indexStart: Uint32Array;
    vertexStart: Uint32Array;
    byteStart: Float64Array;
    /** The pages a page cannot be read or drawn without: `deps[depStart[p] .. depStart[p + 1]]`. */
    depStart: Uint32Array;
    deps: Uint32Array;
    /** 0: not there, 1: asked for, 2: there. */
    state: Uint8Array;
    /** For each page, the pages that need it and are there or asked for. */
    dependents: Uint32Array;
    /** When each page was last drawn from, or arrived: milliseconds. */
    used: Float64Array;
}

/** A page of a mesh that keeps its pages apart ({@link ClusterMesh.open}). */
interface StoredPage {
    vertices: Float32Array;
    /** Numbers of vertices of the whole mesh. */
    indices: Uint32Array;
    rounded: Int32Array;
}

/** A page of a mesh: what {@link ClusterMesh.pageInfo} tells of it. */
export interface ClusterPageInfo {
    /** Its clusters: the first, and the one after the last. */
    clusterStart: number;
    clusterEnd: number;
    indexStart: number;
    indexEnd: number;
    vertexStart: number;
    vertexEnd: number;
    /** Where it starts in the file, and its length there. */
    byteStart: number;
    bytes: number;
    /** The pages that have to be there before it. */
    needs: number[];
    loaded: boolean;
}

/**
 * Reads a stretch of a file for {@link ClusterMesh.open}: the bytes from `from` up to,
 * not including, `to`; fewer where the file ends before `to`.
 */
export type ClusterRangeReader = (from: number, to: number) => Promise<Uint8Array>;

/** Bytes asked for at first: enough for the header and the first page of most files. */
const FIRST_REQUEST = 65536;
/** Pages that follow each other in the file are asked for together until they come to this many bytes. */
const REQUEST_BYTES = 262144;
/** Requests on their way at a time. */
const REQUESTS = 4;

/** A reader of the file at `url`, by requests for a range. */
function rangesOf(url: string, init?: RequestInit): ClusterRangeReader {
    // All of the file, from a server that answers a request for a range with everything.
    let whole: Uint8Array | null = null;
    return async (from, to) => {
        if (!whole) {
            const headers = new Headers(init?.headers);
            headers.set('Range', `bytes=${from}-${to - 1}`);
            const response = await fetch(url, { ...init, headers });
            // Past the end of the file there is nothing.
            if (response.status === 416) return new Uint8Array(0);
            if (!response.ok) throw new Error(`ClusterMesh: ${url} answered ${response.status}`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (response.status === 206) return bytes;
            whole = bytes;
        }
        return whole.subarray(from, to);
    };
}

/** Bytes as they arrive, handed out in the lengths asked for. */
class ByteSource {
    private _chunks: Uint8Array[] = [];
    private _buffered: number = 0;

    constructor(private _reader: { read(): Promise<{ done: boolean, value?: Uint8Array }> } | null, first?: Uint8Array) {
        if (first) { this._chunks.push(first); this._buffered = first.length; }
    }

    public async read(bytes: number): Promise<Uint8Array> {
        while (this._buffered < bytes) {
            const next = this._reader ? await this._reader.read() : { done: true, value: undefined };
            if (next.done || !next.value) throw new Error('ClusterMesh: the data is cut short');
            this._chunks.push(next.value);
            this._buffered += next.value.length;
        }
        this._buffered -= bytes;
        const head = this._chunks[0];
        if (head.length >= bytes) {
            if (head.length === bytes) this._chunks.shift(); else this._chunks[0] = head.subarray(bytes);
            return head.subarray(0, bytes);
        }
        const out = new Uint8Array(bytes);
        let at = 0;
        while (at < bytes) {
            const chunk = this._chunks[0], take = Math.min(chunk.length, bytes - at);
            out.set(chunk.subarray(0, take), at);
            at += take;
            if (take === chunk.length) this._chunks.shift(); else this._chunks[0] = chunk.subarray(take);
        }
        return out;
    }
}

/**
 * A mesh cut into clusters of triangles, with coarser clusters of the same surface above
 * them: the levels of detail of a model, in pieces small enough to mix. Made by
 * {@link ClusterBuilder}, drawn by {@link ClusterRenderer}.
 *
 * Every level indexes the vertices of the original mesh; a coarser level uses fewer of
 * them. A file holds the mesh in pages: the first has the coarsest levels of all of it,
 * each other one a piece of the surface at one level. A page can be drawn once the pages
 * with the coarser levels of its piece are there, so a mesh is drawn from its first page
 * on, as a whole file arrives ({@link ClusterMesh.stream}) or piece by piece, where a
 * camera comes close ({@link ClusterMesh.open}).
 *
 * A cluster holds:
 *
 * | words | |
 * | --- | --- |
 * | 0–3 | bounding sphere of its triangles (centre, radius) |
 * | 4–7 | sphere its own error is measured at |
 * | 8–11 | sphere the error of the coarser clusters that replace it is measured at |
 * | 12 | its own error: how far its surface is from the original, at most |
 * | 13 | the error of the clusters that replace it; infinite for the coarsest |
 * | 14 | first index (u32) |
 * | 15 | number of triangles in the low 16 bits, material in the high 16 (u32) |
 *
 * It is drawn where its own error is small enough on screen and the error of its
 * replacement is not. {@link ClusterBuilder} orders the clusters by the error of their
 * replacement, largest first; a mesh read from a file has them page by page.
 */
export class ClusterMesh {
    /**
     * The vertices, {@link CLUSTER_VERTEX_STRIDE} floats each. Empty for a mesh that was
     * opened ({@link ClusterMesh.open}), which keeps the vertices and indices of each
     * page apart, to let go of them: see {@link pageData} and {@link vertexAt}.
     */
    public vertices: Float32Array = new Float32Array(0);
    /** Numbers of vertices, three per triangle, cluster after cluster. Empty for a mesh that was opened. */
    public indices: Uint32Array = new Uint32Array(0);
    public clusters: Float32Array = new Float32Array(0);
    /** The most triangles a cluster holds. */
    public maxTriangles: number = 128;
    /** Triangles of the original mesh. */
    public triangleCount: number = 0;
    /** Levels of detail, the original included. */
    public levels: number = 1;
    /** Bounding sphere of the mesh: centre and radius. */
    public sphere: Float32Array = new Float32Array(4);
    /** A sphere around every sphere of every cluster; larger than {@link sphere}. */
    public lodSphere: Float32Array = new Float32Array(4);
    public min: Float32Array = new Float32Array(3);
    public max: Float32Array = new Float32Array(3);
    /**
     * A name for each material the clusters refer to, in the order a
     * {@link ClusterRenderer} takes its materials; one empty name for a mesh of one material.
     */
    public materialNames: string[] = [''];

    /** Clusters that are there to draw: all of them, or fewer of a mesh whose file is not all there. */
    public loadedClusters: number = 0;
    /** Indices that are there, of {@link indices}. */
    public loadedIndices: number = 0;
    /** Vertices that are there, of {@link vertices}. */
    public loadedVertices: number = 0;
    /** Goes up whenever a page arrives: what is there to draw has changed. */
    public version: number = 0;
    /**
     * Of a mesh read from a file, for each cluster: the page with the finer clusters it
     * was made of, or -1 when it is of the finest level or they are in its own page.
     * While that page is not there the cluster is the finest there is of its piece, and
     * is drawn however close the camera is. Null for a mesh that was built.
     */
    public sourcePage: Int32Array | null = null;
    /**
     * Settles when the whole mesh is there; rejects when the file it is read from breaks
     * off. The mesh keeps, and draws, what had arrived.
     */
    public whenComplete: Promise<void> = Promise.resolve();
    /**
     * Whether pages are fetched only when asked for ({@link ClusterMesh.open}): by a
     * renderer that draws a piece of the mesh closer than what is there allows, or by
     * {@link requestPages}, {@link requestMore} and {@link loadAll}.
     */
    public onDemand: boolean = false;
    /** Why the last request of a mesh that is fetched on demand failed; the pages are asked for again when they are next needed. */
    public loadError: Error | null = null;
    /** Bytes of the file that were fetched or read so far. */
    public loadedBytes: number = 0;
    /** Called with each page as it arrives. */
    public readonly pageListeners: Set<(page: number) => void> = new Set();
    /**
     * Of a mesh that was opened: the bytes its pages may take, as arrays here and again in
     * the buffers of each device that draws it. Above that, pages nothing was drawn from
     * for a second are let go of, the longest unused first, and fetched again when a
     * camera needs them. What is being drawn stays, however much it is. Infinite by default.
     */
    public memoryBudget: number = Infinity;
    /** Bytes the pages that are there take as arrays. */
    public loadedMemory: number = 0;
    /** Pages that were let go of so far. */
    public releasedPages: number = 0;
    /** Milliseconds this thread spent unpacking pages so far (inflating them is the browser's, elsewhere). */
    public unpackMilliseconds: number = 0;

    /** Of a mesh that was opened: its pages, each with its own arrays; null where a page is not there. */
    private _store: (StoredPage | null)[] | null = null;
    private _vertexCount: number = 0;
    private _indexCount: number = 0;

    private _table: PageTable | null = null;
    private _quantization: ClusterQuantization | null = null;
    /** Of a mesh that is fetched on demand: how to read its file, and the start of it as it came with the header. */
    private _source: { read: ClusterRangeReader, first: Uint8Array | null, requestBytes: number, done: () => void } | null = null;
    private _wanted: Set<number> = new Set();
    private _loading: Promise<void> | null = null;

    public get clusterCount(): number {
        return this.clusters.length / CLUSTER_STRIDE;
    }

    public get vertexCount(): number {
        return this._store ? this._vertexCount : this.vertices.length / CLUSTER_VERTEX_STRIDE;
    }

    /** Materials the clusters refer to. */
    public get materialCount(): number {
        return this.materialNames.length;
    }

    /** Triangles of every level together. */
    public get storedTriangles(): number {
        return (this._store ? this._indexCount : this.indices.length) / 3;
    }

    /** Whether all of the mesh is there. */
    public get complete(): boolean {
        return this.loadedClusters === this.clusterCount;
    }

    /** How much of the mesh is there, from 0 to 1. */
    public get progress(): number {
        const all = this.storedTriangles * 3;
        return all ? this.loadedIndices / all : 1;
    }

    /** Pages of the file the mesh is read from; 0 for a mesh that was built. */
    public get pageCount(): number {
        return this._table?.count ?? 0;
    }

    /** Pages that are there. */
    public get loadedPages(): number {
        let n = 0;
        if (this._table) for (let p = 0; p < this._table.count; p++) if (this._table.state[p] === 2) n++;
        return n;
    }

    public isPageLoaded(page: number): boolean {
        return this._table?.state[page] === 2;
    }

    /** What page `page` holds. */
    public pageInfo(page: number): ClusterPageInfo | null {
        const t = this._table;
        if (!t || !(page >= 0 && page < t.count)) return null;
        return {
            clusterStart: t.clusterStart[page], clusterEnd: t.clusterStart[page + 1], indexStart: t.indexStart[page], indexEnd: t.indexStart[page + 1],
            vertexStart: t.vertexStart[page], vertexEnd: t.vertexStart[page + 1], byteStart: t.byteStart[page], bytes: t.byteStart[page + 1] - t.byteStart[page],
            needs: Array.from(t.deps.subarray(t.depStart[page], t.depStart[page + 1])), loaded: t.state[page] === 2,
        };
    }

    /**
     * The vertices and indices of a page that is there: those of the mesh that are its
     * own. The indices are numbers of vertices of the whole mesh, some of them of pages
     * this one needs ({@link vertexAt}). Page 0 of a mesh that was built is all of it.
     */
    public pageData(page: number): { vertices: Float32Array, indices: Uint32Array } | null {
        const t = this._table;
        if (!t) return page === 0 ? { vertices: this.vertices, indices: this.indices } : null;
        if (t.state[page] !== 2) return null;
        if (this._store) return this._store[page];
        return {
            vertices: this.vertices.subarray(t.vertexStart[page] * CLUSTER_VERTEX_STRIDE, t.vertexStart[page + 1] * CLUSTER_VERTEX_STRIDE),
            indices: this.indices.subarray(t.indexStart[page], t.indexStart[page + 1]),
        };
    }

    /** The number of the first vertex of a page. */
    public vertexStartOf(page: number): number {
        return this._table ? this._table.vertexStart[page] : 0;
    }

    /** The number of the first index of a page. */
    public indexStartOf(page: number): number {
        return this._table ? this._table.indexStart[page] : 0;
    }

    /** The page a vertex is in; 0 for a mesh that was built. */
    public pageOfVertex(vertex: number): number {
        const t = this._table;
        if (!t) return 0;
        let lo = 0, hi = t.count - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (t.vertexStart[mid] <= vertex) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    /** The array the last call of {@link vertexAt} found its vertex in. */
    public vertexArray: Float32Array = this.vertices;

    /**
     * Where a vertex is: its first float in {@link vertexArray}, which this sets. -1 when
     * its page is not there.
     */
    public vertexAt(vertex: number): number {
        if (!this._store) {
            this.vertexArray = this.vertices;
            return vertex * CLUSTER_VERTEX_STRIDE;
        }
        const page = this.pageOfVertex(vertex), stored = this._store[page];
        if (!stored) return -1;
        this.vertexArray = stored.vertices;
        return (vertex - this._table!.vertexStart[page]) * CLUSTER_VERTEX_STRIDE;
    }

    /** The vertex a corner of a cluster names: `index` counts as the first index of a cluster does. -1 when the page is not there. */
    public indexAt(index: number, page: number): number {
        if (!this._store) return this.indices[index];
        const stored = this._store[page];
        return stored ? stored.indices[index - this._table!.indexStart[page]] : -1;
    }

    /** The page a cluster is in; 0 for a mesh that was built. */
    public pageOfCluster(cluster: number): number {
        const t = this._table;
        if (!t) return 0;
        let lo = 0, hi = t.count - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (t.clusterStart[mid] <= cluster) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    /**
     * Whether a cluster is there, and is the finest of its piece that is: it has no finer
     * clusters, or their page has not arrived.
     */
    public isFinestLoaded(cluster: number): boolean {
        if (!this._table) return this.clusters[cluster * CLUSTER_STRIDE + 12] === 0;
        if (this._table.state[this.pageOfCluster(cluster)] !== 2) return false;
        const source = this.sourcePage![cluster];
        return source < 0 ? this.clusters[cluster * CLUSTER_STRIDE + 12] === 0 : this._table.state[source] !== 2;
    }

    /** @internal What was put into the arrays is all there is. */
    public setComplete(): void {
        this.loadedClusters = this.clusterCount;
        this.loadedIndices = this.indices.length;
        this.loadedVertices = this.vertexCount;
        this.version++;
    }

    /**
     * Put the triangles of each cluster in an order in which most continue from an edge
     * of one of the few before: a file is smaller for it ({@link serialize} names the
     * edge instead of two corners, and guesses the third from it). {@link ClusterBuilder}
     * does it. Call it before {@link orderVertices}.
     */
    public orderTriangles(): void {
        const indices = this.indices;
        const words = new Uint32Array(this.clusters.buffer, this.clusters.byteOffset, this.clusters.length);
        const owner = new Map<number, number>(), SIDE = 67108864;
        for (let c = 0; c < this.clusterCount; c++) {
            const first = words[c * CLUSTER_STRIDE + 14], count = words[c * CLUSTER_STRIDE + 15] & 0xffff;
            if (count < 3) continue;
            const old = indices.slice(first, first + count * 3);
            owner.clear();
            for (let t = 0; t < count; t++) for (let e = 0; e < 3; e++) owner.set(old[t * 3 + e] * SIDE + old[t * 3 + (e + 1) % 3], t);
            const done = new Uint8Array(count);
            // The edges a later triangle may continue from, the latest first; as the file keeps them.
            let recent: number[] = [];
            let lowest = 0;
            for (let emitted = 0; emitted < count; emitted++) {
                let pick = -1, shared = -1;
                for (let k = 0; k < recent.length && pick < 0; k += 2) {
                    const t = owner.get(recent[k + 1] * SIDE + recent[k]);
                    if (t !== undefined && !done[t]) { pick = t; shared = k; }
                }
                if (pick < 0) {
                    while (done[lowest]) lowest++;
                    pick = lowest;
                }
                done[pick] = 1;
                const v0 = old[pick * 3], v1 = old[pick * 3 + 1], v2 = old[pick * 3 + 2];
                indices[first + emitted * 3] = v0; indices[first + emitted * 3 + 1] = v1; indices[first + emitted * 3 + 2] = v2;
                if (shared < 0) recent.unshift(v2, v0, v1, v2, v0, v1);
                else {
                    // The two edges that are new, the shared one being b to a.
                    const a = recent[shared], b = recent[shared + 1], z = v0 + v1 + v2 - a - b;
                    recent.unshift(z, b, a, z);
                }
                if (recent.length > 32) recent.length = 32;
            }
        }
    }

    /**
     * Put the vertices in the order the clusters first use them, and drop those none
     * uses. {@link ClusterBuilder} does it; a mesh put together by hand needs it before
     * {@link serialize}.
     */
    public orderVertices(): void {
        const count = this.vertexCount, indices = this.indices;
        const place = new Int32Array(count).fill(-1);
        let next = 0, ordered = true;
        for (let i = 0; i < indices.length; i++) {
            const v = indices[i];
            if (place[v] < 0) {
                if (v !== next) ordered = false;
                place[v] = next++;
            }
        }
        if (ordered && next === count) return;
        const vertices = new Float32Array(next * CLUSTER_VERTEX_STRIDE);
        for (let v = 0; v < count; v++) {
            if (place[v] < 0) continue;
            const from = v * CLUSTER_VERTEX_STRIDE;
            vertices.set(this.vertices.subarray(from, from + CLUSTER_VERTEX_STRIDE), place[v] * CLUSTER_VERTEX_STRIDE);
        }
        for (let i = 0; i < indices.length; i++) indices[i] = place[indices[i]];
        this.vertices = vertices;
        if (this.loadedVertices > next) this.loadedVertices = next;
    }

    /**
     * The mesh as one block of bytes, to store as a file; read it back with
     * {@link ClusterMesh.parse}, {@link ClusterMesh.load}, {@link ClusterMesh.stream} or
     * {@link ClusterMesh.open}.
     *
     * Positions, normals and texture coordinates are rounded (see the options), and the
     * result is compressed: a server need not compress it again. The mesh itself is left
     * as it is.
     */
    public async serialize(options: ClusterSerializeOptions = {}): Promise<ArrayBuffer> {
        if (!this.complete) throw new Error('ClusterMesh.serialize: the mesh is not complete yet');
        if (this._store) throw new Error('ClusterMesh.serialize: a mesh that was opened keeps its pages apart; read the file with ClusterMesh.parse to write it again');
        const clamp = (value: number | undefined, fallback: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.floor(value ?? fallback)));
        const positionBits = clamp(options.positionBits, 16, 8, 24), normalBits = clamp(options.normalBits, 10, 6, 16), uvBits = clamp(options.uvBits, 14, 8, 16);
        const layout = this._layout(Math.max(1, Math.floor(options.firstPageTriangles ?? 4096)), Math.max(1, Math.floor(options.pageTriangles ?? 8192)));
        const clusterCount = this.clusterCount, pageCount = layout.pageEnd.length;

        // The clusters page by page, and the vertices in the order they then first use them:
        // those a page is the first to use are its own, and follow those of the pages before.
        const oldWords = new Uint32Array(this.clusters.buffer, this.clusters.byteOffset, this.clusters.length);
        const words = new Uint32Array(oldWords.length), indices = new Uint32Array(this.indices.length);
        const place = new Int32Array(this.vertexCount).fill(-1);
        const vertexEnd: number[] = [], indexEnd: number[] = [];
        let at = 0, vertexCount = 0;
        for (let c = 0, page = 0; c < clusterCount; c++) {
            const from = layout.order[c] * CLUSTER_STRIDE, o = c * CLUSTER_STRIDE;
            words.set(oldWords.subarray(from, from + CLUSTER_STRIDE), o);
            const first = oldWords[from + 14], count = (oldWords[from + 15] & 0xffff) * 3;
            words[o + 14] = at;
            for (let i = 0; i < count; i++) {
                const v = this.indices[first + i];
                if (place[v] < 0) place[v] = vertexCount++;
                indices[at++] = place[v];
            }
            while (page < pageCount && c + 1 === layout.pageEnd[page]) { vertexEnd.push(vertexCount); indexEnd.push(at); page++; }
        }
        const vertices = new Float32Array(vertexCount * CLUSTER_VERTEX_STRIDE);
        for (let v = 0; v < place.length; v++) {
            if (place[v] >= 0) vertices.set(this.vertices.subarray(v * CLUSTER_VERTEX_STRIDE, (v + 1) * CLUSTER_VERTEX_STRIDE), place[v] * CLUSTER_VERTEX_STRIDE);
        }

        const lo = [Infinity, Infinity, Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity, -Infinity, -Infinity];
        for (let v = 0; v < vertexCount; v++) {
            const o = v * CLUSTER_VERTEX_STRIDE;
            for (let k = 0; k < 5; k++) {
                const value = vertices[o + (k < 3 ? k : k + 3)];
                if (value < lo[k]) lo[k] = value;
                if (value > hi[k]) hi[k] = value;
            }
        }
        if (!vertexCount) { lo.fill(0); hi.fill(0); }
        const extent = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
        const quantization: ClusterQuantization = {
            positionBits, normalBits, uvBits,
            origin: lo.slice(0, 3),
            step: extent > 0 ? extent / (2 ** positionBits - 1) : 1,
            uvMin: lo.slice(3),
            uvStep: [3, 4].map(k => hi[k] > lo[k] ? (hi[k] - lo[k]) / (2 ** uvBits - 1) : 1),
        };

        const blobs: Uint8Array[] = [], directory: number[] = [];
        const owner = new Uint32Array(vertexCount);
        for (let p = 0; p < pageCount; p++) {
            const clusterStart = p ? layout.pageEnd[p - 1] : 0, clusterEnd = layout.pageEnd[p];
            const vertexStart = p ? vertexEnd[p - 1] : 0, indexStart = p ? indexEnd[p - 1] : 0;
            owner.fill(p, vertexStart, vertexEnd[p]);
            // What the page cannot do without: the pages with what replaces its clusters,
            // and those with vertices it uses.
            const needs = new Set<number>(layout.needs[p]);
            for (let i = indexStart; i < indexEnd[p]; i++) if (indices[i] < vertexStart) needs.add(owner[indices[i]]);
            const sources: number[] = [];
            for (let c = clusterStart; c < clusterEnd; c++) varint(sources, layout.source[c] > p ? layout.source[c] - p : 0);
            const packed = encodeClusterPage(words, indices, vertices, CLUSTER_STRIDE, clusterStart, clusterEnd, vertexStart, vertexEnd[p], quantization);
            const raw = new Uint8Array(4 + sources.length + packed.length);
            new DataView(raw.buffer).setUint32(0, sources.length, true);
            raw.set(sources, 4);
            raw.set(packed, 4 + sources.length);
            const blob = await deflate(raw);
            blobs.push(blob);
            varint(directory, clusterEnd - clusterStart);
            varint(directory, (indexEnd[p] - indexStart) / 3);
            varint(directory, vertexEnd[p] - vertexStart);
            varint(directory, blob.length);
            varint(directory, needs.size);
            for (const need of [...needs].sort((a, b) => b - a)) varint(directory, p - need);
        }
        const list = await deflate(Uint8Array.from(directory));

        const header: FileHeader = {
            vertices: vertexCount, indices: at, clusters: clusterCount,
            maxTriangles: this.maxTriangles, triangles: this.triangleCount, levels: this.levels,
            sphere: Array.from(this.sphere), lodSphere: Array.from(this.lodSphere), min: Array.from(this.min), max: Array.from(this.max),
            materials: this.materialNames, quantization, pages: pageCount, directory: list.length,
        };
        let json = new TextEncoder().encode(JSON.stringify(header));
        if (json.length % 4) {
            const padded = new Uint8Array(json.length + 4 - json.length % 4).fill(32);
            padded.set(json);
            json = padded;
        }
        let bytes = 12 + json.length + list.length;
        for (const blob of blobs) bytes += blob.length;
        const out = new Uint8Array(bytes);
        const head = new DataView(out.buffer);
        head.setUint32(0, MAGIC, true); head.setUint32(4, VERSION, true); head.setUint32(8, json.length, true);
        out.set(json, 12);
        out.set(list, 12 + json.length);
        at = 12 + json.length + list.length;
        for (const blob of blobs) { out.set(blob, at); at += blob.length; }
        return out.buffer;
    }

    /**
     * How a file is cut into pages. Clusters that are replaced together (they share the
     * sphere and the error of what replaces them) are a group, and stay together. The
     * first page takes the coarsest groups; the others take groups of one depth below
     * them that lie near each other.
     * @returns the clusters in the order of the file; where each page ends in it; for each
     * cluster, in that order, the page of the group it was made of, or -1; and for each
     * page the pages with the clusters that replace its own
     */
    private _layout(firstTriangles: number, pageTriangles: number): { order: Uint32Array, pageEnd: number[], source: Int32Array, needs: number[][] } {
        const n = this.clusterCount, f = this.clusters, u = new Uint32Array(f.buffer, f.byteOffset, f.length);
        const key = (sphere: number, error: number) => `${u[sphere]},${u[sphere + 1]},${u[sphere + 2]},${u[sphere + 3]},${u[error]}`;
        // Group 0: the clusters nothing replaces.
        const groupOf = new Map<string, number>([['', 0]]);
        const group = new Int32Array(n), members: number[][] = [[]], triangles: number[] = [0];
        for (let c = 0; c < n; c++) {
            const o = c * CLUSTER_STRIDE, k = f[o + 13] >= 1e29 ? '' : key(o + 8, o + 13);
            let g = groupOf.get(k);
            if (g === undefined) {
                g = members.length;
                groupOf.set(k, g);
                members.push([]);
                triangles.push(0);
            }
            group[c] = g;
            members[g].push(c);
            triangles[g] += u[o + 15] & 0xffff;
        }
        // A cluster was made of the group that is replaced at its own sphere and error;
        // that group cannot be drawn while the cluster is not there to take its place.
        const madeOf = new Int32Array(n).fill(-1);
        const needs: Set<number>[] = members.map(() => new Set());
        for (let c = 0; c < n; c++) {
            const o = c * CLUSTER_STRIDE, g = groupOf.get(key(o + 4, o + 12));
            if (g === undefined || g === group[c] || g === 0) continue;
            madeOf[c] = g;
            needs[g].add(group[c]);
        }
        // How many groups lie between a group and one that needs none.
        const depth = new Int32Array(members.length).fill(-1);
        const depthOf = (g: number): number => {
            if (depth[g] !== -1) return depth[g];
            depth[g] = -2;
            let d = 0;
            for (const need of needs[g]) {
                const above = depthOf(need);
                // A mesh no builder made, with groups that need each other: one of them goes without.
                if (above === -2) needs[g].delete(need); else d = Math.max(d, above + 1);
            }
            return depth[g] = d;
        };
        for (let g = 0; g < members.length; g++) depthOf(g);

        const errorOf = (g: number) => g === 0 ? Infinity : f[members[g][0] * CLUSTER_STRIDE + 13];
        const pageOf = new Int32Array(members.length).fill(-1);
        const pages: number[][] = [[0]];
        pageOf[0] = 0;
        let held = triangles[0];
        const rest = Array.from({ length: members.length - 1 }, (_, i) => i + 1).sort((a, b) => errorOf(b) - errorOf(a) || depth[a] - depth[b] || a - b);
        for (const g of rest) {
            let ready = held + triangles[g] <= firstTriangles;
            for (const need of needs[g]) ready &&= pageOf[need] === 0;
            if (!ready) break;
            pageOf[g] = 0;
            pages[0].push(g);
            held += triangles[g];
        }
        // The others by depth, and at one depth along a curve that keeps neighbours together.
        const spread = (v: number): number => {
            v = (v | (v << 16)) & 0x030000ff; v = (v | (v << 8)) & 0x0300f00f;
            v = (v | (v << 4)) & 0x030c30c3; v = (v | (v << 2)) & 0x09249249;
            return v;
        };
        const cell = (v: number, k: number) => this.max[k] > this.min[k] ? Math.max(0, Math.min(1023, Math.floor((v - this.min[k]) / (this.max[k] - this.min[k]) * 1024))) : 0;
        const code = new Float64Array(members.length);
        for (let g = 1; g < members.length; g++) {
            const o = members[g][0] * CLUSTER_STRIDE + 8;
            code[g] = (spread(cell(f[o], 0)) | (spread(cell(f[o + 1], 1)) << 1) | (spread(cell(f[o + 2], 2)) << 2)) >>> 0;
        }
        const later = rest.filter(g => pageOf[g] < 0).sort((a, b) => depth[a] - depth[b] || code[a] - code[b] || a - b);
        let last = -1;
        held = 0;
        for (const g of later) {
            if (last < 0 || depth[g] !== depth[last] || held + triangles[g] > pageTriangles) {
                pages.push([]);
                held = 0;
            }
            pageOf[g] = pages.length - 1;
            pages[pages.length - 1].push(g);
            held += triangles[g];
            last = g;
        }

        const order = new Uint32Array(n), source = new Int32Array(n), pageEnd: number[] = [], pageNeeds: number[][] = [];
        let at = 0;
        pages.forEach((groups, p) => {
            const needed = new Set<number>();
            for (const g of groups) {
                for (const need of needs[g]) if (pageOf[need] !== p) needed.add(pageOf[need]);
                for (const c of members[g]) {
                    source[at] = madeOf[c] >= 0 && pageOf[madeOf[c]] !== p ? pageOf[madeOf[c]] : -1;
                    order[at++] = c;
                }
            }
            pageEnd.push(at);
            pageNeeds.push([...needed]);
        });
        return { order, pageEnd, source, needs: pageNeeds };
    }

    /** Fetch a mesh written with {@link serialize}, all of it. */
    public static async load(url: string, init?: RequestInit): Promise<ClusterMesh> {
        const mesh = await ClusterMesh.stream(url, init);
        await mesh.whenComplete;
        return mesh;
    }

    /**
     * Fetch a mesh written with {@link serialize} and return it as soon as its coarsest
     * levels are there: enough to draw. The rest follows while it is drawn, finer level by
     * finer level; {@link whenComplete} tells when it is all there, {@link progress} how far it is.
     */
    public static async stream(url: string, init?: RequestInit): Promise<ClusterMesh> {
        const response = await fetch(url, init);
        if (!response.ok) throw new Error(`ClusterMesh: ${url} answered ${response.status}`);
        if (!response.body) return ClusterMesh.parse(await response.arrayBuffer());
        return ClusterMesh.fromStream(response.body);
    }

    /**
     * Open a mesh written with {@link serialize} and fetch of it what is needed: the
     * coarsest levels now, and of the finer ones the pieces a {@link ClusterRenderer}
     * draws closer than what is there allows. A mesh nobody comes close to stays a small
     * download, and of a large one only what the camera passes is fetched. The server has
     * to answer requests for a range (`Range: bytes=…`); from one that does not the whole
     * file arrives with the first request.
     * @param source the address of the file, or a function that reads a stretch of it
     * @param options `init` for the requests; `requestBytes`, up to which pages that
     * follow each other in the file are asked for in one request (262 144 by default)
     */
    public static async open(source: string | ClusterRangeReader, options: { init?: RequestInit, requestBytes?: number } = {}): Promise<ClusterMesh> {
        const read = typeof source === 'string' ? rangesOf(source, options.init) : source;
        let bytes = await read(0, FIRST_REQUEST);
        const need = async (length: number) => {
            if (bytes.length < length) {
                const rest = await read(bytes.length, length), joined = new Uint8Array(bytes.length + rest.length);
                joined.set(bytes); joined.set(rest, bytes.length);
                bytes = joined;
            }
            if (bytes.length < length) throw new Error(bytes.length < 12 ? 'ClusterMesh: not a cluster mesh' : 'ClusterMesh: the data is cut short');
        };
        await need(12);
        const listAt = 12 + new DataView(bytes.buffer, bytes.byteOffset, 12).getUint32(8, true);
        if (new DataView(bytes.buffer, bytes.byteOffset, 12).getUint32(0, true) !== MAGIC) throw new Error('ClusterMesh: not a cluster mesh');
        await need(listAt);
        const { mesh, header } = ClusterMesh._begin(new DataView(bytes.buffer, bytes.byteOffset, 12), bytes.subarray(12, listAt), true);
        await need(listAt + header.directory);
        await mesh._setPages(header, bytes.subarray(listAt, listAt + header.directory), listAt + header.directory);
        mesh.onDemand = true;
        mesh.loadedBytes = bytes.length;
        let done: () => void = () => { };
        mesh.whenComplete = new Promise<void>(resolve => done = resolve);
        mesh._source = { read, first: bytes, requestBytes: options.requestBytes ?? REQUEST_BYTES, done };
        if (!mesh.pageCount) done();
        mesh.requestPages([0]);
        await mesh._loading;
        if (mesh.loadError) throw mesh.loadError;
        return mesh;
    }

    /**
     * Ask a mesh that is fetched on demand for pages, and for those they need. Nothing
     * for pages that are there or on their way. A {@link ClusterRenderer} calls it with
     * the pages of what it wants to draw finer.
     */
    public requestPages(pages: ArrayLike<number>): void {
        const t = this._table;
        if (!t || !this._source) return;
        const stack = Array.from(pages);
        let asked = false;
        while (stack.length) {
            const p = stack.pop()!;
            if (!(p >= 0 && p < t.count) || t.state[p]) continue;
            this._ask(p, true);
            this._wanted.add(p);
            asked = true;
            for (let i = t.depStart[p]; i < t.depStart[p + 1]; i++) stack.push(t.deps[i]);
        }
        if (asked) this._pump();
    }

    /**
     * Ask a mesh that is fetched on demand for the next pages of its file, whatever they
     * hold: about a request's worth.
     * @returns whether there is, or now will be, more on its way
     */
    public requestMore(): boolean {
        const t = this._table;
        if (!t || !this._source || this.complete) return false;
        const pages: number[] = [];
        for (let p = 0, bytes = 0; p < t.count && (!pages.length || bytes < this._source.requestBytes); p++) {
            if (t.state[p]) continue;
            pages.push(p);
            bytes += t.byteStart[p + 1] - t.byteStart[p];
        }
        this.requestPages(pages);
        return true;
    }

    /** Fetch all of a mesh that is fetched on demand. */
    public async loadAll(): Promise<void> {
        while (this.requestMore()) {
            await this._loading;
            if (this.loadError) throw this.loadError;
        }
    }

    /** Settles when the pages asked for so far are there, or their request failed ({@link loadError}). */
    public async whenIdle(): Promise<void> {
        while (this._loading) await this._loading;
    }

    /** A page goes from not there to asked for, or back: the pages it needs are told. */
    private _ask(page: number, asked: boolean): void {
        const t = this._table!;
        t.state[page] = asked ? 1 : 0;
        for (let i = t.depStart[page]; i < t.depStart[page + 1]; i++) t.dependents[t.deps[i]] += asked ? 1 : -1;
    }

    /**
     * Tell a mesh that was opened which pages were drawn from just now; a
     * {@link ClusterRenderer} does. The others grow old, and go first when the mesh takes
     * more than its {@link memoryBudget}.
     */
    public touchPages(pages: ArrayLike<number>): void {
        const t = this._table;
        if (!t) return;
        const now = performance.now();
        for (let i = 0; i < pages.length; i++) if (pages[i] < t.count) t.used[pages[i]] = now;
        this._fit();
    }

    /**
     * Let go of pages of a mesh that was opened. A page stays while another that is
     * there, or on its way, needs it; the first page always stays.
     * @returns how many went
     */
    public releasePages(pages: ArrayLike<number>): number {
        const t = this._table, store = this._store;
        if (!t || !store) return 0;
        let gone = 0;
        for (let i = 0; i < pages.length; i++) {
            const p = pages[i], stored = store[p];
            if (!(p > 0 && p < t.count) || t.state[p] !== 2 || t.dependents[p] || !stored) continue;
            store[p] = null;
            this._ask(p, false);
            this.loadedMemory -= stored.vertices.byteLength + stored.indices.byteLength + stored.rounded.byteLength;
            this.loadedVertices -= stored.vertices.length / CLUSTER_VERTEX_STRIDE;
            this.loadedIndices -= stored.indices.length;
            this.loadedClusters -= t.clusterStart[p + 1] - t.clusterStart[p];
            gone++;
        }
        if (gone) {
            this.releasedPages += gone;
            this.version++;
        }
        return gone;
    }

    /** Let go of the pages that were not drawn from for the longest, while the mesh takes more than its budget. */
    private _fit(): void {
        const t = this._table;
        if (!t || !this._store || this.loadedMemory <= this.memoryBudget) return;
        const old = performance.now() - 1000;
        // A page that goes may free the pages it needed: round after round.
        for (let round = 0; round < 64 && this.loadedMemory > this.memoryBudget; round++) {
            const idle: number[] = [];
            for (let p = 1; p < t.count; p++) if (t.state[p] === 2 && !t.dependents[p] && t.used[p] < old) idle.push(p);
            if (!idle.length) break;
            idle.sort((a, b) => t.used[a] - t.used[b]);
            for (const p of idle) {
                if (this.loadedMemory <= this.memoryBudget) break;
                this.releasePages([p]);
            }
        }
    }

    private _pump(): void {
        this._loading ??= this._fetchWanted().then(() => { this.loadError = null; }, error => { this.loadError = error; }).then(() => {
            this._loading = null;
            if (this._wanted.size) this._pump();
        });
    }

    /** Fetch the pages that are asked for: those that follow each other in one request, a few requests at a time. */
    private async _fetchWanted(): Promise<void> {
        const t = this._table!, source = this._source!;
        // With the pages they need, should a request before this one have failed for those.
        const stack = Array.from(this._wanted);
        this._wanted.clear();
        const pages: number[] = [];
        while (stack.length) {
            const p = stack.pop()!;
            pages.push(p);
            for (let i = t.depStart[p]; i < t.depStart[p + 1]; i++) {
                if (t.state[t.deps[i]]) continue;
                this._ask(t.deps[i], true);
                stack.push(t.deps[i]);
            }
        }
        // In the order of the file: a page follows the pages it needs.
        pages.sort((a, b) => a - b);
        try {
            const runs: { from: number, to: number }[] = [];
            for (const p of pages) {
                const last = runs[runs.length - 1];
                if (last && last.to === p && t.byteStart[p + 1] - t.byteStart[last.from] <= source.requestBytes) last.to = p + 1;
                else runs.push({ from: p, to: p + 1 });
            }
            for (let i = 0; i < runs.length; i += REQUESTS) {
                const batch = runs.slice(i, i + REQUESTS);
                const data = await Promise.all(batch.map(async run => {
                    const from = t.byteStart[run.from], to = t.byteStart[run.to];
                    if (source.first && to <= source.first.length) return source.first.subarray(from, to);
                    const bytes = await source.read(from, to);
                    if (bytes.length < to - from) throw new Error('ClusterMesh: the data is cut short');
                    this.loadedBytes += to - from;
                    return bytes;
                }));
                for (let k = 0; k < batch.length; k++) {
                    const start = t.byteStart[batch[k].from];
                    for (let p = batch[k].from; p < batch[k].to; p++) await this._readPage(p, data[k].subarray(t.byteStart[p] - start, t.byteStart[p + 1] - start));
                }
            }
        } catch (error) {
            for (const p of pages) if (t.state[p] === 1) this._ask(p, false);
            throw error;
        }
    }

    /** As {@link stream}, for bytes that arrive some other way than by a request. */
    public static fromStream(stream: ReadableStream<Uint8Array>): Promise<ClusterMesh> {
        return ClusterMesh._read(new ByteSource(stream.getReader()));
    }

    /** A mesh from the bytes {@link serialize} wrote. */
    public static async parse(data: ArrayBuffer | Uint8Array): Promise<ClusterMesh> {
        const mesh = await ClusterMesh._read(new ByteSource(null, data instanceof Uint8Array ? data : new Uint8Array(data)));
        await mesh.whenComplete;
        return mesh;
    }

    /** A file from its start to its end: the first page, and the others while the mesh is in use. */
    private static async _read(source: ByteSource): Promise<ClusterMesh> {
        let head: DataView;
        try {
            const bytes = await source.read(12);
            head = new DataView(bytes.buffer, bytes.byteOffset, 12);
        } catch (e) {
            throw new Error('ClusterMesh: not a cluster mesh');
        }
        if (head.getUint32(0, true) !== MAGIC) throw new Error('ClusterMesh: not a cluster mesh');
        const jsonBytes = head.getUint32(8, true);
        const { mesh, header } = ClusterMesh._begin(head, await source.read(jsonBytes), false);
        await mesh._setPages(header, await source.read(header.directory), 12 + jsonBytes + header.directory);
        const t = mesh._table!;
        mesh.loadedBytes = t.byteStart[0];
        const page = async (p: number) => {
            const bytes = await source.read(t.byteStart[p + 1] - t.byteStart[p]);
            mesh.loadedBytes += bytes.length;
            mesh._ask(p, true);
            await mesh._readPage(p, bytes);
        };
        if (t.count) await page(0);
        const rest = (async () => {
            for (let p = 1; p < t.count; p++) await page(p);
            if (!mesh.complete) throw new Error('ClusterMesh: the file holds less than its header says');
        })();
        // Whoever waits for it hears of a failure; nobody has to.
        rest.catch(() => { });
        mesh.whenComplete = rest;
        return mesh;
    }

    /** A mesh as large as the header of a file says, with nothing in it yet. */
    private static _begin(head: DataView, json: Uint8Array, apart: boolean): { mesh: ClusterMesh, header: FileHeader } {
        if (head.getUint32(0, true) !== MAGIC) throw new Error('ClusterMesh: not a cluster mesh');
        const version = head.getUint32(4, true);
        if (version !== VERSION) throw new Error(`ClusterMesh: version ${version}, this build reads version ${VERSION}`);
        const header: FileHeader = JSON.parse(new TextDecoder().decode(json));
        const mesh = new ClusterMesh();
        if (apart) {
            mesh._store = Array.from({ length: header.pages }, () => null);
            mesh._vertexCount = header.vertices;
            mesh._indexCount = header.indices;
        } else {
            mesh.vertices = new Float32Array(header.vertices * CLUSTER_VERTEX_STRIDE);
            mesh.indices = new Uint32Array(header.indices);
        }
        mesh.clusters = new Float32Array(header.clusters * CLUSTER_STRIDE);
        mesh.sourcePage = new Int32Array(header.clusters).fill(-1);
        mesh.maxTriangles = header.maxTriangles; mesh.triangleCount = header.triangles; mesh.levels = header.levels;
        mesh.sphere.set(header.sphere); mesh.lodSphere.set(header.lodSphere); mesh.min.set(header.min); mesh.max.set(header.max);
        mesh.materialNames = header.materials?.length ? header.materials : [''];
        mesh._quantization = header.quantization;
        return { mesh, header };
    }

    /** The list of the pages of a file, as it follows the header; `at` is where the first page starts. */
    private async _setPages(header: FileHeader, packed: Uint8Array, at: number): Promise<void> {
        const list = await inflate(packed), count = header.pages;
        let from = 0;
        const next = (): number => {
            let value = 0, scale = 1;
            for (; ;) {
                if (from >= list.length) throw new Error('ClusterMesh: the list of pages is cut short');
                const b = list[from++];
                value += (b & 127) * scale;
                if (b < 128) return value;
                scale *= 128;
            }
        };
        const t: PageTable = {
            count, clusterStart: new Uint32Array(count + 1), indexStart: new Uint32Array(count + 1), vertexStart: new Uint32Array(count + 1),
            byteStart: new Float64Array(count + 1), depStart: new Uint32Array(count + 1), deps: new Uint32Array(0), state: new Uint8Array(count),
            dependents: new Uint32Array(count), used: new Float64Array(count),
        };
        const deps: number[] = [];
        t.byteStart[0] = at;
        for (let p = 0; p < count; p++) {
            t.clusterStart[p + 1] = t.clusterStart[p] + next();
            t.indexStart[p + 1] = t.indexStart[p] + next() * 3;
            t.vertexStart[p + 1] = t.vertexStart[p] + next();
            t.byteStart[p + 1] = t.byteStart[p] + next();
            for (let n = next(); n > 0; n--) {
                const need = p - next();
                if (!(need >= 0 && need < p)) throw new Error('ClusterMesh: a page needs one that does not come before it');
                deps.push(need);
            }
            t.depStart[p + 1] = deps.length;
        }
        if (t.clusterStart[count] !== header.clusters || t.indexStart[count] !== header.indices || t.vertexStart[count] !== header.vertices) {
            throw new Error('ClusterMesh: the pages do not hold what the header says');
        }
        t.deps = Uint32Array.from(deps);
        this._table = t;
    }

    /** Unpack page `page` into the arrays. */
    private async _readPage(page: number, packed: Uint8Array): Promise<void> {
        const t = this._table!, q = this._quantization!;
        if (t.state[page] === 2) return;
        for (let i = t.depStart[page]; i < t.depStart[page + 1]; i++) {
            if (t.state[t.deps[i]] !== 2) throw new Error('ClusterMesh: a page arrived before one it needs');
        }
        const raw = await inflate(packed);
        if (raw.length < 4) throw new Error('ClusterMesh: a page is cut short');
        const sourceBytes = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, true);
        if (raw.length < 4 + sourceBytes) throw new Error('ClusterMesh: a page is cut short');
        const clusterStart = t.clusterStart[page], clusterCount = t.clusterStart[page + 1] - clusterStart;
        const indexStart = t.indexStart[page], vertexStart = t.vertexStart[page];
        const began = performance.now();
        const store = this._store;
        if (!store) this._rounded ??= new Int32Array(this.vertexCount * 5);
        const flat = this._rounded;
        const data = decodeClusterPage(raw.subarray(4 + sourceBytes), CLUSTER_STRIDE, clusterCount, t.indexStart[page + 1] - indexStart,
            vertexStart, t.vertexStart[page + 1] - vertexStart, q, (vertex, out, at) => {
                if (flat) {
                    for (let k = 0; k < 5; k++) out[at + k] = flat[vertex * 5 + k];
                    return;
                }
                const from = this.pageOfVertex(vertex), stored = store![from];
                if (!stored) throw new Error('ClusterMesh: a page names a vertex of a page that is not there');
                const o = (vertex - t.vertexStart[from]) * 5;
                for (let k = 0; k < 5; k++) out[at + k] = stored.rounded[o + k];
            });
        // Rounding moved the corners by up to half a step on each axis.
        const slack = q.step * 0.87;
        const floats = new Float32Array(data.clusters.buffer);
        let first = indexStart, at = 4;
        for (let c = 0; c < clusterCount; c++) {
            const o = c * CLUSTER_STRIDE;
            floats[o + 3] += slack;
            data.clusters[o + 14] = first;
            first += (data.clusters[o + 15] & 0xffff) * 3;
            // How many pages on the clusters it was made of are; 0 for none.
            let ahead = 0, scale = 1;
            for (; ;) {
                if (at >= 4 + sourceBytes) throw new Error('ClusterMesh: a page is cut short');
                const b = raw[at++];
                ahead += (b & 127) * scale;
                if (b < 128) break;
                scale *= 128;
            }
            if (page + ahead >= t.count) throw new Error('ClusterMesh: a page names one that is not there');
            this.sourcePage![clusterStart + c] = ahead ? page + ahead : -1;
        }
        this.clusters.set(floats, clusterStart * CLUSTER_STRIDE);
        if (store) {
            store[page] = { vertices: data.vertices, indices: data.indices, rounded: data.rounded };
            this.loadedMemory += data.vertices.byteLength + data.indices.byteLength + data.rounded.byteLength;
        } else {
            this.indices.set(data.indices, indexStart);
            this.vertices.set(data.vertices, vertexStart * CLUSTER_VERTEX_STRIDE);
            flat!.set(data.rounded, vertexStart * 5);
        }
        // Last, and together: a renderer may look between two pages, never inside one.
        t.state[page] = 2;
        t.used[page] = performance.now();
        this.unpackMilliseconds += t.used[page] - began;
        this.loadedVertices += data.vertices.length / CLUSTER_VERTEX_STRIDE;
        this.loadedIndices += data.indices.length;
        this.loadedClusters += clusterCount;
        this.version++;
        if (this.complete) {
            this._rounded = null;
            this._source?.done();
        }
        for (const listener of this.pageListeners) listener(page);
        this._fit();
    }

    /** Of a mesh that keeps its vertices in one array: they as whole numbers, as the file has them, while it is read. A page is guessed from those before it. */
    private _rounded: Int32Array | null = null;
}

function varint(out: number[], value: number): void {
    while (value >= 128) {
        out.push((value & 127) | 128);
        value = Math.floor(value / 128);
    }
    out.push(value);
}
