import { GPUFrustumCull_cs } from '../../../assets/shader/compute/GPUFrustumCull_cs';
import { ShaderLib } from '../../../assets/shader/ShaderLib';
import { Camera3D } from '../../../core/Camera3D';
import { RenderNode } from '../../../components/renderer/RenderNode';
import { Context3D, bindCtx } from '../../graphics/webGpu/Context3D';
import { ComputeShader } from '../../graphics/webGpu/shader/ComputeShader';
import { StorageGPUBuffer } from '../../graphics/webGpu/core/buffer/StorageGPUBuffer';
import { UniformGPUBuffer } from '../../graphics/webGpu/core/buffer/UniformGPUBuffer';
import { GPUCullDraws, GPUCullSystem } from './GPUCullSystem';

/**
 * The draw slots of a {@link GPUCullSystem} culled for one more camera — a
 * shadow camera. It shares the system's slot table and bounds and owns the
 * indirect commands of its camera, so a pass drawing from that camera can
 * use `drawIndexedIndirect` like the passes of the view camera do.
 *
 * Only the four side planes of the camera are tested. What lies between a
 * light and its shadow frustum still has to cast into it, and nothing is
 * known here about how a shadow camera places its near and far planes.
 *
 * Get one from {@link GPUCullSystem.viewFor}.
 *
 * @group GFX
 */
export class GPUCullView implements GPUCullDraws {
    private readonly _settings = new ArrayBuffer(GPUCullSystem.SETTINGS_WORDS * 4);
    private readonly _settingsF32 = new Float32Array(this._settings);
    private readonly _settingsU32 = new Uint32Array(this._settings);
    private readonly _zero = new Uint32Array(1);

    private _settingsBuffer: UniformGPUBuffer | null = null;
    private _visibilityBuffer: StorageGPUBuffer | null = null;
    private _drawCmdsBuffer: StorageGPUBuffer | null = null;
    private _drawCountBuffer: StorageGPUBuffer | null = null;
    private _compute: ComputeShader | null = null;
    /** The system's metadata buffer the outputs were sized and bound for. */
    private _meshes: StorageGPUBuffer | null = null;

    private _camera: Camera3D | null = null;
    private _syncId: number = -1;

    constructor(private readonly _system: GPUCullSystem, private readonly _ctx: Context3D) { }

    public get drawCmdsBuffer(): StorageGPUBuffer | null { return this._drawCmdsBuffer; }
    public get visibilityBuffer(): StorageGPUBuffer | null { return this._visibilityBuffer; }
    public get drawCountBuffer(): StorageGPUBuffer | null { return this._drawCountBuffer; }
    public get structureVersion(): number { return this._system.structureVersion; }
    public get culledCamera(): Camera3D | null { return this._syncId === this._system.syncId ? this._camera : null; }

    public getDrawOffset(node: RenderNode, drawIndex: number, camera: Camera3D): number {
        if (this._camera !== camera || this._syncId !== this._system.syncId) return -1;
        return this._system.slotOffset(node, drawIndex);
    }

    /**
     * Cull the slots the system synced and uploaded this frame for `camera`.
     * Call after {@link GPUCullSystem.execute}, with the camera posed.
     */
    public execute(camera: Camera3D): void {
        const system = this._system;
        const meshes = system.meshMetadataBuffer;
        this._camera = null;
        if (system.meshCount === 0 || !meshes) return;
        if (meshes !== this._meshes) this._createBuffers(meshes);

        // Side planes as in Frustum.update; near and far stay open.
        const m = camera.pvMatrix.rawData, f32 = this._settingsF32;
        for (let p = 0; p < 4; p++) {
            const axis = p >> 1, sign = p & 1 ? 1 : -1;
            const x = m[3] + sign * m[axis], y = m[7] + sign * m[4 + axis], z = m[11] + sign * m[8 + axis], w = m[15] + sign * m[12 + axis];
            const length = Math.sqrt(x * x + y * y + z * z) || 1;
            f32[p * 4 + 0] = x / length; f32[p * 4 + 1] = y / length; f32[p * 4 + 2] = z / length; f32[p * 4 + 3] = w / length;
        }
        for (let p = 4; p < 6; p++) {
            f32[p * 4 + 0] = f32[p * 4 + 1] = f32[p * 4 + 2] = 0; f32[p * 4 + 3] = 1;
        }
        this._settingsU32[24] = system.meshCount;
        this._settingsU32[25] = 0;
        this._settingsU32[26] = 1;

        const queue = this._ctx.device.queue;
        queue.writeBuffer(this._settingsBuffer!.buffer, 0, this._settings);
        queue.writeBuffer(this._drawCountBuffer!.buffer, 0, this._zero);
        const gpu = this._ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        gpu.computeCommand(command, [this._compute!]);
        gpu.endCommandEncoder(command);
        this._camera = camera;
        this._syncId = system.syncId;
    }

    private _createBuffers(meshes: StorageGPUBuffer): void {
        const ctx = this._ctx, capacity = this._system.capacity;
        for (const b of [this._visibilityBuffer, this._drawCmdsBuffer]) b?.destroy();
        const bound = <T extends { _boundCtx: Context3D | null }>(b: T): T => { bindCtx(b, ctx); return b; };
        this._settingsBuffer ??= bound(new UniformGPUBuffer(GPUCullSystem.SETTINGS_WORDS));
        this._drawCountBuffer ??= bound(new StorageGPUBuffer(1, GPUBufferUsage.COPY_SRC));
        this._visibilityBuffer = bound(new StorageGPUBuffer(capacity, GPUBufferUsage.COPY_SRC));
        this._drawCmdsBuffer = bound(new StorageGPUBuffer(capacity * 5, GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC));

        ShaderLib.register('GPUFrustumCull_cs', GPUFrustumCull_cs);
        const compute = this._compute = new ComputeShader(GPUFrustumCull_cs);
        compute.setUniformBuffer('cullSettings', this._settingsBuffer);
        compute.setStorageBuffer('meshes', meshes);
        compute.setStorageBuffer('visibility', this._visibilityBuffer);
        compute.setStorageBuffer('drawCmds', this._drawCmdsBuffer);
        compute.setStorageBuffer('drawCount', this._drawCountBuffer);
        compute.workerSizeX = Math.max(1, Math.ceil(capacity / 64));
        compute.workerSizeY = 1;
        compute.workerSizeZ = 1;
        this._meshes = meshes;
    }

    public destroy(): void {
        for (const b of [this._visibilityBuffer, this._drawCmdsBuffer, this._drawCountBuffer, this._settingsBuffer]) b?.destroy();
        this._visibilityBuffer = this._drawCmdsBuffer = this._drawCountBuffer = null;
        this._settingsBuffer = null;
        this._compute = null;
        this._meshes = null;
        this._camera = null;
    }
}
