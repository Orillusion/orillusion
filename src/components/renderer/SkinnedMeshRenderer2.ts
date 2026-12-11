import { View3D } from "../../core/View3D";
import { Object3D } from "../../core/entities/Object3D";
import { MeshRenderer } from "./MeshRenderer";
import { RendererMask } from "../../gfx/renderJob/passRenderer/state/RendererMask";
import { StorageGPUBuffer } from "../../gfx/graphics/webGpu/core/buffer/StorageGPUBuffer";
import { PassType } from "../../gfx/renderJob/passRenderer/state/PassType";
import { RendererPassState } from "../../gfx/renderJob/passRenderer/state/RendererPassState";
import { ClusterLightingBuffer } from "../../gfx/renderJob/passRenderer/cluster/ClusterLightingBuffer";
import { AnimatorComponent, GeometryBase, LitMaterial, Material, Matrix4, RegisterComponent } from "../..";
import { BoundingBox } from "../../core/bound/BoundingBox";
import { VertexAttributeName } from "../../core/geometry/VertexAttributeName";
import { Vector3 } from "../../math/Vector3";
import { RenderNode } from "./RenderNode";

/**
 * Skin Mesh Renderer Component
 * Renders a deformable mesh.
 * Deformable meshes include skin meshes (meshes with bones and bound poses),
 * meshes with mixed shapes, and meshes running cloth simulations.
 * @group Components
 */
@RegisterComponent(SkinnedMeshRenderer2, 'SkinnedMeshRenderer2')
export class SkinnedMeshRenderer2 extends MeshRenderer {
    /** Ordered names of the joints this skin is bound to. */
    public skinJointsName: Array<string>;
    protected mInverseBindMatrixData: Array<Float32Array>;
    protected mInverseBindMatrixBuffer: StorageGPUBuffer;
    protected mSkeletonAnimation: AnimatorComponent;
    protected mJointIndexTableBuffer: StorageGPUBuffer;

    constructor() {
        super();
        this.addRendererMask(RendererMask.SkinnedMesh);
    }

    /** The skinned geometry; setting it extracts skin joint names and bind poses. */
    public get geometry(): GeometryBase {
        return this._geometry;
    }

    public set geometry(value: GeometryBase) {
        this.skinJointsName = value.skinNames;
        let matrixList: Float32Array[] = [];
        for (let i = 0; i < value.bindPose.length; i++) {
            matrixList.push(new Float32Array(value.bindPose[i].rawData.slice(0, 16)));
        }
        this.skinInverseBindMatrices = matrixList;
        super.geometry = value;
        // Force USE_SKELETON on any materials that were already attached.
        // (Materials may have been set before geometry; covers both orders.)
        this._forceSkeletonDefine();
    }

    /** The materials applied to this skinned mesh. */
    public get materials(): Material[] {
        return super.materials;
    }

    /**
     * Override the materials setter so we can stamp `USE_SKELETON = true`
     * on every material's pass(es) AFTER `super.materials` has run
     * `initPipeline`. Why this is needed:
     *
     *   - glTF often shares one LitMaterial across multiple primitives
     *     (Kira: skin-driven `Kira_Hair_A.0020` and the static
     *     `Kira_Hair_A` reuse the same `matkey_<name>` cached material).
     *   - The first time the material is attached to a non-skinned
     *     MeshRenderer, `initPipeline` calls `preCompile`, which runs
     *     `preDefine(geometry-without-joints0)` and writes
     *     `USE_SKELETON = false` into the pass's defineValue map.
     *   - When the same material is later attached to a
     *     SkinnedMeshRenderer2, `initPipeline` sees the pass already has
     *     `shaderReflection` and SKIPS preCompile entirely → the stale
     *     `USE_SKELETON = false` sticks, the vertex shader's skinning
     *     branch is preprocessed out, and the mesh renders unskinned at
     *     the mesh node's worldMatrix (Kira's "head + jacket detached
     *     from bones" symptom).
     *
     * `setDefine` flips `_shaderChange` / `_valueChange`, so the next
     * `nodeUpdate` re-runs `preCompile` (this time WITH the skin's
     * geometry that has joints0) and rebuilds the pipeline with
     * USE_SKELETON correctly applied.
     */
    public set materials(value: Material[]) {
        super.materials = value;
        this._forceSkeletonDefine();
    }

    private _forceSkeletonDefine() {
        const list = this._materials;
        if (!list || list.length === 0) return;
        const passTypes = [PassType.COLOR, PassType.SHADOW, PassType.DEPTH, PassType.POINT_SHADOW, PassType.VELOCITY];
        for (const mat of list) {
            const ps = (mat as any)?.shader?.passShader;
            if (!ps) continue;
            for (const pt of passTypes) {
                const passes = ps.get?.(pt);
                if (!passes) continue;
                for (const pass of passes) pass.setDefine('USE_SKELETON', true);
            }
        }
    }

    /** Resolve the driving AnimatorComponent from the hierarchy if not already set. */
    public start() {
        super.start();
        // If GLTFSubParserConverter has already wired our skeletonAnimation
        // (the common case — it does so via either direct assignment when
        // the skin's root node was already converted, or via the
        // `_pendingSkinned` queue once that node IS processed), keep it.
        //
        // Without this guard the unconditional reassignment below picks up
        // the WRONG animator in scenes with multiple skinned characters:
        // start() fires asynchronously, and by then the top-ancestor walk
        // climbs all the way to scene3D root and getComponentsInChild()
        // returns animators from EVERY loaded GLB. The first match wins —
        // so a Soldier SMR loaded after Michelle was binding its mesh to
        // Michelle's animator (verified via Sample_AnimationRetargeting).
        if (this.skeletonAnimation) return;

        this.skeletonAnimation = this.object3D.getComponent(AnimatorComponent);
        if (this.skeletonAnimation) return;

        // Last-resort fallback: the AnimatorComponent often lives on a
        // SIBLING node of this mesh — for glTFs like Kira's, the skin's
        // joint root (e.g. spine_03) and the mesh node (e.g. Kira_Hair_A)
        // are cousins under the gltf loader root, not parent-child.
        // Walking only UP the parent chain misses such layouts.
        //
        // Walk up ONE ancestor at a time, and at each level search that
        // ancestor's subtree for an animator. Stop at the closest
        // enclosing animator. This is critical for scenes with multiple
        // skinned characters (e.g. Sample_Skeleton2 cloning Soldier, or
        // Sample_AnimationRetargeting with two GLBs side-by-side):
        // walking all the way to scene root and taking found[0] would
        // bind every cloned mesh to whichever character was loaded first
        // — making clones appear to share one skeleton.
        let cursor: Object3D = this.object3D;
        while (cursor) {
            const found = cursor.getComponentsInChild(AnimatorComponent);
            if (found.length > 0) {
                this.skeletonAnimation = found[0];
                return;
            }
            const parent = cursor.parent && (cursor.parent.object3D as Object3D);
            if (!parent) break;
            cursor = parent;
        }
    }

    /** Blend-shape (morph) data, mapping target name to influence value. */
    public get blendShape() {
        // key: string, value: number
        return this.morphData
    }

    /** Register the renderer when enabled. */
    public onEnable(): void {
        super.onEnable();
    }

    /** The AnimatorComponent driving this skin. */
    public get skeletonAnimation(): AnimatorComponent {
        return this.mSkeletonAnimation;
    }

    public set skeletonAnimation(value: AnimatorComponent) {
        this.mSkeletonAnimation = value;
        if (!value) {
            return;
        }

        if (!this.mJointIndexTableBuffer) {
            let skinJointIndexData = this.mSkeletonAnimation.getJointIndexTable(this.skinJointsName);
            this.mJointIndexTableBuffer = new StorageGPUBuffer(skinJointIndexData.length, 0, new Float32Array(skinJointIndexData));
            this.mJointIndexTableBuffer.visibility = GPUShaderStage.VERTEX | GPUShaderStage.COMPUTE;
        }
    }

    /** Per-joint inverse bind matrices used to skin the mesh. */
    public get skinInverseBindMatrices(): Array<Float32Array> {
        return this.mInverseBindMatrixData;
    }

    public set skinInverseBindMatrices(inverseBindMatrices: Array<Float32Array>) {
        this.mInverseBindMatrixData = inverseBindMatrices;
        var inverseBindMatricesData = new Float32Array(inverseBindMatrices.length * 16);
        for (let i = 0; i < inverseBindMatrices.length; i++) {
            let index = i * 16;
            let mat4x4 = inverseBindMatrices[i];
            inverseBindMatricesData.set(mat4x4, index);
        }
        this.mInverseBindMatrixBuffer = new StorageGPUBuffer(inverseBindMatricesData.byteLength, 0, inverseBindMatricesData);
        this.mInverseBindMatrixBuffer.visibility = GPUShaderStage.VERTEX | GPUShaderStage.COMPUTE;
    }

    /** GPU buffer holding the inverse bind matrices. */
    public get inverseBindMatrixBuffer(): StorageGPUBuffer {
        return this.mInverseBindMatrixBuffer;
    }

    /** GPU buffer mapping skin joints to skeleton joint indices. */
    public get jointIndexTableBuffer(): GPUBuffer {
        return this.mJointIndexTableBuffer.buffer;
    }

    /** Clone this skinned mesh renderer (with cloned materials) onto another object. */
    public cloneTo(obj: Object3D) {
        let skinnedMesh = obj.addComponent(SkinnedMeshRenderer2);
        let newMats = [];
        for (const mat of this.materials) {
            newMats.push(mat.clone());
        }
        skinnedMesh.materials = newMats;
        skinnedMesh.geometry = this.geometry;
        skinnedMesh.castShadow = this.castShadow;
        skinnedMesh.castGI = this.castGI;
        skinnedMesh.receiveShadow = this.receiveShadow;
        skinnedMesh.rendererMask = this.rendererMask;
        skinnedMesh.skinJointsName = this.skinJointsName;
        skinnedMesh.skinInverseBindMatrices = this.skinInverseBindMatrices;
        skinnedMesh.mJointIndexTableBuffer = this.mJointIndexTableBuffer;
    }

    /**
     * @internal
     * @param passType
     * @param renderPassState
     * @param scene3D
     * @param clusterLightingRender
     * @param probes
     */
    public nodeUpdate(view: View3D, passType: PassType, renderPassState: RendererPassState, clusterLightingBuffer: ClusterLightingBuffer) {
        for (let i = 0; i < this.materials.length; i++) {
            const material = this.materials[i];
            let passes = material.getPass(passType);
            if (passes) for (let i = 0; i < passes.length; i++) {
                const renderShader = passes[i];
                // Bind the skin storage buffers ONCE when the renderShader
                // first sees an Animator linked to this renderer. The old
                // gate `!renderShader.pipeline && mSkeletonAnimation`
                // missed Kira-style rigs where the Animator lives on a
                // sibling node — `start()` fires too late, the pipeline is
                // built without skeleton bindings, and the gate never fires
                // again. We instead track per-pass which renderShader has
                // already been bound and bind on the first frame
                // mSkeletonAnimation is non-null. The pipeline gets
                // (re)created on the next pipeline build with proper
                // bindings.
                if (this.mSkeletonAnimation && !this._skinBoundShaders.has(renderShader)) {
                    const hadPipeline = !!(renderShader as any).pipeline;
                    renderShader.setStorageBuffer('jointsMatrixIndexTable', this.mSkeletonAnimation.jointMatrixIndexTableBuffer);
                    renderShader.setStorageBuffer('jointsInverseMatrix', this.mInverseBindMatrixBuffer);
                    renderShader.setStorageBuffer('jointsIndexMapingTable', this.mJointIndexTableBuffer);
                    if (hadPipeline) {
                        // Pipeline was built before skin storage buffers
                        // were bound (typical for glTFs whose Animator
                        // lives on a sibling of the mesh node). Force a
                        // rebuild so the new bind group includes the
                        // skin entries — without this, frame 0 renders
                        // skinned meshes at degenerate positions.
                        (renderShader as any).pipeline = null;
                        renderShader._bindingVersion++;
                        (renderShader as any)._valueChange = true;
                    }
                    this._skinBoundShaders.add(renderShader);
                }
            }
        }
        super.nodeUpdate(view, passType, renderPassState, clusterLightingBuffer);
    }

    /** Reach of each skin joint: the largest distance, in the joint's own space, of a vertex it moves. */
    private _jointReach: Float32Array | null = null;
    /** The box, in each joint's own space, of the vertices it moves: min xyz, max xyz. */
    private _jointBox: Float32Array | null = null;
    private _jointStretch: Float32Array | null = null;
    private _jointReachGeometry: GeometryBase | null = null;
    private _jointObjects: (Object3D | null)[] | null = null;
    private _jointObjectsOf: AnimatorComponent | null = null;
    private _jointObjectsPose: unknown = undefined;
    private _jointReachInverse: unknown = undefined;
    private readonly _poseMin: Vector3 = new Vector3();
    private readonly _poseMax: Vector3 = new Vector3();

    /**
     * Where each joint holds its vertices. A vertex bound to a joint keeps its place in
     * that joint's space, so the box of those places, under the joint's world matrix, holds
     * what the joint contributes to every vertex it has any weight on; a skinned vertex is
     * a weighted mean of such contributions and lies within the boxes of its joints.
     */
    private _computeJointReach(): Float32Array | null {
        const geometry = this._geometry, inverse = this.mInverseBindMatrixData;
        const positions = geometry?.getAttribute(VertexAttributeName.position)?.data as Float32Array;
        if (!positions || !inverse?.length) return null;
        const reach = new Float32Array(inverse.length);
        const box = this._jointBox = new Float32Array(inverse.length * 6);
        for (let j = 0; j < inverse.length; j++) { box.fill(Infinity, j * 6, j * 6 + 3); box.fill(-Infinity, j * 6 + 3, j * 6 + 6); }
        // What a morph target adds to a vertex is in the mesh's space; a joint sees it
        // through its inverse bind matrix, no longer than this factor makes it.
        const stretch = this._jointStretch = new Float32Array(inverse.length);
        for (let j = 0; j < inverse.length; j++) {
            const m = inverse[j];
            if (m) stretch[j] = Math.sqrt(m[0] * m[0] + m[1] * m[1] + m[2] * m[2] + m[4] * m[4] + m[5] * m[5] + m[6] * m[6] + m[8] * m[8] + m[9] * m[9] + m[10] * m[10]);
        }
        const sets: [string, string][] = [[VertexAttributeName.joints0, VertexAttributeName.weights0], [VertexAttributeName.joints1, VertexAttributeName.weights1]];
        let bound = false;
        for (const [jointsName, weightsName] of sets) {
            const joints = geometry.getAttribute(jointsName)?.data as ArrayLike<number>;
            const weights = geometry.getAttribute(weightsName)?.data as ArrayLike<number>;
            if (!joints || !weights) continue;
            bound = true;
            const count = Math.min(joints.length, weights.length) >> 2;
            for (let v = 0; v < count; v++) {
                const x = positions[v * 3], y = positions[v * 3 + 1], z = positions[v * 3 + 2];
                for (let k = 0; k < 4; k++) {
                    if (!(weights[v * 4 + k] > 0)) continue;
                    const j = joints[v * 4 + k] | 0;
                    const m = inverse[j];
                    if (!m) continue;
                    const lx = m[0] * x + m[4] * y + m[8] * z + m[12];
                    const ly = m[1] * x + m[5] * y + m[9] * z + m[13];
                    const lz = m[2] * x + m[6] * y + m[10] * z + m[14];
                    const d = Math.sqrt(lx * lx + ly * ly + lz * lz);
                    // Above zero for every joint that has a vertex, one at the joint itself included.
                    if (d > reach[j] || reach[j] === 0) reach[j] = Math.max(d, 1e-12);
                    const b = j * 6;
                    if (lx < box[b]) box[b] = lx;
                    if (ly < box[b + 1]) box[b + 1] = ly;
                    if (lz < box[b + 2]) box[b + 2] = lz;
                    if (lx > box[b + 3]) box[b + 3] = lx;
                    if (ly > box[b + 4]) box[b + 4] = ly;
                    if (lz > box[b + 5]) box[b + 5] = lz;
                }
            }
        }
        return bound ? reach : null;
    }

    /**
     * The box, in world space, that holds the mesh in its current pose: the boxes of the
     * vertices each joint moves, carried along by the joints and grown by what the morph
     * targets add at their current influences. Null while the skin has no animator. The
     * box is a bound, not a fit: a vertex shared by two joints is counted at both.
     */
    public computePoseBound(target: BoundingBox = new BoundingBox()): BoundingBox | null {
        const animator = this.mSkeletonAnimation;
        if (!animator || !this._geometry || !this.skinJointsName) return null;
        if (this._jointReachGeometry !== this._geometry || this._jointReachInverse !== this.mInverseBindMatrixData) {
            this._jointReachGeometry = this._geometry;
            this._jointReachInverse = this.mInverseBindMatrixData;
            this._jointReach = this._computeJointReach();
            this._jointObjects = null;
        }
        const reach = this._jointReach;
        if (!reach) return null;
        // An animator makes new joint objects when it is given another avatar.
        const pose = (animator as any).skeltonPoseObject3D;
        if (!this._jointObjects || this._jointObjectsOf !== animator || this._jointObjectsPose !== pose) {
            this._jointObjectsOf = animator;
            this._jointObjectsPose = pose;
            this._jointObjects = this.skinJointsName.map(name => animator.getJointObject(name));
            // Joints that are not there yet are looked for again.
            if (this._jointObjects.some((joint, j) => !joint && reach[j] > 0)) this._jointObjectsPose = undefined;
        }
        const morph = this.morphData?.enable ? this.morphData.maxDisplacement(this._geometry) : 0;
        const stretch = this._jointStretch;
        const min = this._poseMin.set(Infinity, Infinity, Infinity), max = this._poseMax.set(-Infinity, -Infinity, -Infinity);
        for (let j = 0; j < reach.length; j++) {
            if (!(reach[j] > 0)) continue;
            const joint = this._jointObjects[j];
            // A joint the animator does not know: nothing can be said about its vertices.
            if (!joint) return null;
            const m = joint.transform.worldMatrix.rawData;
            // The most the matrix stretches a vector: its longest column, plus what the
            // columns share when a scaled parent of a rotated joint leaves them askew.
            const d01 = Math.abs(m[0] * m[4] + m[1] * m[5] + m[2] * m[6]), d02 = Math.abs(m[0] * m[8] + m[1] * m[9] + m[2] * m[10]), d12 = Math.abs(m[4] * m[8] + m[5] * m[9] + m[6] * m[10]);
            const scale = Math.sqrt(Math.max(m[0] * m[0] + m[1] * m[1] + m[2] * m[2] + d01 + d02, m[4] * m[4] + m[5] * m[5] + m[6] * m[6] + d01 + d12, m[8] * m[8] + m[9] * m[9] + m[10] * m[10] + d02 + d12));
            // The joint's box under its world matrix: the centre goes where the matrix
            // puts it, the half extents through the matrix's absolute values.
            const o = j * 6, box = this._jointBox!;
            const cx = (box[o] + box[o + 3]) / 2, cy = (box[o + 1] + box[o + 4]) / 2, cz = (box[o + 2] + box[o + 5]) / 2;
            const ex = (box[o + 3] - box[o]) / 2, ey = (box[o + 4] - box[o + 1]) / 2, ez = (box[o + 5] - box[o + 2]) / 2;
            const wx = m[0] * cx + m[4] * cy + m[8] * cz + m[12], wy = m[1] * cx + m[5] * cy + m[9] * cz + m[13], wz = m[2] * cx + m[6] * cy + m[10] * cz + m[14];
            // What a morph target adds can point anywhere: a margin on every side.
            const r = morph * stretch[j] * scale;
            const hx = Math.abs(m[0]) * ex + Math.abs(m[4]) * ey + Math.abs(m[8]) * ez + r;
            const hy = Math.abs(m[1]) * ex + Math.abs(m[5]) * ey + Math.abs(m[9]) * ez + r;
            const hz = Math.abs(m[2]) * ex + Math.abs(m[6]) * ey + Math.abs(m[10]) * ez + r;
            if (wx - hx < min.x) min.x = wx - hx;
            if (wy - hy < min.y) min.y = wy - hy;
            if (wz - hz < min.z) min.z = wz - hz;
            if (wx + hx > max.x) max.x = wx + hx;
            if (wy + hy > max.y) max.y = wy + hy;
            if (wz + hz > max.z) max.z = wz + hz;
        }
        if (!(min.x <= max.x) || !Number.isFinite(min.x + min.y + min.z + max.x + max.y + max.z)) return null;
        return target.setFromMinMax(min, max);
    }

    private _poseBound: BoundingBox | null = null;

    /**
     * With GPU culling, keep the box the cull tests in step with the pose. The box kept is
     * a little larger than the pose needs, so that it is only replaced (and its cull slot
     * staged again) when the mesh leaves it or has shrunk well inside it.
     */
    public _updateCullBound(): void {
        const pose = this.computePoseBound(this._poseBound ??= new BoundingBox());
        if (!pose) {
            // Nothing is known about where the joints draw it: a box no plane can exclude.
            this._setCullWorldBound(this.mSkeletonAnimation ? SkinnedMeshRenderer2._unbounded : null);
            return;
        }
        const kept = this._cullWorldBound === SkinnedMeshRenderer2._unbounded ? null : this._cullWorldBound;
        if (kept) {
            const inside = pose.min.x >= kept.min.x && pose.min.y >= kept.min.y && pose.min.z >= kept.min.z
                && pose.max.x <= kept.max.x && pose.max.y <= kept.max.y && pose.max.z <= kept.max.z;
            const loose = kept.max.x - kept.min.x > (pose.max.x - pose.min.x) * 2 + 1e-3 || kept.max.y - kept.min.y > (pose.max.y - pose.min.y) * 2 + 1e-3
                || kept.max.z - kept.min.z > (pose.max.z - pose.min.z) * 2 + 1e-3;
            if (inside && !loose) return;
        }
        const padX = (pose.max.x - pose.min.x) * 0.15 + 1e-3, padY = (pose.max.y - pose.min.y) * 0.15 + 1e-3, padZ = (pose.max.z - pose.min.z) * 0.15 + 1e-3;
        const box = kept ?? new BoundingBox();
        box.setFromMinMax(new Vector3(pose.min.x - padX, pose.min.y - padY, pose.min.z - padZ), new Vector3(pose.max.x + padX, pose.max.y + padY, pose.max.z + padZ));
        this._setCullWorldBound(box);
    }

    private static readonly _unbounded: BoundingBox = new BoundingBox().setFromMinMax(new Vector3(-Infinity, -Infinity, -Infinity), new Vector3(Infinity, Infinity, Infinity));

    protected _movesVertices(): boolean {
        return true;
    }

    /** Per-renderShader memoization for skin-buffer binding (see nodeUpdate). */
    private _skinBoundShaders: WeakSet<any> = new WeakSet();
}