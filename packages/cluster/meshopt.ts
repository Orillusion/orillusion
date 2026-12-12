// The simplifier of meshoptimizer (https://github.com/zeux/meshoptimizer) for the builder.
// A module of its own: only what imports it loads the library.
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import type { ClusterSimplifier } from './ClusterBuilder';

/** Floats of a vertex of a cluster mesh: CLUSTER_VERTEX_STRIDE, which would bring the whole mesh module along. */
const STRIDE = 8;

export interface MeshoptSimplifierOptions {
    /**
     * What a turn of the normal counts for, next to a move of the surface. With 0 the
     * shape alone counts: the fewest triangles, and bumps smaller than the error allowed
     * go, with the shading they gave. A weight keeps them longer: the error reported is
     * larger and more triangles are drawn. Default 0.1.
     */
    normalWeight?: number;
    /**
     * A round takes half the triangles out of a group, unless that costs more than this
     * many times the error of taking out a quarter: then only the quarter goes. A lower
     * number makes more levels, a larger file, and fewer triangles drawn from far away.
     * Default 2; 0 always takes half.
     */
    maxErrorStep?: number;
}

/**
 * A simplifier for {@link ClusterBuilder.build} that runs meshoptimizer's: several times
 * faster than the builder's own, and with levels that need fewer triangles from far away.
 *
 * ```ts
 * import { meshoptSimplifier } from '@orillusion/cluster/meshopt';
 * const mesh = ClusterBuilder.build(input, { simplifier: await meshoptSimplifier() });
 * ```
 *
 * The library is WebAssembly and takes a moment to start, hence the promise.
 */
export async function meshoptSimplifier(options: MeshoptSimplifierOptions = {}): Promise<ClusterSimplifier> {
    if (!MeshoptSimplifier.supported) throw new Error('meshoptSimplifier: WebAssembly is not available');
    await MeshoptSimplifier.ready;
    const weight = options.normalWeight ?? 0.1;
    const weights = weight > 0 ? [weight, weight, weight] : [];
    const maxErrorStep = options.maxErrorStep ?? 2;
    const localOf = new Map<number, number>(), materialAt = new Map<string, number>();
    return group => {
        const { indices, materials, vertices, locked, target } = group;
        // The vertices the group uses, numbered from 0. Where it has several materials, a
        // vertex is taken once for each, so that no triangle has corners of two.
        localOf.clear();
        const local = new Uint32Array(indices.length);
        const source: number[] = [], materialOf: number[] = [];
        for (let i = 0; i < indices.length; i++) {
            const material = materials ? materials[(i / 3) | 0] : 0;
            const key = indices[i] * 65536 + material;
            let l = localOf.get(key);
            if (l === undefined) {
                l = source.length;
                source.push(indices[i]);
                materialOf.push(material);
                localOf.set(key, l);
            }
            local[i] = l;
        }
        const count = source.length;
        const positions = new Float32Array(count * 3), normals = new Float32Array(count * weights.length), lock = new Uint8Array(count);
        for (let l = 0; l < count; l++) {
            const o = source[l] * STRIDE;
            positions[l * 3] = vertices[o]; positions[l * 3 + 1] = vertices[o + 1]; positions[l * 3 + 2] = vertices[o + 2];
            if (weights.length) { normals[l * 3] = vertices[o + 3]; normals[l * 3 + 1] = vertices[o + 4]; normals[l * 3 + 2] = vertices[o + 5]; }
            lock[l] = locked[source[l]];
        }
        if (materials) {
            // A place where two materials meet is on the line between them: 2 has the
            // simplifier keep that line, moving along it and not across.
            materialAt.clear();
            const place = (l: number) => positions[l * 3] + ',' + positions[l * 3 + 1] + ',' + positions[l * 3 + 2];
            for (let l = 0; l < count; l++) {
                const key = place(l), other = materialAt.get(key);
                if (other === undefined) materialAt.set(key, materialOf[l]);
                else if (other !== materialOf[l]) materialAt.set(key, -1);
            }
            for (let l = 0; l < count; l++) if (materialAt.get(place(l)) === -1) lock[l] |= 2;
        }
        const goal = Math.min(local.length, Math.max(0, Math.floor(target)) * 3);
        // No limit to the error: the builder asks for a number of triangles and takes the
        // error as it comes. Permissive: a seam of normals or uvs does not hold a vertex in
        // place. Models with a vertex for every corner would not get coarser at all.
        const flags: ['ErrorAbsolute', 'Permissive'] = ['ErrorAbsolute', 'Permissive'];
        const simplify = (to: number) => MeshoptSimplifier.simplifyWithAttributes(local, positions, 3, normals, weights.length, weights, lock, to, 1e18, flags);
        let [left, error] = simplify(goal);
        // Where the second quarter costs far more than the first, the group is held by its
        // outline: the quarter is a level too, and the next round cuts the groups differently.
        const mildGoal = Math.floor(local.length / 4) * 3;
        if (maxErrorStep > 0 && left.length < local.length && mildGoal > goal) {
            const [mild, mildError] = simplify(mildGoal);
            if (mild.length <= local.length * 0.8 && error > mildError * maxErrorStep) { left = mild; error = mildError; }
        }
        if (left.length >= local.length) return null;
        const out = new Uint32Array(left.length);
        const outMaterials = materials ? new Uint16Array(left.length / 3) : null;
        for (let i = 0; i < left.length; i++) out[i] = source[left[i]];
        if (outMaterials) {
            for (let t = 0; t < outMaterials.length; t++) {
                const material = materialOf[left[t * 3]];
                // Not to be: better no coarser level here than a triangle in the wrong material.
                if (materialOf[left[t * 3 + 1]] !== material || materialOf[left[t * 3 + 2]] !== material) return null;
                outMaterials[t] = material;
            }
        }
        return { indices: out, materials: outMaterials, error };
    };
}
