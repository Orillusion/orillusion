import { TriangleGrid } from './ClusterDistance';
import { ClusterMesh, CLUSTER_STRIDE, CLUSTER_VERTEX_STRIDE } from './ClusterMesh';

/** An indexed triangle mesh. */
export interface ClusterBuildInput {
    /** Three floats per vertex. */
    positions: Float32Array;
    /** Three floats per vertex; computed from the triangles when missing. */
    normals?: Float32Array;
    /** Two floats per vertex; zero when missing. */
    uvs?: Float32Array;
    indices: Uint32Array | Uint16Array | number[];
    /**
     * The material of each triangle, as a number from 0 up; all 0 when missing. A cluster
     * holds triangles of one material, and the renderer takes a material for each number.
     */
    materials?: ArrayLike<number>;
    /** A name for each material, kept in {@link ClusterMesh.materialNames}. */
    materialNames?: string[];
}

export interface ClusterBuildOptions {
    /** Triangles per cluster, at most. Default 128. */
    maxTriangles?: number;
    /** Clusters simplified together. More give coarser levels a smaller error, and switch more of the surface at once. Default 16. */
    groupSize?: number;
    /** Rounds of simplification, at most. Default 32. */
    maxLevels?: number;
    /** Called after each round with the clusters still to be simplified. */
    onProgress?: (level: number, clusters: number) => void;
    /**
     * What makes the triangles of a group fewer, in place of the builder's own edge
     * collapse: `meshoptSimplifier()` of `@orillusion/cluster/meshopt`, or a function of
     * the application.
     */
    simplifier?: ClusterSimplifier;
}

/** The triangles of a few neighbouring clusters, to be made fewer. */
export interface ClusterSimplifyInput {
    /** Vertex indices, three per triangle. */
    indices: Uint32Array;
    /** The material of each triangle, or null when all have the same. A triangle keeps its material. */
    materials: Uint16Array | null;
    /** The vertices of the whole mesh, {@link CLUSTER_VERTEX_STRIDE} floats each: position, normal, uv. */
    vertices: Float32Array;
    /**
     * For each vertex of the mesh, 1 when it lies on the outline of the group. Such a vertex
     * stays in every triangle it is in: the neighbouring groups are drawn against it.
     */
    locked: Uint8Array;
    /** The number of triangles to get to. */
    target: number;
}

export interface ClusterSimplifyResult {
    /** The triangles left, of vertices the group had: none are made. */
    indices: Uint32Array;
    /** The material of each triangle left; null when the input had none. */
    materials: Uint16Array | null;
    /** How far the result is from what went in, in the units of the positions. */
    error: number;
}

/** Makes the triangles of a group fewer; null when there is nothing to take out. */
export type ClusterSimplifier = (group: ClusterSimplifyInput) => ClusterSimplifyResult | null;

/** A value no error reaches: the error of what replaces the coarsest clusters. */
export const CLUSTER_ERROR_NEVER = 1e30;

interface Cluster {
    /** Vertex indices, three per triangle. */
    tris: Uint32Array;
    material: number;
    cull: Float64Array;
    self: Float64Array;
    selfError: number;
    parent: Float64Array | null;
    parentError: number;
    /**
     * Places of the original that the levels below this cluster dropped and that ended
     * farthest from it: for each its vertex, the square of the size of the part it went
     * with, and the square of how far it was from the surface when last measured.
     */
    lost: Float64Array | null;
}

/** Dropped places a cluster keeps to be measured against again, at most. */
const LOST_KEPT = 16;

/**
 * Cuts a mesh into clusters and builds the coarser levels above them.
 *
 * The triangles are grouped into clusters; neighbouring clusters are taken a few at a
 * time, simplified together to half their triangles with the outline of the group left
 * as it is, and cut into clusters again. That repeats on the result until nothing gets
 * smaller. Because the outline of a group stays, a group may be drawn fine next to one
 * drawn coarse without a gap between them.
 *
 * Runs anywhere: it needs neither the engine nor a browser.
 */
export class ClusterBuilder {
    public static build(input: ClusterBuildInput, options: ClusterBuildOptions = {}): ClusterMesh {
        const maxTris = Math.max(4, Math.min(1024, Math.floor(options.maxTriangles ?? 128)));
        const groupSize = Math.max(2, Math.floor(options.groupSize ?? 16));
        const maxLevels = Math.max(1, Math.floor(options.maxLevels ?? 32));

        const vertexCount = Math.floor(input.positions.length / 3);
        // -0 and 0 are one place.
        const P = new Float32Array(vertexCount * 3);
        for (let i = 0; i < P.length; i++) P[i] = input.positions[i] + 0;
        const valid = this._validIndices(input.indices, vertexCount, P, input.materials);
        const indices = valid.indices, materials = valid.materials;
        const normals = input.normals && input.normals.length >= vertexCount * 3 ? input.normals : this._normals(P, indices);
        const uvs = input.uvs && input.uvs.length >= vertexCount * 2 ? input.uvs : null;
        const posOf = this._weld(P, vertexCount);

        const mesh = new ClusterMesh();
        mesh.maxTriangles = maxTris;
        mesh.triangleCount = indices.length / 3;
        const vertices = mesh.vertices = new Float32Array(vertexCount * CLUSTER_VERTEX_STRIDE);
        for (let v = 0; v < vertexCount; v++) {
            const o = v * CLUSTER_VERTEX_STRIDE;
            vertices[o] = P[v * 3]; vertices[o + 1] = P[v * 3 + 1]; vertices[o + 2] = P[v * 3 + 2];
            vertices[o + 3] = normals[v * 3]; vertices[o + 4] = normals[v * 3 + 1]; vertices[o + 5] = normals[v * 3 + 2];
            if (uvs) { vertices[o + 6] = uvs[v * 2]; vertices[o + 7] = uvs[v * 2 + 1]; }
        }

        const all: Cluster[] = [];
        const leaf = (part: { tris: Uint32Array, material: number }): Cluster => {
            const cull = this._sphereOfTriangles(part.tris, P);
            return { tris: part.tris, material: part.material, cull, self: cull, selfError: 0, parent: null, parentError: CLUSTER_ERROR_NEVER, lost: null };
        };
        let current: Cluster[] = this._clusterizeByMaterial(indices, materials, posOf, vertexCount, maxTris).map(leaf);
        all.push(...current);

        const posGroup = new Int32Array(vertexCount);
        const simplifier = options.simplifier;
        const locked = simplifier ? new Uint8Array(vertexCount) : null;
        const seen = new Int32Array(vertexCount * 2);
        const boxMin = [Infinity, Infinity, Infinity], boxMax = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < indices.length; i++) {
            for (let k = 0; k < 3; k++) {
                const value = P[indices[i] * 3 + k];
                if (value < boxMin[k]) boxMin[k] = value;
                if (value > boxMax[k]) boxMax[k] = value;
            }
        }
        let stamp = 0;
        const original = new TriangleGrid(P, 3, indices, boxMin, boxMax, 4);
        let level = 1;
        for (; level < maxLevels && current.length > 1; level++) {
            options.onProgress?.(level, current.length);
            const groups = this._group(current, posOf, vertexCount, groupSize, (level & 1) === 0);
            let triangles = 0;
            for (const c of current) triangles += c.tris.length / 3;
            // A place used by two groups is on the outline of both, and stays.
            posGroup.fill(-1);
            for (let g = 0; g < groups.length; g++) {
                for (const c of groups[g]) {
                    const tris = current[c].tris;
                    for (let i = 0; i < tris.length; i++) {
                        const p = posOf[tris[i]];
                        if (posGroup[p] === -1) posGroup[p] = g;
                        else if (posGroup[p] !== g) posGroup[p] = -2;
                    }
                }
            }
            if (locked) for (let v = 0; v < vertexCount; v++) locked[v] = posGroup[posOf[v]] === -2 ? 1 : 0;
            // The surface as this round finds it, to measure against what a group left of
            // it: where a part of a group goes, the surface of another may lie under it.
            // Made when a group first asks: most never do.
            let whole: TriangleGrid | null = null;
            const owner = new Int32Array(triangles);
            const surface = (): TriangleGrid => {
                if (whole) return whole;
                const tris = new Uint32Array(triangles * 3);
                let count = 0;
                for (let g = 0; g < groups.length; g++) {
                    for (const c of groups[g]) {
                        tris.set(current[c].tris, count);
                        owner.fill(g, count / 3, (count + current[c].tris.length) / 3);
                        count += current[c].tris.length;
                    }
                }
                return whole = new TriangleGrid(P, 3, tris, boxMin, boxMax, 2);
            };
            const next: Cluster[] = [];
            let simplified = 0;
            for (let g = 0; g < groups.length; g++) {
                const members = groups[g].map(c => current[c]);
                let count = 0;
                for (const m of members) count += m.tris.length;
                const merged = new Uint32Array(count);
                // Told apart only where the group has more than one material.
                const mixed = members.some(m => m.material !== members[0].material);
                const mergedMaterials = mixed ? new Uint16Array(count / 3) : null;
                count = 0;
                for (const m of members) {
                    merged.set(m.tris, count);
                    mergedMaterials?.fill(m.material, count / 3, (count + m.tris.length) / 3);
                    count += m.tris.length;
                }
                const target = Math.max(1, Math.ceil(count / 6));
                const result = simplifier ? simplifier({ indices: merged, materials: mergedMaterials, vertices, locked, target })
                    : this._simplify(merged, mergedMaterials, posOf, P, vertices, posGroup, target);
                // Nothing to gain: the clusters wait for other neighbours in the next round.
                if (!result || result.indices.length === 0 || result.indices.length > merged.length * 0.8) {
                    next.push(...members);
                    continue;
                }
                simplified++;
                const parts = this._clusterizeByMaterial(result.indices, result.materials ?? members[0].material, posOf, vertexCount, maxTris);
                const spheres: Float64Array[] = [];
                let error = 0;
                for (const m of members) {
                    spheres.push(m.self, m.cull);
                    error = Math.max(error, m.selfError);
                }
                // What the coarser clusters are away from the original: what their sources
                // were, and what this round added. The two are at different scales and
                // rarely point the same way, so they add like the sides of a right angle.
                // That is what the simplifier says; where the surface is found to be
                // farther from the original than that, it is as far as found.
                error = Math.hypot(error, result.error);
                const measured = this._deviation(merged, parts, members, error, posOf, P, seen, ++stamp, original, surface, owner, g);
                error = Math.max(error, measured.error);
                const sphere = this._sphereOfSpheres(spheres);
                for (const m of members) { m.parent = sphere; m.parentError = error; }
                parts.forEach((part, i) => {
                    const tris = part.tris;
                    const cluster: Cluster = { tris, material: part.material, cull: this._sphereOfTriangles(tris, P), self: sphere, selfError: error, parent: null, parentError: CLUSTER_ERROR_NEVER, lost: measured.lost[i] };
                    next.push(cluster);
                    all.push(cluster);
                });
            }
            current = next;
            if (simplified === 0) break;
        }
        mesh.levels = level;

        // Largest replacement error first: an instance far away only looks at the start.
        all.sort((a, b) => b.parentError - a.parentError);
        let indexCount = 0;
        for (const c of all) indexCount += c.tris.length;
        mesh.indices = new Uint32Array(indexCount);
        const words = new ArrayBuffer(all.length * CLUSTER_STRIDE * 4);
        const f32 = mesh.clusters = new Float32Array(words), u32 = new Uint32Array(words);
        indexCount = 0;
        for (let i = 0; i < all.length; i++) {
            const c = all[i], o = i * CLUSTER_STRIDE;
            f32.set(c.cull, o);
            f32.set(c.self, o + 4);
            f32.set(c.parent ?? c.self, o + 8);
            f32[o + 12] = c.selfError;
            f32[o + 13] = c.parentError;
            u32[o + 14] = indexCount;
            u32[o + 15] = (c.tris.length / 3) | (c.material << 16);
            mesh.indices.set(c.tris, indexCount);
            indexCount += c.tris.length;
        }

        const min = boxMin, max = boxMax;
        if (indices.length === 0) min.fill(0), max.fill(0);
        mesh.min.set(min); mesh.max.set(max);
        mesh.sphere.set(this._sphereOfTriangles(indices, P));
        // Around every sphere of every cluster: the renderer takes the distance to this one
        // as the least distance to any of them.
        const spheres: Float64Array[] = [Float64Array.from(mesh.sphere)];
        for (const c of all) spheres.push(c.cull, c.self, c.parent ?? c.self);
        mesh.lodSphere.set(this._sphereOfSpheres(spheres));
        let materialCount = 1;
        for (const c of all) if (c.material >= materialCount) materialCount = c.material + 1;
        mesh.materialNames = Array.from({ length: materialCount }, (_, i) => input.materialNames?.[i] ?? '');
        mesh.orderTriangles();
        mesh.orderVertices();
        mesh.setComplete();
        return mesh;
    }

    /**
     * How far the clusters made of a group are from the original, as measured: from the
     * middle of each of their triangles to the original surface, and to their surface
     * from the places the group dropped and from those the levels below it dropped
     * (`lost` of its members). A simplifier adds up what its moves cost by a rule of its
     * own, and may be far off where a thin part folds up. A part that is gone as a whole
     * counts for its size, however far it was from the rest.
     * @param before the triangles of the group
     * @param known a distance the simplifier owns up to: only what is farther is looked for
     * @param seen two numbers per vertex of the mesh, to tell `turn` from the turns before
     * @param original the triangles of the mesh as it was given
     * @param surface gives the triangles of every group of the round, with the group of each in `owner`
     * @returns the distance, and for each of `parts` the dropped places it keeps
     */
    private static _deviation(before: Uint32Array, parts: { tris: Uint32Array }[], members: Cluster[], known: number, posOf: Uint32Array, P: Float32Array,
        seen: Int32Array, turn: number, original: TriangleGrid, surface: () => TriangleGrid, owner: Int32Array, group: number): { error: number, lost: (Float64Array | null)[] } {
        let count = 0;
        for (const part of parts) count += part.tris.length;
        const after = new Uint32Array(count), partOf = new Int32Array(count / 3);
        count = 0;
        parts.forEach((part, i) => {
            after.set(part.tris, count);
            partOf.fill(i, count / 3, (count + part.tris.length) / 3);
            count += part.tris.length;
        });
        let worst = known * known;
        for (let i = 0; i < after.length; i += 3) {
            const a = after[i] * 3, b = after[i + 1] * 3, c = after[i + 2] * 3;
            seen[posOf[after[i]] * 2] = seen[posOf[after[i + 1]] * 2] = seen[posOf[after[i + 2]] * 2] = turn;
            // One triangle in three: its neighbours are as far, nearly.
            if (i % 9) continue;
            const d = original.nearest((P[a] + P[b] + P[c]) / 3, (P[a + 1] + P[b + 1] + P[c + 1]) / 3, (P[a + 2] + P[b + 2] + P[c + 2]) / 3, Infinity, worst);
            if (d > worst) worst = d;
        }
        // The parts of the surface before: places joined by triangles. `seen[p * 2 + 1]`
        // leads from a place towards the one that stands for its part.
        const root = (p: number): number => {
            while (seen[p * 2 + 1] !== p) p = seen[p * 2 + 1] = seen[seen[p * 2 + 1] * 2 + 1];
            return p;
        };
        for (let i = 0; i < before.length; i++) seen[posOf[before[i]] * 2 + 1] = posOf[before[i]];
        for (let i = 0; i < before.length; i += 3) {
            const a = root(posOf[before[i]]);
            for (let k = 1; k < 3; k++) {
                const b = root(posOf[before[i + k]]);
                if (b !== a) seen[b * 2 + 1] = a;
            }
        }
        // The places to measure from: vertex, square of the size of its part, three numbers each.
        const from: number[] = [];
        for (const m of members) if (m.lost) for (let i = 0; i < m.lost.length; i += 3) from.push(m.lost[i], m.lost[i + 1], 0);
        const carried = from.length;
        for (let i = 0; i < before.length; i++) {
            const p = posOf[before[i]];
            if (seen[p * 2] === turn) continue;
            // Once for each place that went.
            seen[p * 2] = turn;
            from.push(p, -1, 0);
        }
        const lost: (Float64Array | null)[] = parts.map(() => null);
        if (!from.length) return { error: Math.sqrt(worst), lost };
        if (from.length > carried) {
            const boxes = new Map<number, Float64Array>();
            for (let i = 0; i < before.length; i++) {
                const p = posOf[before[i]], part = root(p);
                let box = boxes.get(part);
                if (!box) boxes.set(part, box = Float64Array.of(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity));
                for (let k = 0; k < 3; k++) {
                    if (P[p * 3 + k] < box[k]) box[k] = P[p * 3 + k];
                    if (P[p * 3 + k] > box[k + 3]) box[k + 3] = P[p * 3 + k];
                }
            }
            for (let i = carried; i < from.length; i += 3) {
                const box = boxes.get(root(from[i]))!;
                from[i + 1] = (box[3] - box[0]) ** 2 + (box[4] - box[1]) ** 2 + (box[5] - box[2]) ** 2;
            }
        }
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        const grow = (v: number) => {
            for (let k = 0; k < 3; k++) {
                if (P[v + k] < min[k]) min[k] = P[v + k];
                if (P[v + k] > max[k]) max[k] = P[v + k];
            }
        };
        for (let i = 0; i < after.length; i++) grow(after[i] * 3);
        for (let i = 0; i < from.length; i += 3) grow(from[i] * 3);
        const to = new TriangleGrid(P, 3, after, min, max);
        const kept: number[][] = parts.map(() => []);
        for (let i = 0; i < from.length; i += 3) {
            const p = from[i], size = from[i + 1];
            const x = P[p * 3], y = P[p * 3 + 1], z = P[p * 3 + 2];
            let d = Math.min(size, to.nearest(x, y, z, size, worst));
            const part = to.hit < 0 ? 0 : partOf[to.hit];
            // Or to what the other groups have near it.
            if (d > worst) d = Math.min(d, surface().nearest(x, y, z, d, worst, owner, group));
            if (d > worst) worst = d;
            from[i + 2] = d;
            kept[part].push(i);
        }
        kept.forEach((list, i) => {
            if (!list.length) return;
            if (list.length > LOST_KEPT) {
                list.sort((a, b) => from[b + 2] - from[a + 2]);
                list.length = LOST_KEPT;
            }
            const out = lost[i] = new Float64Array(list.length * 3);
            list.forEach((at, k) => { out[k * 3] = from[at]; out[k * 3 + 1] = from[at + 1]; out[k * 3 + 2] = from[at + 2]; });
        });
        return { error: Math.sqrt(worst), lost };
    }

    /** The triangles whose corners exist, are finite and are three different places. */
    private static _validIndices(source: Uint32Array | Uint16Array | number[], vertexCount: number, P: Float32Array,
        materialOf?: ArrayLike<number>): { indices: Uint32Array, materials: Uint16Array | null } {
        const out = new Uint32Array(Math.floor(source.length / 3) * 3);
        const materials = materialOf ? new Uint16Array(out.length / 3) : null;
        let n = 0;
        for (let i = 0; i + 2 < source.length; i += 3) {
            const a = source[i], b = source[i + 1], c = source[i + 2];
            if (a >= vertexCount || b >= vertexCount || c >= vertexCount || a === b || b === c || a === c) continue;
            let finite = true;
            for (const v of [a, b, c]) finite &&= isFinite(P[v * 3]) && isFinite(P[v * 3 + 1]) && isFinite(P[v * 3 + 2]);
            if (!finite) continue;
            if (materials) materials[n / 3] = Math.max(0, Math.min(65535, Math.floor(materialOf![i / 3] ?? 0)));
            out[n++] = a; out[n++] = b; out[n++] = c;
        }
        return { indices: out.subarray(0, n), materials: materials ? materials.subarray(0, n / 3) : null };
    }

    /** {@link _clusterize}, for each material apart: a cluster is drawn with one material. */
    private static _clusterizeByMaterial(tris: Uint32Array, materials: Uint16Array | number | null, posOf: Uint32Array, vertexCount: number,
        maxTris: number): { tris: Uint32Array, material: number }[] {
        if (!(materials instanceof Uint16Array)) {
            const material = materials ?? 0;
            return this._clusterize(tris, posOf, vertexCount, maxTris).map(part => ({ tris: part, material }));
        }
        const counts = new Map<number, number>();
        for (let t = 0; t < materials.length; t++) counts.set(materials[t], (counts.get(materials[t]) ?? 0) + 1);
        const out: { tris: Uint32Array, material: number }[] = [];
        for (const [material, count] of [...counts].sort((a, b) => a[0] - b[0])) {
            let part = tris;
            if (counts.size > 1) {
                part = new Uint32Array(count * 3);
                let n = 0;
                for (let t = 0; t < materials.length; t++) {
                    if (materials[t] !== material) continue;
                    part[n++] = tris[t * 3]; part[n++] = tris[t * 3 + 1]; part[n++] = tris[t * 3 + 2];
                }
            }
            for (const cluster of this._clusterize(part, posOf, vertexCount, maxTris)) out.push({ tris: cluster, material });
        }
        return out;
    }

    private static _normals(P: Float32Array, indices: Uint32Array): Float32Array {
        const N = new Float32Array(P.length);
        for (let i = 0; i < indices.length; i += 3) {
            const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
            const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
            const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
            const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
            for (const v of [a, b, c]) { N[v] += nx; N[v + 1] += ny; N[v + 2] += nz; }
        }
        for (let v = 0; v < N.length; v += 3) {
            const l = Math.hypot(N[v], N[v + 1], N[v + 2]);
            if (l > 0) { N[v] /= l; N[v + 1] /= l; N[v + 2] /= l; } else N[v + 1] = 1;
        }
        return N;
    }

    /** For every vertex, the first vertex at the same place. */
    private static _weld(P: Float32Array, vertexCount: number): Uint32Array {
        const bits = new Uint32Array(P.buffer, P.byteOffset, vertexCount * 3);
        let size = 16;
        while (size < vertexCount * 2) size *= 2;
        const table = new Int32Array(size).fill(-1), mask = size - 1;
        const posOf = new Uint32Array(vertexCount);
        for (let v = 0; v < vertexCount; v++) {
            const x = bits[v * 3], y = bits[v * 3 + 1], z = bits[v * 3 + 2];
            let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
            for (; ;) {
                const other = table[h];
                if (other < 0) { table[h] = v; posOf[v] = v; break; }
                if (bits[other * 3] === x && bits[other * 3 + 1] === y && bits[other * 3 + 2] === z) { posOf[v] = other; break; }
                h = (h + 1) & mask;
            }
        }
        return posOf;
    }

    private static _sphereOfTriangles(tris: ArrayLike<number>, P: Float32Array): Float64Array {
        const sphere = new Float64Array(4);
        if (tris.length === 0) return sphere;
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (let i = 0; i < tris.length; i++) {
            const v = tris[i] * 3;
            if (P[v] < minX) minX = P[v]; if (P[v] > maxX) maxX = P[v];
            if (P[v + 1] < minY) minY = P[v + 1]; if (P[v + 1] > maxY) maxY = P[v + 1];
            if (P[v + 2] < minZ) minZ = P[v + 2]; if (P[v + 2] > maxZ) maxZ = P[v + 2];
        }
        const x = (minX + maxX) / 2, y = (minY + maxY) / 2, z = (minZ + maxZ) / 2;
        let r = 0;
        for (let i = 0; i < tris.length; i++) {
            const v = tris[i] * 3;
            const d = (P[v] - x) ** 2 + (P[v + 1] - y) ** 2 + (P[v + 2] - z) ** 2;
            if (d > r) r = d;
        }
        sphere[0] = x; sphere[1] = y; sphere[2] = z;
        // Float32 keeps less than this was computed with: a little more, to be sure.
        sphere[3] = Math.sqrt(r) * 1.0001;
        return sphere;
    }

    /** A sphere around spheres: the largest of them, grown by as little as each other one needs. */
    private static _sphereOfSpheres(spheres: Float64Array[]): Float64Array {
        const out = new Float64Array(4);
        if (spheres.length === 0) return out;
        let largest = spheres[0];
        for (const s of spheres) if (s[3] > largest[3]) largest = s;
        out.set(largest);
        for (let pass = 0; pass < 2; pass++) {
            for (const s of spheres) {
                const d = Math.hypot(s[0] - out[0], s[1] - out[1], s[2] - out[2]);
                if (d + s[3] <= out[3]) continue;
                const radius = (out[3] + d + s[3]) / 2;
                if (d > 0) {
                    const shift = (radius - out[3]) / d;
                    out[0] += (s[0] - out[0]) * shift; out[1] += (s[1] - out[1]) * shift; out[2] += (s[2] - out[2]) * shift;
                }
                out[3] = radius;
            }
        }
        // Float32 keeps less than this was computed with: a little more, to be sure.
        let radius = 0;
        for (const s of spheres) radius = Math.max(radius, Math.hypot(s[0] - out[0], s[1] - out[1], s[2] - out[2]) + s[3]);
        out[3] = Math.max(out[3], radius) * 1.0001;
        return out;
    }

    /**
     * Cut triangles into clusters of at most `maxTris`, each grown from a triangle over
     * its neighbours.
     */
    private static _clusterize(tris: Uint32Array, posOf: Uint32Array, vertexCount: number, maxTris: number): Uint32Array[] {
        const n = tris.length / 3;
        if (n === 0) return [];
        if (n <= maxTris) return [tris];
        // The triangle across each edge.
        const adjacent = new Int32Array(n * 3).fill(-1);
        const open = new Map<number, number>();
        for (let t = 0; t < n; t++) {
            for (let e = 0; e < 3; e++) {
                const a = posOf[tris[t * 3 + e]], b = posOf[tris[t * 3 + (e + 1) % 3]];
                if (a === b) continue;
                const key = a < b ? a * vertexCount + b : b * vertexCount + a;
                const other = open.get(key);
                if (other === undefined) open.set(key, t * 3 + e);
                else {
                    adjacent[t * 3 + e] = (other / 3) | 0;
                    adjacent[other] = t;
                    open.delete(key);
                }
            }
        }
        const owner = new Int32Array(n).fill(-1), queued = new Int32Array(n).fill(-1), queue = new Int32Array(n);
        const out: Uint32Array[] = [];
        // Triangles the last clusters reached and had no room for: the next start there.
        const pending: number[] = [];
        let assigned = 0, scan = 0;
        while (assigned < n) {
            const c = out.length;
            const list = new Uint32Array(Math.min(maxTris, n - assigned) * 3);
            let count = 0, head = 0, tail = 0;
            while (count < maxTris && assigned < n) {
                if (head === tail) {
                    let seed = -1;
                    while (pending.length) {
                        const p = pending.pop()!;
                        if (owner[p] < 0) { seed = p; break; }
                    }
                    if (seed < 0) {
                        while (owner[scan] >= 0) scan++;
                        seed = scan;
                    }
                    queue[tail++] = seed;
                    queued[seed] = c;
                }
                const t = queue[head++];
                owner[t] = c;
                assigned++;
                list[count * 3] = tris[t * 3]; list[count * 3 + 1] = tris[t * 3 + 1]; list[count * 3 + 2] = tris[t * 3 + 2];
                count++;
                for (let e = 0; e < 3; e++) {
                    const other = adjacent[t * 3 + e];
                    if (other >= 0 && owner[other] < 0 && queued[other] !== c) {
                        queued[other] = c;
                        queue[tail++] = other;
                    }
                }
            }
            for (let i = tail - 1; i >= head; i--) pending.push(queue[i]);
            out.push(list.subarray(0, count * 3));
        }
        return out;
    }

    /**
     * Sort the clusters of a round into groups of neighbours: a group is started by one
     * cluster and takes, each time, the cluster that shares the most edges with it.
     * Clusters that touch nothing are grouped with what lies near them.
     */
    private static _group(clusters: Cluster[], posOf: Uint32Array, vertexCount: number, groupSize: number, reverse: boolean): number[][] {
        const n = clusters.length;
        const links: Map<number, number>[] = [];
        for (let i = 0; i < n; i++) links.push(new Map());
        const edgeOwner = new Map<number, number>();
        for (let c = 0; c < n; c++) {
            const tris = clusters[c].tris;
            for (let t = 0; t < tris.length; t += 3) {
                for (let e = 0; e < 3; e++) {
                    const a = posOf[tris[t + e]], b = posOf[tris[t + (e + 1) % 3]];
                    if (a === b) continue;
                    const key = a < b ? a * vertexCount + b : b * vertexCount + a;
                    const other = edgeOwner.get(key);
                    if (other === undefined) edgeOwner.set(key, c);
                    else if (other !== c) {
                        links[c].set(other, (links[c].get(other) ?? 0) + 1);
                        links[other].set(c, (links[other].get(c) ?? 0) + 1);
                    }
                }
            }
        }
        // An order in which neighbours in the list are neighbours in space, roughly.
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const c of clusters) {
            minX = Math.min(minX, c.cull[0]); maxX = Math.max(maxX, c.cull[0]);
            minY = Math.min(minY, c.cull[1]); maxY = Math.max(maxY, c.cull[1]);
            minZ = Math.min(minZ, c.cull[2]); maxZ = Math.max(maxZ, c.cull[2]);
        }
        const spread = (v: number): number => {
            v = (v | (v << 16)) & 0x030000ff; v = (v | (v << 8)) & 0x0300f00f;
            v = (v | (v << 4)) & 0x030c30c3; v = (v | (v << 2)) & 0x09249249;
            return v;
        };
        const cell = (v: number, lo: number, hi: number) => hi > lo ? Math.min(1023, Math.floor((v - lo) / (hi - lo) * 1024)) : 0;
        const code = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            const c = clusters[i].cull;
            code[i] = (spread(cell(c[0], minX, maxX)) | (spread(cell(c[1], minY, maxY)) << 1) | (spread(cell(c[2], minZ, maxZ)) << 2)) >>> 0;
        }
        const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => code[a] - code[b] || a - b);
        if (reverse) order.reverse();
        // Groups start where two clusters share the most edges: along an outline that an
        // earlier round left as fine as it was. Inside a group it can be simplified at
        // last; left on the outline of one round after another it would never be.
        const densest = new Float64Array(n);
        for (let i = 0; i < n; i++) for (const edges of links[i].values()) if (edges > densest[i]) densest[i] = edges;
        const rank = new Int32Array(n);
        for (let i = 0; i < n; i++) rank[order[i]] = i;
        const seeds = Array.from({ length: n }, (_, i) => i).sort((a, b) => densest[b] - densest[a] || rank[a] - rank[b]);

        const group = new Int32Array(n).fill(-1);
        const groups: number[][] = [];
        for (let turn = 0; turn < n; turn++) {
            const seed = seeds[turn];
            if (group[seed] >= 0) continue;
            const at = rank[seed];
            const g = groups.length, members = [seed];
            group[seed] = g;
            const score = new Map<number, number>(links[seed]);
            const island = links[seed].size === 0;
            let before = at - 1, after = at + 1;
            while (members.length < groupSize) {
                let best = -1, bestScore = 0;
                for (const [c, s] of score) {
                    if (group[c] >= 0) { score.delete(c); continue; }
                    if (s > bestScore || (s === bestScore && c < best)) { best = c; bestScore = s; }
                }
                if (best < 0) {
                    if (!island) break;
                    // The nearest in the order, on either side.
                    while (after < n && group[order[after]] >= 0) after++;
                    while (before >= 0 && group[order[before]] >= 0) before--;
                    if (after >= n && before < 0) break;
                    best = before < 0 || (after < n && after - at <= at - before) ? order[after] : order[before];
                }
                group[best] = g;
                members.push(best);
                score.delete(best);
                for (const [c, s] of links[best]) if (group[c] < 0) score.set(c, (score.get(c) ?? 0) + s);
            }
            groups.push(members);
        }
        // What was left between the groups that came first: a cluster or two whose whole
        // outline is shared, with nothing inside to take out. They join the neighbour
        // they share the most edges with.
        const limit = Math.ceil(groupSize * 1.5);
        const small = groups.map((_, g) => g).filter(g => groups[g].length < groupSize / 2).sort((a, b) => groups[a].length - groups[b].length);
        for (const g of small) {
            const members = groups[g];
            if (members.length === 0 || members.length >= groupSize / 2) continue;
            const shared = new Map<number, number>();
            for (const c of members) {
                for (const [other, edges] of links[c]) {
                    if (group[other] !== g) shared.set(group[other], (shared.get(group[other]) ?? 0) + edges);
                }
            }
            let best = -1, bestEdges = 0;
            for (const [other, edges] of shared) {
                if (groups[other].length + members.length <= limit && edges > bestEdges) { best = other; bestEdges = edges; }
            }
            if (best < 0) continue;
            for (const c of members) { group[c] = best; groups[best].push(c); }
            members.length = 0;
        }
        // Then single clusters change sides while that takes shared edges off the outlines
        // of the groups: a cluster goes to the neighbouring group it shares more edges
        // with than with its own.
        const size = groups.map(members => members.length);
        const least = Math.max(2, Math.floor(groupSize / 2));
        const toGroup = new Map<number, number>();
        for (let pass = 0; pass < 8; pass++) {
            let moved = 0;
            for (let c = 0; c < n; c++) {
                const g = group[c];
                if (size[g] <= least) continue;
                toGroup.clear();
                for (const [other, edges] of links[c]) toGroup.set(group[other], (toGroup.get(group[other]) ?? 0) + edges);
                let best = g, bestEdges = toGroup.get(g) ?? 0;
                for (const [h, edges] of toGroup) {
                    if (h !== g && size[h] < limit && edges > bestEdges) { best = h; bestEdges = edges; }
                }
                if (best === g) continue;
                group[c] = best;
                size[g]--; size[best]++;
                moved++;
            }
            if (!moved) break;
        }
        const out: number[][] = groups.map(() => []);
        for (let c = 0; c < n; c++) out[group[c]].push(c);
        return out.filter(members => members.length > 0);
    }

    /**
     * Take triangles out of a group by moving one end of an edge onto the other, cheapest
     * first, until `target` triangles are left or nothing may move. Places on the outline
     * of the group (`posGroup` −2) stay. Vertices are never made, only dropped. A triangle
     * keeps its material (`materials`, one per triangle, or null when all have the same).
     * @returns the triangles left and how far, at most, a place that moved is from the planes it lay on
     */
    private static _simplify(tris: Uint32Array, materials: Uint16Array | null, posOf: Uint32Array, P: Float32Array, vertices: Float32Array,
        posGroup: Int32Array, target: number): ClusterSimplifyResult | null {
        const T = tris.length / 3;
        const localOf = new Map<number, number>();
        const place: number[] = [];
        const lp = new Int32Array(T * 3);
        for (let i = 0; i < tris.length; i++) {
            const p = posOf[tris[i]];
            let l = localOf.get(p);
            if (l === undefined) { l = place.length; place.push(p); localOf.set(p, l); }
            lp[i] = l;
        }
        const L = place.length;
        const gv = Uint32Array.from(tris);
        // Coordinates from the first place: quadrics of far away meshes lose less.
        const ox = P[place[0] * 3], oy = P[place[0] * 3 + 1], oz = P[place[0] * 3 + 2];
        const X = new Float64Array(L), Y = new Float64Array(L), Z = new Float64Array(L);
        const locked = new Uint8Array(L);
        for (let l = 0; l < L; l++) {
            X[l] = P[place[l] * 3] - ox; Y[l] = P[place[l] * 3 + 1] - oy; Z[l] = P[place[l] * 3 + 2] - oz;
            locked[l] = posGroup[place[l]] === -2 ? 1 : 0;
        }
        const alive = new Uint8Array(T);
        const around: number[][] = [];
        for (let l = 0; l < L; l++) around.push([]);
        const Q = new Float64Array(L * 10), W = new Float64Array(L);
        const addPlane = (l: number, a: number, b: number, c: number, d: number, w: number) => {
            const o = l * 10;
            Q[o] += w * a * a; Q[o + 1] += w * a * b; Q[o + 2] += w * a * c; Q[o + 3] += w * a * d;
            Q[o + 4] += w * b * b; Q[o + 5] += w * b * c; Q[o + 6] += w * b * d;
            Q[o + 7] += w * c * c; Q[o + 8] += w * c * d; Q[o + 9] += w * d * d;
            W[l] += w;
        };
        const edgeUse = new Map<number, number>();
        let left = 0;
        for (let t = 0; t < T; t++) {
            const a = lp[t * 3], b = lp[t * 3 + 1], c = lp[t * 3 + 2];
            if (a === b || b === c || a === c) continue;
            const ux = X[b] - X[a], uy = Y[b] - Y[a], uz = Z[b] - Z[a];
            const vx = X[c] - X[a], vy = Y[c] - Y[a], vz = Z[c] - Z[a];
            let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
            const area = Math.hypot(nx, ny, nz);
            alive[t] = 1;
            left++;
            around[a].push(t); around[b].push(t); around[c].push(t);
            if (area > 0) {
                nx /= area; ny /= area; nz /= area;
                const d = -(nx * X[a] + ny * Y[a] + nz * Z[a]);
                addPlane(a, nx, ny, nz, d, area); addPlane(b, nx, ny, nz, d, area); addPlane(c, nx, ny, nz, d, area);
            }
        }
        // A plane through an edge, square to its triangle, keeps the edge where it is.
        const hold = (half: number) => {
            const t = (half / 3) | 0, e = half % 3;
            const p = lp[t * 3 + e], q = lp[t * 3 + (e + 1) % 3], r = lp[t * 3 + (e + 2) % 3];
            const ex = X[q] - X[p], ey = Y[q] - Y[p], ez = Z[q] - Z[p];
            const fx = X[r] - X[p], fy = Y[r] - Y[p], fz = Z[r] - Z[p];
            const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
            let mx = ey * nz - ez * ny, my = ez * nx - ex * nz, mz = ex * ny - ey * nx;
            const m = Math.hypot(mx, my, mz);
            if (!(m > 0)) return;
            mx /= m; my /= m; mz /= m;
            const w = (ex * ex + ey * ey + ez * ez) * 2;
            const d = -(mx * X[p] + my * Y[p] + mz * Z[p]);
            addPlane(p, mx, my, mz, d, w); addPlane(q, mx, my, mz, d, w);
        };
        for (let t = 0; t < T; t++) {
            if (!alive[t]) continue;
            for (let e = 0; e < 3; e++) {
                const p = lp[t * 3 + e], q = lp[t * 3 + (e + 1) % 3];
                const key = p < q ? p * L + q : q * L + p;
                // The half edge that used it, or -2 when more than one did.
                const other = edgeUse.get(key);
                if (other === undefined) edgeUse.set(key, t * 3 + e);
                else {
                    // Where two materials meet, the line between them is held too.
                    if (other >= 0 && materials && materials[(other / 3) | 0] !== materials[t]) { hold(other); hold(t * 3 + e); }
                    edgeUse.set(key, -2);
                }
            }
        }
        // An edge with one triangle is the rim of the surface.
        for (const half of edgeUse.values()) if (half >= 0) hold(half);
        if (left <= target) return null;

        /** What moving `a` onto `b` costs: the summed quadrics of both at the place of `b`. */
        const cost = (a: number, b: number): number => {
            const x = X[b], y = Y[b], z = Z[b], p = a * 10, q = b * 10;
            const v = (Q[p] + Q[q]) * x * x + 2 * (Q[p + 1] + Q[q + 1]) * x * y + 2 * (Q[p + 2] + Q[q + 2]) * x * z + 2 * (Q[p + 3] + Q[q + 3]) * x
                + (Q[p + 4] + Q[q + 4]) * y * y + 2 * (Q[p + 5] + Q[q + 5]) * y * z + 2 * (Q[p + 6] + Q[q + 6]) * y
                + (Q[p + 7] + Q[q + 7]) * z * z + 2 * (Q[p + 8] + Q[q + 8]) * z + (Q[p + 9] + Q[q + 9]);
            return v > 0 ? v : 0;
        };
        /** False when moving `a` onto `b` turns a triangle over or flattens it. */
        const keepsFacing = (a: number, b: number): boolean => {
            for (const t of around[a]) {
                if (!alive[t]) continue;
                const i = t * 3;
                const c0 = lp[i], c1 = lp[i + 1], c2 = lp[i + 2];
                if (c0 === b || c1 === b || c2 === b) continue;
                // The two other corners, in the triangle's order starting after `a`.
                const s = c0 === a ? c1 : c1 === a ? c2 : c0, e = c0 === a ? c2 : c1 === a ? c0 : c1;
                const ux = X[s] - X[a], uy = Y[s] - Y[a], uz = Z[s] - Z[a], vx = X[e] - X[a], vy = Y[e] - Y[a], vz = Z[e] - Z[a];
                const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
                const px = X[s] - X[b], py = Y[s] - Y[b], pz = Z[s] - Z[b], qx = X[e] - X[b], qy = Y[e] - Y[b], qz = Z[e] - Z[b];
                const mx = py * qz - pz * qy, my = pz * qx - px * qz, mz = px * qy - py * qx;
                const dot = nx * mx + ny * my + nz * mz;
                if (!(dot > 0.2 * Math.hypot(nx, ny, nz) * Math.hypot(mx, my, mz))) return false;
            }
            return true;
        };
        const bestTarget = new Int32Array(L).fill(-1), bestCost = new Float64Array(L).fill(Infinity);
        const seen = new Int32Array(L).fill(-1);
        let stamp = 0;
        const findBest = (a: number) => {
            bestTarget[a] = -1; bestCost[a] = Infinity;
            if (locked[a]) return;
            stamp++;
            for (const t of around[a]) {
                if (!alive[t]) continue;
                for (let k = 0; k < 3; k++) {
                    const b = lp[t * 3 + k];
                    if (b === a || seen[b] === stamp) continue;
                    seen[b] = stamp;
                    const c = cost(a, b);
                    if (c < bestCost[a] && keepsFacing(a, b)) { bestCost[a] = c; bestTarget[a] = b; }
                }
            }
        };
        for (let l = 0; l < L; l++) findBest(l);

        const attributeMatch = (a: number, b: number): number => {
            const p = a * CLUSTER_VERTEX_STRIDE, q = b * CLUSTER_VERTEX_STRIDE;
            return vertices[p + 3] * vertices[q + 3] + vertices[p + 4] * vertices[q + 4] + vertices[p + 5] * vertices[q + 5]
                - Math.hypot(vertices[p + 6] - vertices[q + 6], vertices[p + 7] - vertices[q + 7]);
        };
        let error = 0;
        const enough = Math.max(target, Math.floor(left * 0.75));
        const wedge = new Map<number, number>();
        const corners: number[] = [];
        while (left > target) {
            let a = -1, least = Infinity;
            for (let l = 0; l < L; l++) if (bestCost[l] < least) { least = bestCost[l]; a = l; }
            if (a < 0) break;
            // What was best for `a` may have gone since.
            const before = bestTarget[a];
            findBest(a);
            if (bestTarget[a] !== before || bestCost[a] !== least) continue;
            const b = before;
            const weight = W[a] + W[b];
            const step = weight > 0 ? Math.sqrt(least / weight) : 0;
            // The cheap moves are done and the next costs far more than any so far: what
            // is left is held by the outline. Three quarters of the triangles is a level too.
            if (left <= enough && step > error * 2.5) break;
            if (step > error) error = step;

            // A place may hold several vertices (a seam, a hard edge): each vertex of `a`
            // becomes the vertex of `b` it shares a triangle edge with, else the one of
            // `b` most like it.
            wedge.clear();
            corners.length = 0;
            for (const t of around[b]) {
                if (!alive[t]) continue;
                const i = t * 3;
                corners.push(gv[lp[i] === b ? i : lp[i + 1] === b ? i + 1 : i + 2]);
            }
            for (const t of around[a]) {
                if (!alive[t]) continue;
                const i = t * 3;
                const ka = lp[i] === a ? 0 : lp[i + 1] === a ? 1 : 2;
                const kb = lp[i] === b ? 0 : lp[i + 1] === b ? 1 : lp[i + 2] === b ? 2 : -1;
                if (kb >= 0 && !wedge.has(gv[i + ka])) wedge.set(gv[i + ka], gv[i + kb]);
            }
            for (const t of around[a]) {
                if (!alive[t]) continue;
                const i = t * 3;
                if (lp[i] === b || lp[i + 1] === b || lp[i + 2] === b) {
                    alive[t] = 0;
                    left--;
                    continue;
                }
                const k = lp[i] === a ? i : lp[i + 1] === a ? i + 1 : i + 2;
                let to = wedge.get(gv[k]);
                if (to === undefined) {
                    let match = -Infinity;
                    to = corners[0];
                    for (const c of corners) {
                        const m = attributeMatch(gv[k], c);
                        if (m > match) { match = m; to = c; }
                    }
                    wedge.set(gv[k], to);
                }
                gv[k] = to;
                lp[k] = b;
                around[b].push(t);
            }
            around[a].length = 0;
            for (let k = 0; k < 10; k++) Q[b * 10 + k] += Q[a * 10 + k];
            W[b] = weight;
            bestCost[a] = Infinity; bestTarget[a] = -1;

            findBest(b);
            // The neighbours of `b`, old and new.
            const fresh = ++stamp;
            const list: number[] = [];
            for (const t of around[b]) {
                if (!alive[t]) continue;
                for (let k = 0; k < 3; k++) {
                    const c = lp[t * 3 + k];
                    if (c !== b && seen[c] !== fresh) { seen[c] = fresh; list.push(c); }
                }
            }
            for (const c of list) findBest(c);
        }

        const out = new Uint32Array(left * 3);
        const outMaterials = materials ? new Uint16Array(left) : null;
        let n = 0;
        for (let t = 0; t < T; t++) {
            if (!alive[t]) continue;
            if (outMaterials) outMaterials[n / 3] = materials![t];
            out[n++] = gv[t * 3]; out[n++] = gv[t * 3 + 1]; out[n++] = gv[t * 3 + 2];
        }
        return { indices: out, materials: outMaterials, error };
    }
}
