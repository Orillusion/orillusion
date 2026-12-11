import { GeometryBase, MeshRenderer, Object3D, VertexAttributeName } from '@orillusion/core';
import { ClusterBuilder, ClusterBuildOptions } from './ClusterBuilder';
import { ClusterMesh } from './ClusterMesh';

/**
 * Build a {@link ClusterMesh} from a geometry of the engine: its positions, normals and
 * first set of texture coordinates, all sub-geometries together.
 */
export function clusterMeshFromGeometry(geometry: GeometryBase, options?: ClusterBuildOptions): ClusterMesh {
    const data = (name: string) => geometry.getAttribute(name)?.data as any;
    const positions = data(VertexAttributeName.position);
    const indices = data(VertexAttributeName.indices);
    if (!positions || !indices) throw new Error('clusterMeshFromGeometry: the geometry has no positions or no indices');
    return ClusterBuilder.build({
        positions: positions instanceof Float32Array ? positions : new Float32Array(positions),
        normals: data(VertexAttributeName.normal),
        uvs: data(VertexAttributeName.uv),
        indices,
    }, options);
}

/**
 * Build a {@link ClusterMesh} from everything the mesh renderers under `root` draw — a
 * loaded model, say — as one mesh in the space of `root`. Materials are not kept.
 */
export function clusterMeshFromObject(root: Object3D, options?: ClusterBuildOptions): ClusterMesh {
    const renderers = root.getComponents(MeshRenderer, [], true).filter(r => r.geometry);
    root.transform.updateWorldMatrix(true);
    const toRoot = invert(root.transform.worldMatrix.rawData);
    const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
    let vertexCount = 0;
    for (const renderer of renderers) {
        const geometry = renderer.geometry;
        const p = geometry.getAttribute(VertexAttributeName.position)?.data as ArrayLike<number>;
        const index = geometry.getAttribute(VertexAttributeName.indices)?.data as ArrayLike<number>;
        if (!p || !index) continue;
        const n = geometry.getAttribute(VertexAttributeName.normal)?.data as ArrayLike<number>;
        const uv = geometry.getAttribute(VertexAttributeName.uv)?.data as ArrayLike<number>;
        renderer.transform.updateWorldMatrix(true);
        const m = multiply(toRoot, renderer.transform.worldMatrix.rawData);
        // Normals go by the inverse transpose: the cofactors of the upper 3 x 3.
        const c = [
            m[5] * m[10] - m[6] * m[9], m[6] * m[8] - m[4] * m[10], m[4] * m[9] - m[5] * m[8],
            m[2] * m[9] - m[1] * m[10], m[0] * m[10] - m[2] * m[8], m[1] * m[8] - m[0] * m[9],
            m[1] * m[6] - m[2] * m[5], m[2] * m[4] - m[0] * m[6], m[0] * m[5] - m[1] * m[4],
        ];
        const mirrored = m[0] * c[0] + m[1] * c[1] + m[2] * c[2] < 0;
        const count = Math.floor(p.length / 3);
        for (let i = 0; i < count; i++) {
            const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
            positions.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
            const a = n ? n[i * 3] : 0, b = n ? n[i * 3 + 1] : 1, d = n ? n[i * 3 + 2] : 0;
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
        }
        vertexCount += count;
    }
    return ClusterBuilder.build({
        positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices),
    }, options);
}

function multiply(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
    const out = new Float64Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
        out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
    return out;
}

/** The inverse of an affine matrix (last row 0 0 0 1); the identity for one that has none. */
function invert(m: ArrayLike<number>): Float64Array {
    const c00 = m[5] * m[10] - m[6] * m[9], c01 = m[6] * m[8] - m[4] * m[10], c02 = m[4] * m[9] - m[5] * m[8];
    const det = m[0] * c00 + m[1] * c01 + m[2] * c02;
    const out = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    if (!det) return out;
    const d = 1 / det;
    out[0] = c00 * d; out[1] = (m[2] * m[9] - m[1] * m[10]) * d; out[2] = (m[1] * m[6] - m[2] * m[5]) * d;
    out[4] = c01 * d; out[5] = (m[0] * m[10] - m[2] * m[8]) * d; out[6] = (m[2] * m[4] - m[0] * m[6]) * d;
    out[8] = c02 * d; out[9] = (m[1] * m[8] - m[0] * m[9]) * d; out[10] = (m[0] * m[5] - m[1] * m[4]) * d;
    out[12] = -(out[0] * m[12] + out[4] * m[13] + out[8] * m[14]);
    out[13] = -(out[1] * m[12] + out[5] * m[13] + out[9] * m[14]);
    out[14] = -(out[2] * m[12] + out[6] * m[13] + out[10] * m[14]);
    return out;
}
