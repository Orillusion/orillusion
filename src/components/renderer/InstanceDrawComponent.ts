import { RTResourceMap } from "../../gfx/renderJob/frame/RTResourceMap";
import { RenderContext } from "../../gfx/renderJob/passRenderer/RenderContext";
import { MeshRenderer } from "./MeshRenderer";
import { RenderNode } from "./RenderNode";
import { StorageGPUBuffer } from "../../gfx/graphics/webGpu/core/buffer/StorageGPUBuffer";
import { View3D } from "../../core/View3D";
import { RendererPassState } from "../../gfx/renderJob/passRenderer/state/RendererPassState";
import { PassType } from "../../gfx/renderJob/passRenderer/state/PassType";
import { ClusterLightingBuffer } from "../../gfx/renderJob/passRenderer/cluster/ClusterLightingBuffer";
import { ComponentCollect } from "../../gfx/renderJob/collect/ComponentCollect";
import { GlobalBindGroup } from "../../gfx/graphics/webGpu/core/bindGroups/GlobalBindGroup";
import { InstanceCull_cs } from "../../assets/shader/compute/InstanceCull_cs";
import type { Camera3D } from "../../core/Camera3D";
import type { Context3D } from "../../gfx/graphics/webGpu/Context3D";
import { Time } from "../../util/Time";

/** What one group needs to have its instances culled on the GPU for one camera. */
interface InstanceCullRegion {
    /** `drawIndexedIndirect` arguments, one set per sub-mesh; counted up by the compute pass. */
    args: GPUBuffer;
    bindGroup: GPUBindGroup | null;
    /** The buffers `bindGroup` was made for. */
    models: GPUBuffer | null;
    ids: GPUBuffer | null;
}

interface InstanceCullGroup {
    /** One per camera the group is culled for in a frame; the view camera's comes first. */
    regions: InstanceCullRegion[];
    template: Uint32Array;
    settings: GPUBuffer;
    settingsData: ArrayBuffer;
    subMeshes: number;
}

/**
 * Batches child {@link MeshRenderer}s that share the same geometry and
 * materials into GPU instanced draw calls. On start it groups the renderers
 * by a geometry+material key, uploads their world-matrix indices into a
 * storage buffer, and issues one instanced draw per group.
 * @group Components
 */
export class InstanceDrawComponent extends RenderNode {

    private _keyRenderGroup: Map<string, MeshRenderer[]>;
    private _keyBufferGroup: Map<string, StorageGPUBuffer>;
    private _keyIdsGroup: Map<string, number[]>;
    /** Every matrix-id buffer made so far, by group key; see {@link reset}. */
    private _buffers: Map<string, StorageGPUBuffer> = new Map();

    constructor() {
        super();
    }

    /** Initialize the internal grouping maps. */
    public init(param?: any): void {
        this._keyRenderGroup = new Map<string, MeshRenderer[]>();
        this._keyBufferGroup = new Map<string, StorageGPUBuffer>();
        this._keyIdsGroup = new Map<string, number[]>();
    }

    /**
     * Collect child mesh renderers, group them by geometry+material key,
     * disable their individual rendering, and upload per-instance matrix
     * index buffers.
     */
    public start(): void {
        this._started = true;

        let meshRenders: MeshRenderer[] = [];
        this.object3D.getComponents(MeshRenderer, meshRenders, true);

        // let idArray = new Int32Array(meshRenders.length);
        for (let i = 0; i < meshRenders.length; i++) {
            const mr = meshRenders[i];
            mr.transform.updateWorldMatrix(true);
            mr.enable = false;


            let key = mr.geometry.instanceID;
            for (let j = 0; j < mr.materials.length; j++) {
                const mat = mr.materials[j];
                key += mat.instanceID;
            }

            if (!this._keyRenderGroup.has(key)) {
                this._keyRenderGroup.set(key, [mr]);
                this._keyIdsGroup.set(key, [mr.transform.worldMatrix.index]);
            } else {
                this._keyRenderGroup.get(key).push(mr);
                this._keyIdsGroup.get(key).push(mr.transform.worldMatrix.index);
            }
        }

        // A buffer per group, as large as the group: its instances, and after them a region
        // for every camera the group can be culled for on the GPU in one frame (see
        // gpuCullInstances). Sized by every renderer under the component instead, a thousand
        // groups of a hundred thousand instances asked for gigabytes and the device was lost
        // where video memory is smaller (6 GB).
        this._keyRenderGroup.forEach((renderers, key) => {
            const words = renderers.length * (1 + this._cullCameras);
            // A group that comes back after a regrouping (a material variant selected again)
            // takes its buffer back instead of a new one, unless it has grown past what that
            // buffer holds. (That one is let go, not destroyed: bind groups of the frame in
            // flight still name it.)
            let matrixBuffer = this._buffers.get(key);
            if (matrixBuffer && matrixBuffer.memory.shareDataBuffer.byteLength < words * 4) {
                matrixBuffer = null;
            }
            if (!matrixBuffer) {
                matrixBuffer = new StorageGPUBuffer(words);
                matrixBuffer.visibility = GPUShaderStage.VERTEX;
                this._buffers.set(key, matrixBuffer);
            }
            this._keyBufferGroup.set(key, matrixBuffer);
        });

        this._keyBufferGroup.forEach((v, k) => {
            let ids = this._keyIdsGroup.get(k);
            let instanceMatrixBuffer = this._keyBufferGroup.get(k);
            instanceMatrixBuffer.setInt32Array("matrixIDs", new Int32Array(ids));
            instanceMatrixBuffer.apply();
        })
    }

    /**
     * Cameras a group can be culled for in one frame, first come first served: the view
     * camera, the shadow cameras (cascades, spot lights, six faces per point light), the
     * six faces of a reflection probe, scene captures. Further ones draw every instance.
     * Each costs four bytes per instance. Read when a component is created.
     */
    public static CULL_CAMERAS = 16;
    private readonly _cullCameras: number = InstanceDrawComponent.CULL_CAMERAS;

    private _cullGroups: Map<string, InstanceCullGroup> = new Map();
    /** Region of each camera culled for this frame. */
    private _culledCameras: Map<Camera3D, number> = new Map();
    private _culledFrame: number = -1;
    /** Instances the groups hold, as of the last {@link gpuCullInstances}. For tests and debugging. */
    public culledInstanceTotal: number = 0;

    /**
     * Cull the instances of every group against `camera` on the GPU. With
     * `setting.render.gpuCull` the passes call this before they draw: `GPUCullPass` for
     * the view camera, the shadow, probe and capture passes for each of their cameras. A pass that draws with
     * that camera later in the frame then draws the visible instances only, through
     * `drawIndexedIndirect`; passes of cameras nobody culled for draw every instance.
     *
     * An instance is tested by the bounding sphere of the group's geometry under its own
     * world matrix, so instances may move freely.
     *
     * @param sidePlanesOnly test the four side planes of the camera only. For shadow
     * cameras: what stands between the light and the frustum still casts into it.
     */
    public gpuCullInstances(view: View3D, camera: Camera3D, sidePlanesOnly: boolean = false): void {
        const ctx = view.engine3D.context3D;
        const setting = view.engine3D.setting;
        if (this._culledFrame !== Time.frame) {
            this._culledFrame = Time.frame;
            this._culledCameras.clear();
        }
        // Camera-relative and double precision matrices are not what the planes are in.
        if (!this.enable || (setting as any).useRTE || (setting as any).doublePrecision || this._keyRenderGroup.size === 0) return;
        let region = this._culledCameras.get(camera);
        if (region === undefined) {
            region = this._culledCameras.size;
            if (region >= this._cullCameras) return;
        }
        const device = ctx.device;
        const pipeline = ctx.cache(InstanceCull_cs, () => device.createComputePipeline({
            label: 'InstanceCull',
            layout: 'auto',
            compute: { module: device.createShaderModule({ label: 'InstanceCull', code: InstanceCull_cs }), entryPoint: 'CsMain' },
        }));
        const models = GlobalBindGroup.getModelMatrixBindGroup(ctx).matrixBufferDst.buffer;
        const m = camera.pvMatrix.rawData;
        const planeCount = sidePlanesOnly ? 4 : 6;
        const dispatches: { bindGroup: GPUBindGroup; count: number }[] = [];
        let total = 0;
        this._keyRenderGroup.forEach((renderers, key) => {
            const node = renderers[0];
            const geometry = node.geometry;
            const count = renderers.length;
            const subGeometries = geometry.subGeometries;
            const subMeshes = Math.max(node.materials.length, subGeometries.length);
            let group = this._cullGroups.get(key);
            if (!group || group.subMeshes !== subMeshes) {
                if (group) this._releaseCullGroup(group);
                group = {
                    regions: [],
                    template: new Uint32Array(subMeshes * 5),
                    settings: device.createBuffer({ label: 'InstanceCull settings', size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
                    settingsData: new ArrayBuffer(128),
                    subMeshes,
                };
                this._cullGroups.set(key, group);
            }
            const slot = group.regions[region!] ??= {
                args: device.createBuffer({ label: 'InstanceCull args', size: subMeshes * 20, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
                bindGroup: null, models: null, ids: null,
            };
            // This camera's region of the index buffer follows the instances themselves.
            const offset = count * (region! + 1);
            for (let i = 0; i < subMeshes; i++) {
                const lod = subGeometries[i >= subGeometries.length ? 0 : i].lodLevels[node.lodLevel];
                group.template[i * 5 + 0] = lod.indexCount;
                group.template[i * 5 + 1] = 0;
                group.template[i * 5 + 2] = lod.indexStart;
                group.template[i * 5 + 3] = 0;
                group.template[i * 5 + 4] = offset;
            }
            device.queue.writeBuffer(slot.args, 0, group.template.buffer as ArrayBuffer);

            const f32 = new Float32Array(group.settingsData), u32 = new Uint32Array(group.settingsData);
            if (sidePlanesOnly) {
                // Side planes as in Frustum.update, from the camera's current matrices.
                for (let p = 0; p < 4; p++) {
                    const axis = p >> 1, sign = p & 1 ? 1 : -1;
                    const x = m[3] + sign * m[axis], y = m[7] + sign * m[4 + axis], z = m[11] + sign * m[8 + axis], w = m[15] + sign * m[12 + axis];
                    const length = Math.sqrt(x * x + y * y + z * z) || 1;
                    f32[p * 4] = x / length; f32[p * 4 + 1] = y / length; f32[p * 4 + 2] = z / length; f32[p * 4 + 3] = w / length;
                }
            } else {
                // Camera3D keeps `frustum.planes` (xyz = inward normal, w = offset) current.
                const planes = camera.frustum.planes;
                for (let p = 0; p < 6; p++) {
                    f32[p * 4] = planes[p].x; f32[p * 4 + 1] = planes[p].y; f32[p * 4 + 2] = planes[p].z; f32[p * 4 + 3] = planes[p].w;
                }
            }
            const bounds = geometry.bounds;
            f32[24] = bounds.center.x; f32[25] = bounds.center.y; f32[26] = bounds.center.z;
            f32[27] = Math.hypot(bounds.extents.x, bounds.extents.y, bounds.extents.z);
            u32[28] = count; u32[29] = subMeshes; u32[30] = offset; u32[31] = planeCount;
            // One settings buffer serves every camera: each cull is submitted before the next is written.
            device.queue.writeBuffer(group.settings, 0, group.settingsData);

            const idsBuffer = this._keyBufferGroup.get(key);
            if (!idsBuffer._boundCtx) (idsBuffer as any)._boundCtx = ctx;
            const ids = idsBuffer.buffer;
            if (!slot.bindGroup || slot.models !== models || slot.ids !== ids) {
                slot.models = models; slot.ids = ids;
                slot.bindGroup = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: group.settings } },
                        { binding: 1, resource: { buffer: models } },
                        { binding: 2, resource: { buffer: ids } },
                        { binding: 3, resource: { buffer: slot.args } },
                    ],
                });
            }
            dispatches.push({ bindGroup: slot.bindGroup, count });
            total += count;
        });
        // Groups that are gone (a regrouping) give their buffers back.
        for (const [key, group] of this._cullGroups) {
            if (!this._keyRenderGroup.has(key)) {
                this._releaseCullGroup(group);
                this._cullGroups.delete(key);
            }
        }
        const gpu = ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        const pass = command.beginComputePass({ label: 'InstanceCull' });
        pass.setPipeline(pipeline);
        for (const { bindGroup, count } of dispatches) {
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(Math.ceil(count / 64));
        }
        pass.end();
        gpu.endCommandEncoder(command);
        this._culledCameras.set(camera, region);
        this.culledInstanceTotal = total;
    }

    private _releaseCullGroup(group: InstanceCullGroup): void {
        for (const region of group.regions) region?.args.destroy();
        group.settings.destroy();
    }

    public destroy(force?: boolean): void {
        for (const group of this._cullGroups.values()) this._releaseCullGroup(group);
        this._cullGroups.clear();
        super.destroy(force);
    }

    /** The indirect arguments of a group when this frame's instances were culled for `camera`, else null. */
    private _culledArgs(key: string, camera: Camera3D | null | undefined): GPUBuffer | null {
        if (this._culledFrame !== Time.frame || !camera) return null;
        const region = this._culledCameras.get(camera);
        return region === undefined ? null : this._cullGroups.get(key)?.regions[region]?.args ?? null;
    }

    private _started: boolean = false;

    /** Clear the current grouping and rebuild it from the child renderers. */
    public reset(){
        // Also for a holder that had no children when it started and has some now.
        if(this._started && this._keyRenderGroup){
            this._keyRenderGroup.clear()
            this._keyBufferGroup.clear()
            this._keyIdsGroup.clear()
            this.start()
        }
    }
    /**
     * Per-pass update: enables the USE_INSTANCEDRAW shader define and binds
     * the per-group instance matrix buffer for each material pass.
     */
    public nodeUpdate(view: View3D, passType: PassType, renderPassState: RendererPassState, clusterLightingBuffer?: ClusterLightingBuffer): void {
        this._keyRenderGroup.forEach((v, k) => {
            let instanceMatrixBuffer = this._keyBufferGroup.get(k);
            let renderNode = v[0];
            for (let i = 0; i < renderNode.materials.length; i++) {
                let material = renderNode.materials[i];
                let passes = material.getPass(passType);
                if (passes) {
                    for (let i = 0; i < passes.length; i++) {
                        const renderShader = passes[i];
                        renderShader.setDefine("USE_INSTANCEDRAW", true);
                        renderShader.setStorageBuffer(`instanceDrawID`, instanceMatrixBuffer);
                    }
                }
            }
            renderNode.nodeUpdate(view, passType, renderPassState, clusterLightingBuffer);
        })
    }


    /**
     * Encoder-direct instanced draw for the modern frame-graph pipeline.
     *
     * `drawNodesEncoder` (the main ColorPass draw path) calls `renderPass2`,
     * not the legacy `renderPass`. The base `RenderNode.renderPass2`
     * early-returns on `!_geometry`, and this component owns no geometry of
     * its own — so without this override the whole group is invisible (its
     * child MeshRenderers were already disabled in `start()`). Here we issue
     * one instanced draw per geometry+material group using the group's
     * representative node, mirroring the legacy `renderItem` logic but
     * writing straight to the pass encoder.
     */
    public renderPass2(view: View3D, passType: PassType, rendererPassState: RendererPassState, clusterLightingBuffer: ClusterLightingBuffer, encoder: GPURenderPassEncoder, useBundle: boolean = false) {
        if (!this.enable)
            return;
        const gpu = view.engine3D.context3D.gpuContext;
        this._keyRenderGroup.forEach((v, key) => {
            let renderNode = v[0];
            renderNode.instanceCount = v.length;
            // With GPU culling, for the camera the instances were culled for.
            const culledArgs = this._culledArgs(key, rendererPassState?.camera3D);

            let geometry = renderNode.geometry;
            let subGeometries = geometry.subGeometries;
            // Iterate by max(materials, subGeometries) to mirror the base
            // renderPass2 — single-material meshes with multiple subGeometries
            // still draw every sub-mesh.
            const nCount = Math.max(renderNode.materials.length, subGeometries.length);
            for (let i = 0; i < nCount; i++) {
                const material = i >= renderNode.materials.length ? renderNode.materials[0] : renderNode.materials[i];
                if (!material.castShadow && passType == PassType.SHADOW)
                    continue;

                let passes = material.getPass(passType);
                if (!passes || passes.length == 0)
                    continue;

                gpu.bindGeometryBuffer(encoder, geometry);
                for (let j = 0; j < passes.length; j++) {
                    const renderShader = passes[j];
                    if (!renderShader.pipeline)
                        continue;
                    gpu.bindPipeline(encoder, renderShader);
                    const subGeometry = i >= subGeometries.length ? subGeometries[0] : subGeometries[i];
                    let lodInfo = subGeometry.lodLevels[renderNode.lodLevel];
                    // firstInstance = 0 so @builtin(instance_index) runs
                    // 0..count-1 and indexes instanceDrawID.matrixIDs directly.
                    if (culledArgs) gpu.drawIndexedIndirect(encoder, culledArgs, i * 20);
                    else gpu.drawIndexed(encoder, lodInfo.indexCount, renderNode.instanceCount, lodInfo.indexStart, 0, 0);
                }
            }
        })
    }


    /** Issue one instanced draw per group, with instance count = group size. */
    public renderPass(view: View3D, passType: PassType, renderContext: RenderContext) {
        // With GPU culling, for the camera the pass had the instances culled for.
        const camera = renderContext.gpuCullCamera ?? (renderContext.gpuCull ? view.camera : null);
        this._keyRenderGroup.forEach((v, k) => {
            let renderNode = v[0];
            renderNode.instanceCount = v.length;
            this.renderItem(view, passType, renderNode, renderContext, this._culledArgs(k, camera));
        })
    }

    /** Bind geometry/pipeline and emit the indexed (optionally instanced) draw for a render node. */
    public renderItem(view: View3D, passType: PassType, renderNode: RenderNode, renderContext: RenderContext, culledArgs: GPUBuffer | null = null) {
        const gpu = view.engine3D.context3D.gpuContext;
        let worldMatrix = renderNode.transform._worldMatrix;

        for (let i = 0; i < renderNode.materials.length; i++) {
            const material = renderNode.materials[i];
            let passes = material.getPass(passType);

            if (!passes || passes.length == 0)
                continue;

            for (let j = 0; j < passes.length; j++) {
                let matPass = passes[j];

                gpu.bindGeometryBuffer(renderContext.encoder, renderNode.geometry);
                const renderShader = matPass;
                if (renderShader.shaderState.splitTexture) {
                    renderContext.endRenderPass();
                    RTResourceMap.WriteSplitColorTexture(view.engine3D.context3D, renderNode.instanceID);
                    renderContext.beginOpaqueRenderPass();

                    gpu.bindCamera(renderContext.encoder, view.camera);
                    gpu.bindGeometryBuffer(renderContext.encoder, renderNode.geometry);
                }
                gpu.bindPipeline(renderContext.encoder, renderShader);
                let subGeometries = renderNode.geometry.subGeometries;

                const subGeometry = subGeometries[i];
                let lodInfos = subGeometry.lodLevels;
                let lodInfo = lodInfos[renderNode.lodLevel];

                if (culledArgs) {
                    gpu.drawIndexedIndirect(renderContext.encoder, culledArgs, i * 20);
                } else if (renderNode.instanceCount > 0) {
                    gpu.drawIndexed(renderContext.encoder, lodInfo.indexCount, renderNode.instanceCount, lodInfo.indexStart, 0, 0);
                } else {
                    gpu.drawIndexed(renderContext.encoder, lodInfo.indexCount, 1, lodInfo.indexStart, 0, worldMatrix.index);
                }
            }
        }
    }

    /** Release the grouping maps and unregister from pending-start collection. */
    public beforeDestroy(force?: boolean): void {
        this._keyRenderGroup.clear();
        this._keyBufferGroup.clear();
        this._buffers.clear();
        this._keyIdsGroup.clear();
        //@ts-ignore
        this._keyRenderGroup = this._keyBufferGroup = this._keyIdsGroup = undefined;
        ComponentCollect.removeWaitStart(this.object3D, this);
    }
}
