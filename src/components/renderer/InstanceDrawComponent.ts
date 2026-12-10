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

/** What one group needs to have its instances culled on the GPU. */
interface InstanceCullGroup {
    /** `drawIndexedIndirect` arguments, one set per sub-mesh; counted up by the compute pass. */
    args: GPUBuffer;
    template: Uint32Array;
    settings: GPUBuffer;
    settingsData: ArrayBuffer;
    bindGroup: GPUBindGroup | null;
    /** The buffers `bindGroup` was made for. */
    models: GPUBuffer | null;
    ids: GPUBuffer | null;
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
                // A group that comes back after a regrouping (a material variant
                // selected again) takes its buffer back instead of a new one.
                let matrixBuffer = this._buffers.get(key);
                if (!matrixBuffer) {
                    // Twice the instances: the second half takes the indices of the visible
                    // ones when the group is culled on the GPU (see gpuCullInstances).
                    matrixBuffer = new StorageGPUBuffer(meshRenders.length * 2);
                    matrixBuffer.visibility = GPUShaderStage.VERTEX;
                    this._buffers.set(key, matrixBuffer);
                }
                this._keyRenderGroup.set(key, [mr]);
                this._keyBufferGroup.set(key, matrixBuffer);
                this._keyIdsGroup.set(key, [mr.transform.worldMatrix.index]);
            } else {
                this._keyRenderGroup.get(key).push(mr);
                this._keyIdsGroup.get(key).push(mr.transform.worldMatrix.index);
            }
        }

        this._keyBufferGroup.forEach((v, k) => {
            let ids = this._keyIdsGroup.get(k);
            let instanceMatrixBuffer = this._keyBufferGroup.get(k);
            instanceMatrixBuffer.setInt32Array("matrixIDs", new Int32Array(ids));
            instanceMatrixBuffer.apply();
        })
    }

    private _cullGroups: Map<string, InstanceCullGroup> = new Map();
    private _culledCamera: Camera3D | null = null;
    private _culledFrame: number = -1;
    /** Instances the groups hold, as of the last {@link gpuCullInstances}. For tests and debugging. */
    public culledInstanceTotal: number = 0;

    /**
     * Cull the instances of every group against `camera` on the GPU. Called by
     * `GPUCullPass` (with `setting.render.gpuCull`) before the passes of the view camera
     * draw; those passes then draw the visible instances only, through
     * `drawIndexedIndirect`. Passes of other cameras (shadow maps, probes, captures) keep
     * drawing every instance.
     *
     * An instance is tested by the bounding sphere of the group's geometry under its own
     * world matrix, so instances may move freely.
     */
    public gpuCullInstances(view: View3D, camera: Camera3D): void {
        const ctx = view.engine3D.context3D;
        const setting = view.engine3D.setting;
        // Camera-relative and double precision matrices are not what the planes are in.
        if (!this.enable || (setting as any).useRTE || (setting as any).doublePrecision || this._keyRenderGroup.size === 0) {
            this._culledFrame = -1;
            return;
        }
        const device = ctx.device;
        const pipeline = ctx.cache(InstanceCull_cs, () => device.createComputePipeline({
            label: 'InstanceCull',
            layout: 'auto',
            compute: { module: device.createShaderModule({ label: 'InstanceCull', code: InstanceCull_cs }), entryPoint: 'CsMain' },
        }));
        const models = GlobalBindGroup.getModelMatrixBindGroup(ctx).matrixBufferDst.buffer;
        const planes = camera.frustum.planes;
        const dispatches: { group: InstanceCullGroup; count: number }[] = [];
        let total = 0;
        this._keyRenderGroup.forEach((renderers, key) => {
            const node = renderers[0];
            const geometry = node.geometry;
            const count = renderers.length;
            const subGeometries = geometry.subGeometries;
            const subMeshes = Math.max(node.materials.length, subGeometries.length);
            let group = this._cullGroups.get(key);
            if (!group || group.subMeshes !== subMeshes) {
                group?.args.destroy();
                group?.settings.destroy();
                group = {
                    args: device.createBuffer({ label: 'InstanceCull args', size: subMeshes * 20, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
                    template: new Uint32Array(subMeshes * 5),
                    settings: device.createBuffer({ label: 'InstanceCull settings', size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
                    settingsData: new ArrayBuffer(128),
                    bindGroup: null, models: null, ids: null, subMeshes,
                };
                this._cullGroups.set(key, group);
            }
            for (let i = 0; i < subMeshes; i++) {
                const lod = subGeometries[i >= subGeometries.length ? 0 : i].lodLevels[node.lodLevel];
                group.template[i * 5 + 0] = lod.indexCount;
                group.template[i * 5 + 1] = 0;
                group.template[i * 5 + 2] = lod.indexStart;
                group.template[i * 5 + 3] = 0;
                // the visible instances are the second half of the index buffer
                group.template[i * 5 + 4] = count;
            }
            device.queue.writeBuffer(group.args, 0, group.template.buffer as ArrayBuffer);

            const f32 = new Float32Array(group.settingsData), u32 = new Uint32Array(group.settingsData);
            for (let p = 0; p < 6; p++) {
                f32[p * 4] = planes[p].x; f32[p * 4 + 1] = planes[p].y; f32[p * 4 + 2] = planes[p].z; f32[p * 4 + 3] = planes[p].w;
            }
            const bounds = geometry.bounds;
            f32[24] = bounds.center.x; f32[25] = bounds.center.y; f32[26] = bounds.center.z;
            f32[27] = Math.hypot(bounds.extents.x, bounds.extents.y, bounds.extents.z);
            u32[28] = count; u32[29] = subMeshes;
            device.queue.writeBuffer(group.settings, 0, group.settingsData);

            const idsBuffer = this._keyBufferGroup.get(key);
            if (!idsBuffer._boundCtx) (idsBuffer as any)._boundCtx = ctx;
            const ids = idsBuffer.buffer;
            if (!group.bindGroup || group.models !== models || group.ids !== ids) {
                group.models = models; group.ids = ids;
                group.bindGroup = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: group.settings } },
                        { binding: 1, resource: { buffer: models } },
                        { binding: 2, resource: { buffer: ids } },
                        { binding: 3, resource: { buffer: group.args } },
                    ],
                });
            }
            dispatches.push({ group, count });
            total += count;
        });
        // Groups that are gone (a regrouping) give their buffers back.
        for (const [key, group] of this._cullGroups) {
            if (!this._keyRenderGroup.has(key)) {
                group.args.destroy();
                group.settings.destroy();
                this._cullGroups.delete(key);
            }
        }
        const gpu = ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        const pass = command.beginComputePass({ label: 'InstanceCull' });
        pass.setPipeline(pipeline);
        for (const { group, count } of dispatches) {
            pass.setBindGroup(0, group.bindGroup);
            pass.dispatchWorkgroups(Math.ceil(count / 64));
        }
        pass.end();
        gpu.endCommandEncoder(command);
        this._culledCamera = camera;
        this._culledFrame = Time.frame;
        this.culledInstanceTotal = total;
    }

    public destroy(force?: boolean): void {
        for (const group of this._cullGroups.values()) {
            group.args.destroy();
            group.settings.destroy();
        }
        this._cullGroups.clear();
        super.destroy(force);
    }

    /** The indirect arguments of a group's sub-mesh when this frame's cull was made for `camera`, else null. */
    private _culledArgs(key: string, camera: Camera3D | null | undefined): GPUBuffer | null {
        if (this._culledFrame !== Time.frame || !camera || camera !== this._culledCamera) return null;
        return this._cullGroups.get(key)?.args ?? null;
    }

    /** Clear the current grouping and rebuild it from the child renderers. */
    public reset(){
        if(this._keyRenderGroup.size > 0){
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
        this._keyRenderGroup.forEach((v, k) => {
            let renderNode = v[0];
            renderNode.instanceCount = v.length;
            this.renderItem(view, passType, renderNode, renderContext);
        })
    }

    /** Bind geometry/pipeline and emit the indexed (optionally instanced) draw for a render node. */
    public renderItem(view: View3D, passType: PassType, renderNode: RenderNode, renderContext: RenderContext) {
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

                if (renderNode.instanceCount > 0) {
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
