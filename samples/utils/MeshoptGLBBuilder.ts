/**
 * In-memory .glb files for EXT_meshopt_compression and EXT_mesh_gpu_instancing,
 * used by the loader sample and the loader tests. Every builder can also emit
 * the plain (uncompressed / non-instanced) equivalent of the same content, so
 * the two can be compared.
 */
import { MeshoptEncoder } from '@orillusion/meshopt/meshopt_encoder.module';
import { buildGLB } from './GLBBuilder';

export interface MeshData {
    position: Float32Array;
    normal: Float32Array;
    uv: Float32Array;
    indices: Uint32Array;
}

/** UV sphere, counter-clockwise triangles seen from outside. */
export function sphereData(radius: number, segments: number, center: number[] = [0, 0, 0]): MeshData {
    const cols = segments + 1, rows = segments + 1, n = cols * rows;
    const position = new Float32Array(n * 3), normal = new Float32Array(n * 3), uv = new Float32Array(n * 2);
    for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
            const i = y * cols + x;
            const theta = (x / segments) * Math.PI * 2, phi = (y / segments) * Math.PI;
            const nx = Math.sin(phi) * Math.cos(theta), ny = Math.cos(phi), nz = Math.sin(phi) * Math.sin(theta);
            normal.set([nx, ny, nz], i * 3);
            position.set([center[0] + nx * radius, center[1] + ny * radius, center[2] + nz * radius], i * 3);
            uv.set([x / segments, y / segments], i * 2);
        }
    }
    const indices = new Uint32Array(segments * segments * 6);
    let o = 0;
    for (let y = 0; y < segments; y++) {
        for (let x = 0; x < segments; x++) {
            const a = y * cols + x, b = a + cols, c = a + 1, d = b + 1;
            indices[o++] = a; indices[o++] = c; indices[o++] = b;
            indices[o++] = c; indices[o++] = d; indices[o++] = b;
        }
    }
    return { position, normal, uv, indices };
}

/** Box with 4 vertices per face, counter-clockwise triangles seen from outside. */
export function boxData(width: number, height: number, depth: number, center: number[] = [0, 0, 0]): MeshData {
    // [normal, u, v] with u × v = normal
    const faces = [
        [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
        [[0, 1, 0], [0, 0, 1], [1, 0, 0]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
        [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
    ];
    const half = [width / 2, height / 2, depth / 2];
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const position = new Float32Array(72), normal = new Float32Array(72), uv = new Float32Array(48), indices = new Uint32Array(36);
    faces.forEach(([nrm, u, v], f) => {
        corners.forEach(([su, sv], k) => {
            const i = f * 4 + k;
            for (let a = 0; a < 3; a++) position[i * 3 + a] = center[a] + (nrm[a] + u[a] * su + v[a] * sv) * half[a];
            normal.set(nrm, i * 3);
            uv.set([(su + 1) / 2, (sv + 1) / 2], i * 2);
        });
        indices.set([f * 4, f * 4 + 1, f * 4 + 2, f * 4, f * 4 + 2, f * 4 + 3], f * 6);
    });
    return { position, normal, uv, indices };
}

type MeshoptMode = 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
const align4 = (n: number) => (n + 3) & ~3;

/**
 * Collects buffer views and accessors. With `meshopt` every view is stored
 * compressed in buffer 0 and declared against a data-less fallback buffer 1,
 * as EXT_meshopt_compression prescribes.
 */
class GLBWriter {
    private chunks: Uint8Array[] = [];
    private length = 0;
    private fallbackLength = 0;
    public views: any[] = [];
    public accessors: any[] = [];

    constructor(public readonly meshopt: boolean) { }

    private append(bytes: Uint8Array): number {
        const offset = this.length;
        const padded = new Uint8Array(align4(bytes.length));
        padded.set(bytes);
        this.chunks.push(padded);
        this.length += padded.length;
        return offset;
    }

    /**
     * @param data `count` elements of `stride` bytes; already filter-encoded when `filter` is given
     */
    public view(data: ArrayBufferView, count: number, stride: number, mode: MeshoptMode, filter?: string): number {
        const raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (raw.length !== count * stride) throw new Error(`view: ${raw.length} bytes for ${count} x ${stride}`);
        const view: any = {};
        if (this.meshopt) {
            const encoded = MeshoptEncoder.encodeGltfBuffer(raw, count, stride, mode);
            const ext: any = { buffer: 0, byteOffset: this.append(encoded), byteLength: encoded.length, byteStride: stride, count, mode };
            if (filter) ext.filter = filter;
            view.buffer = 1;
            view.byteOffset = this.fallbackLength;
            view.byteLength = raw.length;
            view.extensions = { EXT_meshopt_compression: ext };
            this.fallbackLength += align4(raw.length);
        } else {
            view.buffer = 0;
            view.byteOffset = this.append(raw);
            view.byteLength = raw.length;
        }
        if (mode === 'ATTRIBUTES') view.byteStride = stride;
        this.views.push(view);
        return this.views.length - 1;
    }

    public accessor(bufferView: number, componentType: number, count: number, type: string, extra: any = {}): number {
        this.accessors.push({ bufferView, componentType, count, type, ...extra });
        return this.accessors.length - 1;
    }

    public finish(json: any, extensionsUsed: string[] = [], extensionsRequired: string[] = []): Blob {
        const bin = new Uint8Array(this.length);
        let o = 0;
        for (const c of this.chunks) { bin.set(c, o); o += c.length; }
        json.bufferViews = this.views;
        json.accessors = this.accessors;
        json.buffers = [{ byteLength: bin.byteLength }];
        if (this.meshopt) {
            json.buffers.push({ byteLength: this.fallbackLength, extensions: { EXT_meshopt_compression: { fallback: true } } });
            extensionsUsed = [...extensionsUsed, 'EXT_meshopt_compression'];
            extensionsRequired = [...extensionsRequired, 'EXT_meshopt_compression'];
        }
        if (extensionsUsed.length) json.extensionsUsed = extensionsUsed;
        if (extensionsRequired.length) json.extensionsRequired = extensionsRequired;
        return buildGLB(json, bin.buffer);
    }
}

const FLOAT = 5126, BYTE = 5120, SHORT = 5122, UNSIGNED_SHORT = 5123, UNSIGNED_INT = 5125;

function bounds(position: Float32Array): { min: number[]; max: number[] } {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < position.length; i++) {
        min[i % 3] = Math.min(min[i % 3], position[i]);
        max[i % 3] = Math.max(max[i % 3], position[i]);
    }
    return { min, max };
}

/** Float position / normal / uv and indices of `width` bytes, each in its own view. */
function plainPrimitive(w: GLBWriter, mesh: MeshData, indexMode: MeshoptMode, indexBytes: 2 | 4, material: number): any {
    const n = mesh.position.length / 3;
    const indices = indexBytes === 2 ? new Uint16Array(mesh.indices) : mesh.indices;
    return {
        attributes: {
            POSITION: w.accessor(w.view(mesh.position, n, 12, 'ATTRIBUTES'), FLOAT, n, 'VEC3', bounds(mesh.position)),
            NORMAL: w.accessor(w.view(mesh.normal, n, 12, 'ATTRIBUTES'), FLOAT, n, 'VEC3'),
            TEXCOORD_0: w.accessor(w.view(mesh.uv, n, 8, 'ATTRIBUTES'), FLOAT, n, 'VEC2'),
        },
        indices: w.accessor(w.view(indices, indices.length, indexBytes, indexMode), indexBytes === 2 ? UNSIGNED_SHORT : UNSIGNED_INT, indices.length, 'SCALAR'),
        material,
    };
}

export interface MeshoptDemoInfo {
    blob: Blob;
    /** Source data of the sphere (node `FilteredSphere`). */
    sphere: MeshData;
    /** Source data of the box (node `LosslessBox`). */
    box: MeshData;
    /** Size of the binary chunk in bytes. */
    binBytes: number;
}

/**
 * Two meshes that together use every mode and the vertex filters of the
 * extension when `meshopt` is true:
 *
 *  - `FilteredSphere`: POSITION float + EXPONENTIAL filter (15 bit mantissa),
 *    NORMAL int8 + OCTAHEDRAL filter, TEXCOORD_0 normalized uint16 without
 *    filter, uint16 indices in TRIANGLES mode. Lossy by design.
 *  - `LosslessBox`: float attributes without filter and uint32 indices in
 *    INDICES mode, which decode to exactly the source bytes.
 *
 * With `meshopt` false the same two meshes are written as plain float data.
 */
export async function buildMeshoptDemoGLB(meshopt: boolean, segments: number = 24): Promise<MeshoptDemoInfo> {
    await MeshoptEncoder.ready;
    const w = new GLBWriter(meshopt);
    const sphere = sphereData(1.5, segments), box = boxData(2, 2, 2);

    let spherePrimitive: any;
    if (meshopt) {
        const n = sphere.position.length / 3;
        const normal4 = new Float32Array(n * 4), uv16 = new Uint16Array(n * 2), idx16 = new Uint16Array(sphere.indices);
        for (let i = 0; i < n; i++) normal4.set(sphere.normal.subarray(i * 3, i * 3 + 3), i * 4);
        for (let i = 0; i < uv16.length; i++) uv16[i] = Math.round(sphere.uv[i] * 65535);
        spherePrimitive = {
            attributes: {
                POSITION: w.accessor(w.view(MeshoptEncoder.encodeFilterExp(sphere.position, n, 12, 15), n, 12, 'ATTRIBUTES', 'EXPONENTIAL'), FLOAT, n, 'VEC3', bounds(sphere.position)),
                NORMAL: w.accessor(w.view(MeshoptEncoder.encodeFilterOct(normal4, n, 4, 8), n, 4, 'ATTRIBUTES', 'OCTAHEDRAL'), BYTE, n, 'VEC3', { normalized: true }),
                TEXCOORD_0: w.accessor(w.view(uv16, n, 4, 'ATTRIBUTES'), UNSIGNED_SHORT, n, 'VEC2', { normalized: true }),
            },
            indices: w.accessor(w.view(idx16, idx16.length, 2, 'TRIANGLES'), UNSIGNED_SHORT, idx16.length, 'SCALAR'),
            material: 0,
        };
    } else {
        spherePrimitive = plainPrimitive(w, sphere, 'TRIANGLES', 2, 0);
    }
    const boxPrimitive = plainPrimitive(w, box, 'INDICES', 4, 1);

    const json: any = {
        asset: { version: '2.0', generator: 'orillusion-samples MeshoptGLBBuilder' },
        scene: 0,
        scenes: [{ nodes: [0, 1] }],
        nodes: [
            { name: 'FilteredSphere', mesh: 0, translation: [-2, 0, 0] },
            { name: 'LosslessBox', mesh: 1, translation: [2, 0, 0], rotation: [0.1913417, 0.4619398, 0, 0.8660254] },
        ],
        meshes: [
            { name: 'SphereMesh', primitives: [spherePrimitive] },
            { name: 'BoxMesh', primitives: [boxPrimitive] },
        ],
        materials: [
            { name: 'Sphere_Teal', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.6, 0.6, 1], metallicFactor: 0, roughnessFactor: 0.4 } },
            { name: 'Box_Orange', pbrMetallicRoughness: { baseColorFactor: [0.9, 0.45, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
        ],
    };
    const blob = w.finish(json, meshopt ? ['KHR_mesh_quantization'] : [], meshopt ? ['KHR_mesh_quantization'] : []);
    return { blob, sphere, box, binBytes: json.buffers[0].byteLength };
}

export interface InstancingDemoInfo {
    blob: Blob;
    count: number;
    /** xyz per instance */
    translation: Float32Array;
    /** unit quaternion xyzw per instance */
    rotation: Float32Array;
    /** xyz per instance */
    scale: Float32Array;
    /** Transform of the node that owns the instances. */
    nodeTranslation: number[];
    nodeRotation: number[];
    /** Primitives of the instanced mesh. */
    primitives: number;
}

export interface InstancingDemoOptions {
    columns?: number;
    rows?: number;
    /** true: one node with EXT_mesh_gpu_instancing; false: one child node per instance. */
    instanced?: boolean;
    /** Compress all views with meshopt; ROTATION then uses int16 + QUATERNION filter. */
    meshopt?: boolean;
    /** Add a KHR_materials_variants variant "green" that gives the boxes a green material. */
    variants?: boolean;
}

/**
 * A grid of `columns × rows` copies of a two-primitive mesh (a box with a
 * small sphere on top), each with its own translation, rotation and
 * non-uniform scale, under a node that is itself moved and rotated. One more
 * plain node (`Single`) uses the same mesh, and so the same materials,
 * without instancing.
 */
export async function buildInstancingDemoGLB(options: InstancingDemoOptions = {}): Promise<InstancingDemoInfo> {
    const { columns = 6, rows = 3, instanced = true, meshopt = false, variants = false } = options;
    if (meshopt) await MeshoptEncoder.ready;
    const w = new GLBWriter(meshopt);
    const count = columns * rows;

    const translation = new Float32Array(count * 3), rotation = new Float32Array(count * 4), scale = new Float32Array(count * 3);
    const axis = [Math.SQRT1_2, Math.SQRT1_2, 0];
    for (let i = 0; i < count; i++) {
        const c = i % columns, r = Math.floor(i / columns);
        translation.set([(c - (columns - 1) / 2) * 1.4, (r - (rows - 1) / 2) * 1.5, Math.sin(i) * 0.5], i * 3);
        const half = i * 0.37 / 2, s = Math.sin(half);
        rotation.set([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)], i * 4);
        const k = 0.6 + 0.4 * ((i * 7) % 5) / 4;
        scale.set([k, k * 0.75, k], i * 3);
    }
    const nodeTranslation = [0.3, -0.2, 0];
    const nodeRotation = [0, 0, Math.sin(0.1), Math.cos(0.1)];        // 0.2 rad about Z

    const box = boxData(0.7, 0.7, 0.7), ball = sphereData(0.25, 12, [0, 0.6, 0]);
    const json: any = {
        asset: { version: '2.0', generator: 'orillusion-samples MeshoptGLBBuilder' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        meshes: [{ name: 'Totem', primitives: [plainPrimitive(w, box, 'TRIANGLES', 2, 0), plainPrimitive(w, ball, 'TRIANGLES', 2, 1)] }],
        materials: [
            { name: 'Totem_Red', pbrMetallicRoughness: { baseColorFactor: [0.85, 0.15, 0.12, 1], metallicFactor: 0, roughnessFactor: 0.5 } },
            { name: 'Totem_Blue', pbrMetallicRoughness: { baseColorFactor: [0.15, 0.3, 0.9, 1], metallicFactor: 0, roughnessFactor: 0.3 } },
        ],
    };

    const used: string[] = [];
    if (variants) {
        json.materials.push({ name: 'Totem_Green', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.8, 0.2, 1], metallicFactor: 0, roughnessFactor: 0.5 } });
        json.extensions = { KHR_materials_variants: { variants: [{ name: 'green' }] } };
        json.meshes[0].primitives[0].extensions = { KHR_materials_variants: { mappings: [{ material: 2, variants: [0] }] } };
    }
    if (instanced) {
        const attributes: any = {
            TRANSLATION: w.accessor(w.view(translation, count, 12, 'ATTRIBUTES'), FLOAT, count, 'VEC3'),
            SCALE: w.accessor(w.view(scale, count, 12, 'ATTRIBUTES'), FLOAT, count, 'VEC3'),
        };
        attributes.ROTATION = meshopt
            ? w.accessor(w.view(MeshoptEncoder.encodeFilterQuat(rotation, count, 8, 12), count, 8, 'ATTRIBUTES', 'QUATERNION'), SHORT, count, 'VEC4', { normalized: true })
            : w.accessor(w.view(rotation, count, 16, 'ATTRIBUTES'), FLOAT, count, 'VEC4');
        json.nodes = [{ name: 'Totems', mesh: 0, translation: nodeTranslation, rotation: nodeRotation, extensions: { EXT_mesh_gpu_instancing: { attributes } } }];
        used.push('EXT_mesh_gpu_instancing');
    } else {
        json.nodes = [{ name: 'Totems', translation: nodeTranslation, rotation: nodeRotation, children: [] }];
        for (let i = 0; i < count; i++) {
            json.nodes[0].children.push(i + 1);
            json.nodes.push({
                name: 'Totem_' + i, mesh: 0,
                translation: Array.from(translation.subarray(i * 3, i * 3 + 3)),
                rotation: Array.from(rotation.subarray(i * 4, i * 4 + 4)),
                scale: Array.from(scale.subarray(i * 3, i * 3 + 3)),
            });
        }
    }
    json.scenes[0].nodes.push(json.nodes.length);
    json.nodes.push({ name: 'Single', mesh: 0, translation: [0, 3.6, 0], scale: [1.6, 1.6, 1.6] });
    // Instancing is required to show the scene at all; variants are optional to a reader.
    const blob = w.finish(json, variants ? [...used, 'KHR_materials_variants'] : used, used);
    return { blob, count, translation, rotation, scale, nodeTranslation, nodeRotation, primitives: 2 };
}
