import { ClusterQuantization, decodeClusterPage, deflate, encodeClusterPage, inflate } from './ClusterCodec';

/** Floats per vertex of {@link ClusterMesh.vertices}: position, normal, uv. */
export const CLUSTER_VERTEX_STRIDE = 8;
/** 32-bit words per cluster of {@link ClusterMesh.clusters}. */
export const CLUSTER_STRIDE = 16;

const MAGIC = 0x4d4c434f; // "OCLM"
const VERSION = 3;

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
    /** Triangles of the largest pages; each page until then holds twice the one before. Default 65536. */
    pageTriangles?: number;
}

interface PageInfo {
    clusters: number;
    indices: number;
    vertices: number;
    bytes: number;
    /** The least replacement error among the clusters up to the end of this page. */
    error: number;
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
    pages: PageInfo[];
}

/**
 * Reads a stretch of a file for {@link ClusterMesh.open}: the bytes from `from` up to,
 * not including, `to`; fewer where the file ends before `to`.
 */
export type ClusterRangeReader = (from: number, to: number) => Promise<Uint8Array>;

/** Bytes asked for at first: enough for the header and the first page of most files. */
const FIRST_REQUEST = 65536;
/** Pages are asked for together until they come to this many bytes. */
const REQUEST_BYTES = 262144;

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
 * them. The clusters are ordered from the coarsest to the finest, and the vertices in the
 * order the clusters first use them, so any leading part of the three arrays is a mesh
 * of its own: the same surface with less detail. A file is read and drawn that way, a
 * page at a time ({@link ClusterMesh.stream}).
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
 * replacement is not. Clusters are ordered by the error of their replacement, largest first.
 */
export class ClusterMesh {
    public vertices: Float32Array = new Float32Array(0);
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

    /** Clusters that are there to draw: all of them, or fewer while a file is still arriving. */
    public loadedClusters: number = 0;
    /** Indices that are there, of {@link indices}. */
    public loadedIndices: number = 0;
    /** Vertices that are there, of {@link vertices}. */
    public loadedVertices: number = 0;
    /**
     * Clusters with an error below this are the finest that are there so far, and are
     * drawn however close the camera is. Zero when the mesh is complete.
     */
    public loadedError: number = 0;
    /**
     * Settles when the whole mesh is there; rejects when the file it is read from breaks
     * off. The mesh keeps, and draws, what had arrived.
     */
    public whenComplete: Promise<void> = Promise.resolve();
    /**
     * Whether the finer levels are fetched only when asked for ({@link ClusterMesh.open}):
     * by a renderer that draws the mesh closer than what is there allows, or by {@link loadAll}.
     */
    public onDemand: boolean = false;
    /** Why the last request of a mesh that is fetched on demand failed; the next one tries again. */
    public loadError: Error | null = null;

    private _pages: { header: FileHeader, read: ClusterRangeReader, next: number, at: number, first: Uint8Array | null, done: () => void, requestBytes: number } | null = null;
    private _loading: Promise<void> | null = null;

    public get clusterCount(): number {
        return this.clusters.length / CLUSTER_STRIDE;
    }

    public get vertexCount(): number {
        return this.vertices.length / CLUSTER_VERTEX_STRIDE;
    }

    /** Materials the clusters refer to. */
    public get materialCount(): number {
        return this.materialNames.length;
    }

    /** Triangles of every level together. */
    public get storedTriangles(): number {
        return this.indices.length / 3;
    }

    /** Whether all of the mesh is there. */
    public get complete(): boolean {
        return this.loadedClusters === this.clusterCount;
    }

    /** How much of the mesh is there, from 0 to 1. */
    public get progress(): number {
        return this.indices.length ? this.loadedIndices / this.indices.length : 1;
    }

    /** @internal What was put into the arrays is all there is. */
    public setComplete(): void {
        this.loadedClusters = this.clusterCount;
        this.loadedIndices = this.indices.length;
        this.loadedVertices = this.vertexCount;
        this.loadedError = 0;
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
     * {@link ClusterMesh.parse}, {@link ClusterMesh.load} or {@link ClusterMesh.stream}.
     *
     * Positions, normals and texture coordinates are rounded (see the options), and the
     * result is compressed: a server need not compress it again.
     */
    public async serialize(options: ClusterSerializeOptions = {}): Promise<ArrayBuffer> {
        if (!this.complete) throw new Error('ClusterMesh.serialize: the mesh is not complete yet');
        this.orderVertices();
        const clamp = (value: number | undefined, fallback: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.floor(value ?? fallback)));
        const positionBits = clamp(options.positionBits, 16, 8, 24), normalBits = clamp(options.normalBits, 10, 6, 16), uvBits = clamp(options.uvBits, 14, 8, 16);
        const vertices = this.vertices, vertexCount = this.vertexCount;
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

        const words = new Uint32Array(this.clusters.buffer, this.clusters.byteOffset, this.clusters.length);
        const clusterCount = this.clusterCount;
        const largest = Math.max(1, Math.floor(options.pageTriangles ?? 65536));
        let target = Math.min(largest, Math.max(1, Math.floor(options.firstPageTriangles ?? 4096)));
        const pages: PageInfo[] = [], blobs: Uint8Array[] = [];
        let clusterStart = 0, vertexStart = 0, top = -1, triangles = 0, indexCount = 0;
        for (let c = 0; c < clusterCount; c++) {
            const o = c * CLUSTER_STRIDE, count = (words[o + 15] & 0xffff) * 3;
            for (let i = 0; i < count; i++) if (this.indices[words[o + 14] + i] > top) top = this.indices[words[o + 14] + i];
            triangles += count / 3;
            indexCount += count;
            // A page ends where the replacement error steps down: clusters that share a
            // replacement are drawn together or not at all, so they arrive together.
            const last = c === clusterCount - 1;
            if (!last && (triangles < target || !(this.clusters[o + CLUSTER_STRIDE + 13] < this.clusters[o + 13]))) continue;
            const raw = encodeClusterPage(words, this.indices, vertices, CLUSTER_STRIDE, clusterStart, c + 1, vertexStart, top + 1, quantization);
            const packed = await deflate(raw);
            blobs.push(packed);
            pages.push({ clusters: c + 1 - clusterStart, indices: indexCount, vertices: top + 1 - vertexStart, bytes: packed.length, error: last ? 0 : this.clusters[o + 13] });
            clusterStart = c + 1; vertexStart = top + 1; triangles = 0; indexCount = 0;
            target = Math.min(largest, target * 2);
        }

        const header: FileHeader = {
            vertices: vertexCount, indices: this.indices.length, clusters: clusterCount,
            maxTriangles: this.maxTriangles, triangles: this.triangleCount, levels: this.levels,
            sphere: Array.from(this.sphere), lodSphere: Array.from(this.lodSphere), min: Array.from(this.min), max: Array.from(this.max),
            materials: this.materialNames, quantization, pages,
        };
        let json = new TextEncoder().encode(JSON.stringify(header));
        if (json.length % 4) {
            const padded = new Uint8Array(json.length + 4 - json.length % 4).fill(32);
            padded.set(json);
            json = padded;
        }
        let bytes = 12 + json.length;
        for (const blob of blobs) bytes += blob.length;
        const out = new Uint8Array(bytes);
        const head = new DataView(out.buffer);
        head.setUint32(0, MAGIC, true); head.setUint32(4, VERSION, true); head.setUint32(8, json.length, true);
        out.set(json, 12);
        let at = 12 + json.length;
        for (const blob of blobs) { out.set(blob, at); at += blob.length; }
        return out.buffer;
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
     * coarsest levels now, and finer ones when a {@link ClusterRenderer} draws the mesh
     * closer than what is there allows. A mesh nobody comes close to stays a small
     * download. The server has to answer requests for a range (`Range: bytes=…`); from
     * one that does not the whole file arrives with the first request.
     *
     * The levels arrive in order, each for the whole mesh: coming close to one part of a
     * large model fetches that level for all of it.
     * @param source the address of the file, or a function that reads a stretch of it
     * @param options `init` for the requests; `requestBytes`, up to which pages are asked
     * for together (262 144 by default)
     */
    public static async open(source: string | ClusterRangeReader, options: { init?: RequestInit, requestBytes?: number } = {}): Promise<ClusterMesh> {
        const read = typeof source === 'string' ? rangesOf(source, options.init) : source;
        let bytes = await read(0, FIRST_REQUEST);
        if (bytes.length < 12) throw new Error('ClusterMesh: not a cluster mesh');
        const length = 12 + new DataView(bytes.buffer, bytes.byteOffset, 12).getUint32(8, true);
        if (bytes.length < length) {
            const rest = await read(bytes.length, length), joined = new Uint8Array(bytes.length + rest.length);
            joined.set(bytes); joined.set(rest, bytes.length);
            bytes = joined;
        }
        const { mesh, header } = ClusterMesh._begin(new DataView(bytes.buffer, bytes.byteOffset, 12), bytes.subarray(12, length));
        mesh.onDemand = true;
        let done: () => void = () => { };
        mesh.whenComplete = new Promise<void>(resolve => done = resolve);
        mesh._pages = { header, read, next: 0, at: length, first: bytes, done, requestBytes: options.requestBytes ?? REQUEST_BYTES };
        await mesh._more(1);
        return mesh;
    }

    /**
     * Ask a mesh that is fetched on demand for its next finer levels; nothing when a
     * request is on its way or all is there. A {@link ClusterRenderer} calls it.
     * @returns whether there is, or now will be, more on its way
     */
    public requestMore(): boolean {
        if (!this._pages || this.complete) return false;
        this._loading ??= this._more(Infinity).then(() => { this.loadError = null; }, error => { this.loadError = error; }).then(() => { this._loading = null; });
        return true;
    }

    /** Fetch all of a mesh that is fetched on demand. */
    public async loadAll(): Promise<void> {
        while (this.requestMore()) {
            await this._loading;
            if (this.loadError) throw this.loadError;
        }
    }

    /** Fetch the next pages: at most `most` of them, and no more than a request's worth. */
    private async _more(most: number): Promise<void> {
        const state = this._pages!, pages = state.header.pages;
        let until = state.next, bytes = 0;
        while (until < pages.length && until - state.next < most && (until === state.next || bytes + pages[until].bytes <= state.requestBytes)) bytes += pages[until++].bytes;
        const first = state.first;
        state.first = null;
        const data = first && first.length >= state.at + bytes ? first.subarray(state.at, state.at + bytes) : await state.read(state.at, state.at + bytes);
        if (data.length < bytes) throw new Error('ClusterMesh: the data is cut short');
        const source = new ByteSource(null, data);
        for (; state.next < until; state.next++) {
            await this._readPage(source, state.header, pages[state.next]);
            state.at += pages[state.next].bytes;
        }
        if (state.next === pages.length) {
            if (!this.complete) throw new Error('ClusterMesh: the file holds less than its header says');
            state.done();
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

    private static async _read(source: ByteSource): Promise<ClusterMesh> {
        let head: DataView;
        try {
            const bytes = await source.read(12);
            head = new DataView(bytes.buffer, bytes.byteOffset, 12);
        } catch (e) {
            throw new Error('ClusterMesh: not a cluster mesh');
        }
        if (head.getUint32(0, true) !== MAGIC) throw new Error('ClusterMesh: not a cluster mesh');
        const { mesh, header } = ClusterMesh._begin(head, await source.read(head.getUint32(8, true)));
        const pages = header.pages;
        if (pages.length) await mesh._readPage(source, header, pages[0]);
        const rest = (async () => {
            for (let p = 1; p < pages.length; p++) await mesh._readPage(source, header, pages[p]);
            if (!mesh.complete) throw new Error('ClusterMesh: the file holds less than its header says');
        })();
        // Whoever waits for it hears of a failure; nobody has to.
        rest.catch(() => { });
        mesh.whenComplete = rest;
        return mesh;
    }

    /** A mesh as large as the header of a file says, with nothing in it yet. */
    private static _begin(head: DataView, json: Uint8Array): { mesh: ClusterMesh, header: FileHeader } {
        if (head.getUint32(0, true) !== MAGIC) throw new Error('ClusterMesh: not a cluster mesh');
        const version = head.getUint32(4, true);
        if (version !== VERSION) throw new Error(`ClusterMesh: version ${version}, this build reads version ${VERSION}`);
        const header: FileHeader = JSON.parse(new TextDecoder().decode(json));
        header.pages ??= [];
        const mesh = new ClusterMesh();
        mesh.vertices = new Float32Array(header.vertices * CLUSTER_VERTEX_STRIDE);
        mesh.indices = new Uint32Array(header.indices);
        mesh.clusters = new Float32Array(header.clusters * CLUSTER_STRIDE);
        mesh.maxTriangles = header.maxTriangles; mesh.triangleCount = header.triangles; mesh.levels = header.levels;
        mesh.sphere.set(header.sphere); mesh.lodSphere.set(header.lodSphere); mesh.min.set(header.min); mesh.max.set(header.max);
        mesh.materialNames = header.materials?.length ? header.materials : [''];
        return { mesh, header };
    }

    private async _readPage(source: ByteSource, header: FileHeader, page: PageInfo): Promise<void> {
        const q = header.quantization;
        const raw = await inflate(await source.read(page.bytes));
        if (this.loadedClusters + page.clusters > this.clusterCount || this.loadedIndices + page.indices > this.indices.length
            || this.loadedVertices + page.vertices > this.vertexCount) throw new Error('ClusterMesh: a page holds more than the header says');
        this._rounded ??= new Int32Array(this.vertexCount * 5);
        const data = decodeClusterPage(raw, CLUSTER_STRIDE, page.clusters, page.indices, this.loadedVertices, page.vertices, q, this._rounded);
        // Rounding moved the corners by up to half a step on each axis.
        const slack = q.step * 0.87;
        const floats = new Float32Array(data.clusters.buffer);
        let first = this.loadedIndices;
        for (let c = 0; c < page.clusters; c++) {
            const o = c * CLUSTER_STRIDE;
            floats[o + 3] += slack;
            data.clusters[o + 14] = first;
            first += (data.clusters[o + 15] & 0xffff) * 3;
        }
        this.clusters.set(floats, this.loadedClusters * CLUSTER_STRIDE);
        this.indices.set(data.indices, this.loadedIndices);
        this.vertices.set(data.vertices, this.loadedVertices * CLUSTER_VERTEX_STRIDE);
        // Last, and together: a renderer may look between two pages, never inside one.
        this.loadedVertices += page.vertices;
        this.loadedIndices += page.indices;
        this.loadedClusters += page.clusters;
        this.loadedError = this.complete ? 0 : page.error;
        if (this.complete) this._rounded = null;
    }

    /** The vertices as whole numbers, as the file has them, while it is read: later pages are guessed from earlier ones. */
    private _rounded: Int32Array | null = null;
}
