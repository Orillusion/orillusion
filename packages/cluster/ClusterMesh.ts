/** Floats per vertex of {@link ClusterMesh.vertices}: position, normal, uv. */
export const CLUSTER_VERTEX_STRIDE = 8;
/** 32-bit words per cluster of {@link ClusterMesh.clusters}. */
export const CLUSTER_STRIDE = 16;

const MAGIC = 0x4d4c434f; // "OCLM"
const VERSION = 1;

/**
 * A mesh cut into clusters of triangles, with coarser clusters of the same surface above
 * them: the levels of detail of a model, in pieces small enough to mix. Made by
 * {@link ClusterBuilder}, drawn by {@link ClusterRenderer}.
 *
 * Every level indexes the vertices of the original mesh; a coarser level uses fewer of them.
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
 * | 15 | number of triangles (u32) |
 *
 * It is drawn where its own error is small enough on screen and the error of its
 * replacement is not. Clusters are ordered by the error of their replacement, largest first.
 */
export class ClusterMesh {
    public vertices: Float32Array;
    public indices: Uint32Array;
    public clusters: Float32Array;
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

    public get clusterCount(): number {
        return this.clusters.length / CLUSTER_STRIDE;
    }

    public get vertexCount(): number {
        return this.vertices.length / CLUSTER_VERTEX_STRIDE;
    }

    /** Triangles of every level together. */
    public get storedTriangles(): number {
        return this.indices.length / 3;
    }

    /** The mesh as one block of bytes; read it back with {@link ClusterMesh.parse}. */
    public serialize(): ArrayBuffer {
        const header = 24;
        const bytes = header * 4 + this.vertices.byteLength + this.indices.byteLength + this.clusters.byteLength;
        const out = new ArrayBuffer(bytes);
        const u32 = new Uint32Array(out, 0, header), f32 = new Float32Array(out, 0, header);
        u32[0] = MAGIC; u32[1] = VERSION;
        u32[2] = this.vertexCount; u32[3] = this.indices.length; u32[4] = this.clusterCount;
        u32[5] = this.maxTriangles; u32[6] = this.triangleCount; u32[7] = this.levels;
        f32.set(this.sphere, 8); f32.set(this.min, 12); f32.set(this.max, 15); f32.set(this.lodSphere, 18);
        let at = header * 4;
        new Float32Array(out, at, this.vertices.length).set(this.vertices); at += this.vertices.byteLength;
        new Uint32Array(out, at, this.indices.length).set(this.indices); at += this.indices.byteLength;
        new Float32Array(out, at, this.clusters.length).set(this.clusters);
        return out;
    }

    /** Fetch and {@link parse} a mesh written with {@link serialize}. */
    public static async load(url: string, init?: RequestInit): Promise<ClusterMesh> {
        const response = await fetch(url, init);
        if (!response.ok) throw new Error(`ClusterMesh: ${url} answered ${response.status}`);
        return ClusterMesh.parse(await response.arrayBuffer());
    }

    public static parse(data: ArrayBuffer): ClusterMesh {
        const header = 24;
        if (data.byteLength < header * 4) throw new Error('ClusterMesh: not a cluster mesh');
        const u32 = new Uint32Array(data, 0, header), f32 = new Float32Array(data, 0, header);
        if (u32[0] !== MAGIC) throw new Error('ClusterMesh: not a cluster mesh');
        if (u32[1] !== VERSION) throw new Error(`ClusterMesh: version ${u32[1]}, this build reads version ${VERSION}`);
        const vertexFloats = u32[2] * CLUSTER_VERTEX_STRIDE, indexCount = u32[3], clusterWords = u32[4] * CLUSTER_STRIDE;
        if (data.byteLength < (header + vertexFloats + indexCount + clusterWords) * 4) throw new Error('ClusterMesh: the data is cut short');
        const mesh = new ClusterMesh();
        mesh.maxTriangles = u32[5]; mesh.triangleCount = u32[6]; mesh.levels = u32[7];
        mesh.sphere.set(f32.subarray(8, 12)); mesh.min.set(f32.subarray(12, 15)); mesh.max.set(f32.subarray(15, 18)); mesh.lodSphere.set(f32.subarray(18, 22));
        let at = header * 4;
        mesh.vertices = new Float32Array(data.slice(at, at + vertexFloats * 4)); at += vertexFloats * 4;
        mesh.indices = new Uint32Array(data.slice(at, at + indexCount * 4)); at += indexCount * 4;
        mesh.clusters = new Float32Array(data.slice(at, at + clusterWords * 4));
        return mesh;
    }
}
