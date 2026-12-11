import { StorageGPUBuffer } from '../../../gfx/graphics/webGpu/core/buffer/StorageGPUBuffer';
import { UniformGPUBuffer } from '../../../gfx/graphics/webGpu/core/buffer/UniformGPUBuffer';
import { MorphTarget_shader } from '../../../components/anim/morphAnim/MorphTarget_shader';
import { ComputeShader } from '../../../gfx/graphics/webGpu/shader/ComputeShader';
import { RenderShaderPass } from '../../../gfx/graphics/webGpu/shader/RenderShaderPass';
import { GeometryBase } from '../../../core/geometry/GeometryBase';
import { VertexAttributeData } from '../../../core/geometry/VertexAttributeData';
import { View3D } from '../../../core/View3D';
import type { Vector3 } from '../../../math/Vector3';

type MorphTargetCollectData = {
    mtCount: number;
    vCount: number;
    mergedPos: Float32Array;
    mergedNormal: Float32Array;
}

class MorphAttrDataGroup {
    source: Float32Array;
    input: StorageGPUBuffer;
    output: StorageGPUBuffer;

    reset(value: Float32Array): void {
        this.input && this.input.destroy();
        this.output && this.output.destroy();
        this.input = this.output = null;
        this.source = value;
    }

    public apply(vertexCount: number): void {
        if (this.source) {
            if (!this.input) {
                let usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
                this.input = new StorageGPUBuffer(this.source.length, usage, this.source);
                this.input.apply();
            }

            if (!this.output) {
                let usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
                this.output = new StorageGPUBuffer(vertexCount * 3, usage);
                this.output.apply();
            }
        }

    }
}

/**
 * GPU-side morph-target (blend-shape) state for a single geometry. Merges
 * per-target position/normal deltas into storage buffers and runs a compute
 * shader each frame to accumulate weighted deltas, then feeds the result
 * into the render shader.
 * @group Animation
 */
export class MorphTargetData {
    /** Whether morph-target processing is active. */
    public enable: boolean;
    /** When true, target deltas are applied relatively (added on top of the base). */
    public morphTargetsRelative: boolean;
    /** Maximum number of morph targets supported per geometry. */
    public readonly MaxMorphTargetCount: number = 64;

    protected _computeConfigArray: Float32Array;
    protected _computeConfigBuffer: UniformGPUBuffer;
    protected _morphInfluenceArray: Float32Array;
    protected _morphInfluenceBuffer: StorageGPUBuffer;
    protected _positionAttrDataGroup: MorphAttrDataGroup;
    protected _normalAttrDataGroup: MorphAttrDataGroup;

    private _isInfluenceDirty: boolean;

    protected _morphTargetCount: number;
    protected _totalVertexCount: number;

    protected _computeShader: ComputeShader;
    protected _computeShaders: ComputeShader[];
    protected _computeWorkGroupXY: number = 1;

    protected _collectMorphTargetData: MorphTargetCollectData;

    private _blendTarget: { [key: string]: any }


    constructor() {
        this._isInfluenceDirty = true;
        this.generateGPUBuffer();
        this._positionAttrDataGroup = new MorphAttrDataGroup();
        this._normalAttrDataGroup = new MorphAttrDataGroup();
    }

    /** Collect a geometry's morph targets and build the compute shader + buffers. */
    public initMorphTarget(geometry: GeometryBase): void {
        this._collectMorphTargetData = this.collectMorphTargetList(geometry);

        this._computeShader && this._computeShader.destroy();
        let code = MorphTarget_shader.CsMain;
        this._computeShader = new ComputeShader(code);
        if (this._collectMorphTargetData.mergedNormal) {
            this._computeShader.setDefine('USE_MORPHNORMALS', true);
        } else {
            this._computeShader.deleteDefine('USE_MORPHNORMALS');
        }
        this._computeShaders = [this._computeShader];

        this._isInfluenceDirty = true;
        this._targetReach = null;
        this._targetSpan = null;
        this._morphTargetCount = this._collectMorphTargetData.mtCount;
        this._totalVertexCount = this._collectMorphTargetData.vCount;
        this._morphInfluenceArray.fill(0);
        this._computeWorkGroupXY = this.calcWorkGroup(this._totalVertexCount);
        //
        this._positionAttrDataGroup.reset(this._collectMorphTargetData.mergedPos);
        this._normalAttrDataGroup.reset(this._collectMorphTargetData.mergedNormal);
    }

    /** Bind the morph-target config and output buffers onto a render shader pass. */
    public applyRenderShader(renderShader: RenderShaderPass) {
        this.uploadMorphTargetBuffer();
        this.uploadConfigGBuffer();
        //
        renderShader.setUniformBuffer('morphTargetConfig', this._computeConfigBuffer);
        renderShader.setStorageBuffer('morphTargetOpPositions', this._positionAttrDataGroup.output);

        if (this._collectMorphTargetData.mergedNormal) {
            renderShader.setStorageBuffer('morphTargetOpNormals', this._normalAttrDataGroup.output);
        }
    }

    /** Dispatch the compute shader that accumulates weighted morph deltas. */
    public computeMorphTarget(view: View3D, command: GPUCommandEncoder): void {
        this.uploadConfigGBuffer();
        this.uploadMorphTargetBuffer();

        this._computeShader.setUniformBuffer('morphTargetConfig', this._computeConfigBuffer);
        this._computeShader.setStorageBuffer('morphTargetInfluence', this._morphInfluenceBuffer);
        this._computeShader.setStorageBuffer('morphTargetPositions', this._positionAttrDataGroup.input);
        this._computeShader.setStorageBuffer('morphTargetOpPositions', this._positionAttrDataGroup.output);
        if (this._collectMorphTargetData.mergedNormal) {
            this._computeShader.setStorageBuffer('morphTargetNormals', this._normalAttrDataGroup.input);
            this._computeShader.setStorageBuffer('morphTargetOpNormals', this._normalAttrDataGroup.output);
        }
        this._computeShader.workerSizeX = this._computeWorkGroupXY;
        this._computeShader.workerSizeY = this._computeWorkGroupXY;
        this._computeShader.workerSizeZ = 1;

        view.engine3D.context3D.gpuContext.computeCommand(command, this._computeShaders);
    }

    /** Per target: the farthest it moves a vertex at influence 1. */
    private _targetReach: Float32Array | null = null;

    /**
     * An upper bound of how far the current influences move any vertex of `geometry` from
     * its base position.
     */
    public maxDisplacement(geometry: GeometryBase): number {
        const data = this._collectMorphTargetData, count = this._morphTargetCount;
        if (!data || !count) return 0;
        let reach = this._targetReach;
        if (!reach) {
            reach = this._targetReach = new Float32Array(count);
            const positions = data.mergedPos, vertices = data.vCount;
            // An absolute target replaces the base position: the move is at most as long
            // as both are far from the origin.
            let base = 0;
            if (!this.morphTargetsRelative) {
                const b = geometry.bounds;
                base = Math.hypot(Math.max(Math.abs(b.min.x), Math.abs(b.max.x)), Math.max(Math.abs(b.min.y), Math.abs(b.max.y)), Math.max(Math.abs(b.min.z), Math.abs(b.max.z)));
            }
            for (let t = 0; t < count; t++) {
                let far = 0;
                for (let v = 0, o = t * vertices * 3; v < vertices; v++, o += 3) {
                    const d = positions[o] * positions[o] + positions[o + 1] * positions[o + 1] + positions[o + 2] * positions[o + 2];
                    if (d > far) far = d;
                }
                reach[t] = Math.sqrt(far) + base;
            }
        }
        let sum = 0;
        for (let t = 0; t < count; t++) sum += Math.abs(this._morphInfluenceArray[t]) * reach[t];
        return sum;
    }

    /** Per target and axis: the least and the most it adds to a vertex at influence 1 (min xyz, max xyz). */
    private _targetSpan: Float32Array | null = null;

    /**
     * The box of what the current influences add to the vertices of `geometry`: no vertex
     * moves by less than `min` or by more than `max` on any axis. Unlike
     * {@link maxDisplacement} it knows the direction: a target that only widens a mesh
     * does not make it taller.
     */
    public displacementBounds(geometry: GeometryBase, min: Vector3, max: Vector3): void {
        const data = this._collectMorphTargetData, count = this._morphTargetCount;
        min.set(0, 0, 0); max.set(0, 0, 0);
        if (!data || !count) return;
        if (!this.morphTargetsRelative) {
            // An absolute target replaces the base position: only how far is known.
            const reach = this.maxDisplacement(geometry);
            min.set(-reach, -reach, -reach); max.set(reach, reach, reach);
            return;
        }
        let span = this._targetSpan;
        if (!span) {
            span = this._targetSpan = new Float32Array(count * 6);
            const positions = data.mergedPos, vertices = data.vCount;
            for (let t = 0; t < count; t++) {
                const s = t * 6;
                // Zero is in every span: a vertex the target leaves alone stays.
                for (let v = 0, o = t * vertices * 3; v < vertices; v++, o += 3) {
                    for (let k = 0; k < 3; k++) {
                        const d = positions[o + k];
                        if (d < span[s + k]) span[s + k] = d;
                        if (d > span[s + 3 + k]) span[s + 3 + k] = d;
                    }
                }
            }
        }
        const lo = [0, 0, 0], hi = [0, 0, 0];
        for (let t = 0; t < count; t++) {
            const w = this._morphInfluenceArray[t];
            if (w === 0) continue;
            for (let k = 0; k < 3; k++) {
                const a = w * span[t * 6 + k], b = w * span[t * 6 + 3 + k];
                lo[k] += Math.min(a, b);
                hi[k] += Math.max(a, b);
            }
        }
        min.set(lo[0], lo[1], lo[2]); max.set(hi[0], hi[1], hi[2]);
    }

    /** Set the influence weight of the morph target at `index`. */
    public updateInfluence(index: number, value: number) {
        this._isInfluenceDirty = true;
        this._morphInfluenceArray[index] = value;
    }

    /** Current influence weight of each morph target (read-only view; use `updateInfluence` to change). */
    public get influences(): Float32Array {
        return this._morphInfluenceArray;
    }

    /** Number of morph targets of the current geometry. */
    public get morphTargetCount(): number {
        return this._morphTargetCount;
    }

    /**
     * Weight of the base position in the blend, as the shader applies it:
     * 1 for relative targets, `1 - Σ influences` for absolute ones.
     */
    public get baseInfluence(): number {
        if (this.morphTargetsRelative) return 1;
        let sum = 0;
        for (let i = 0; i < this._morphTargetCount; i++) sum += this._morphInfluenceArray[i];
        return 1 - sum;
    }

    /** Map of blend-shape name to its influence-setter function. */
    public get blendShape() {
        return this._blendTarget;
    }

    private collectMorphTargetList(geometry: GeometryBase): MorphTargetCollectData {
        let posAttrList = this.collectAttribute('a_morphPositions_', geometry);
        let morphTargetCount = posAttrList.length;
        let vertexCount: number = posAttrList[0].data.length / 3;

        this._blendTarget = {};
        if (geometry.blendShapeData) {
            for (let i = 0; i < geometry.blendShapeData.shapeIndexs.length; i++) {
                let index = geometry.blendShapeData.shapeIndexs[i];
                let shapeNames = geometry.blendShapeData.shapeNames[i].split(".");
                let shapeName = shapeNames[shapeNames.length - 1];
                this._blendTarget[shapeName] = (value) => this.updateInfluence(index, value);
            }
        }

        //position
        let posArray: Float32Array = new Float32Array(vertexCount * morphTargetCount * 3);
        {
            let offset: number = 0;
            for (let i = 0; i < morphTargetCount; i++) {
                let item = posAttrList[i];
                posArray.set(item.data, offset);
                offset += item.data.length;
            }
        }

        //normal
        let normalAttrList = this.collectAttribute('a_morphNormals_', geometry);
        let normalArray: Float32Array;
        if (normalAttrList && normalAttrList.length > 0) {
            let offset: number = 0;
            normalArray = new Float32Array(vertexCount * morphTargetCount * 3);
            for (let i = 0; i < morphTargetCount; i++) {
                let item = normalAttrList[i];
                normalArray.set(item.data, offset);
                offset += item.data.length;
            }
        }

        return { mtCount: morphTargetCount, vCount: vertexCount, mergedPos: posArray, mergedNormal: normalArray };
    }

    private collectAttribute(attrKey: string, geometry: GeometryBase): VertexAttributeData[] {
        let list = [];
        for (let i = 0; i < this.MaxMorphTargetCount; i++) {
            let morphKey = attrKey + i;
            let item = geometry.getAttribute(morphKey);
            if (!item) break;
            else list[i] = item;

        }
        return list;
    }

    private uploadConfigGBuffer(): void {
        if (this._isInfluenceDirty) {
            let sumInfluence = 0;
            for (let i = 0; i < this._morphTargetCount; i++) {
                sumInfluence += this._morphInfluenceArray[i];
            }
            this._morphInfluenceBuffer.setFloat32Array('data', this._morphInfluenceArray);
            this._morphInfluenceBuffer.apply();
            // sumInfluence = Math.max(sumInfluence, 0);
            // sumInfluence = Math.min(sumInfluence, 1);
            this._computeConfigArray[0] = this.morphTargetsRelative ? 1 : 1 - sumInfluence;
            this._computeConfigArray[1] = this._morphTargetCount;
            this._computeConfigArray[2] = this._totalVertexCount;
            this._computeConfigArray[3] = this._computeWorkGroupXY;
            this._computeConfigBuffer.setFloat32Array('data', this._computeConfigArray);
            this._computeConfigBuffer.apply();
            this._isInfluenceDirty = false;
        }
    }

    private calcWorkGroup(count: number): number {
        let groupXY = Math.ceil(Math.sqrt(count));
        let log2 = Math.ceil(Math.log2(groupXY));
        groupXY = Math.pow(2, log2);
        return groupXY;
    }


    protected uploadMorphTargetBuffer(): void {
        if (!this._positionAttrDataGroup.output) {
            this._positionAttrDataGroup.apply(this._totalVertexCount);
        }
        if (!this._normalAttrDataGroup.output) {
            this._normalAttrDataGroup.apply(this._totalVertexCount);
        }
    }

    protected generateGPUBuffer() {
        //config
        this._computeConfigArray = new Float32Array(4);
        this._computeConfigBuffer = new UniformGPUBuffer(4);

        //influence array
        this._morphInfluenceArray = new Float32Array(this.MaxMorphTargetCount);
        let usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
        this._morphInfluenceBuffer = new StorageGPUBuffer(this.MaxMorphTargetCount, usage);
    }
}
