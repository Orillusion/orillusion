import { Object3D } from '../../core/entities/Object3D';
import { View3D } from '../../core/View3D';
import { ClusterLightingBuffer } from '../../gfx/renderJob/passRenderer/cluster/ClusterLightingBuffer';
import { GeometryBase } from '../../core/geometry/GeometryBase';
import { RendererMask } from '../../gfx/renderJob/passRenderer/state/RendererMask';
import { RendererPassState } from '../../gfx/renderJob/passRenderer/state/RendererPassState';
import { PassType } from '../../gfx/renderJob/passRenderer/state/PassType';
import { MorphTargetData } from '../anim/morphAnim/MorphTargetData';
import { RenderNode } from './RenderNode';
import { EditorInspector, RegisterComponent } from '../../util/SerializeDecoration';
import { mergeFunctions } from '../../util/Global';
import { Material } from '../../materials/Material';
import { BoundingBox } from '../../core/bound/BoundingBox';
import { BoundUtil } from '../../util/BoundUtil';
import { Vector3 } from '../../math/Vector3';

/**
 * The mesh renderer component is a component used to render the mesh
 * @group Components
 */
@RegisterComponent(MeshRenderer, 'MeshRenderer')
export class MeshRenderer extends RenderNode {
    /**
     * Enabling this option allows the grid to display any shadows cast on the grid.
     */
    public receiveShadow: boolean;
    public morphData: MorphTargetData;

    constructor() {
        super();
    }

    public onEnable(): void {
        super.onEnable();
        this._trackCullBound();
    }

    /** Whether this mesh is drawn outside its geometry's bound, and keeps a box for the GPU cull itself. */
    protected _movesVertices(): boolean {
        return !!this.morphData?.enable;
    }

    private _trackCullBound(): void {
        if (this._movesVertices() && this._enable && this.transform?.scene3D) RenderNode._cullBoundSources.add(this);
        else RenderNode._cullBoundSources.delete(this);
    }

    private _morphBound: BoundingBox | null = null;

    /**
     * @internal
     * A mesh with morph targets is culled by its geometry's box, grown by as much as the
     * current influences can move a vertex.
     */
    public _updateCullBound(): void {
        const morph = this.morphData, geometry = this._geometry;
        if (!morph?.enable || !geometry || !this.object3D) {
            this._setCullWorldBound(null);
            return;
        }
        const lo = MeshRenderer._morphMin, hi = MeshRenderer._morphMax;
        morph.displacementBounds(geometry, lo, hi);
        const base = geometry.bounds, local = MeshRenderer._localBound;
        local.setFromMinMax(
            MeshRenderer._localMin.set(base.min.x + lo.x, base.min.y + lo.y, base.min.z + lo.z),
            MeshRenderer._localMax.set(base.max.x + hi.x, base.max.y + hi.y, base.max.z + hi.z));
        const box = BoundUtil.transformBound(this.transform.worldMatrix, local, this._morphBound ??= new BoundingBox());
        const kept = this._cullWorldBound;
        if (kept && kept.min.equals(box.min) && kept.max.equals(box.max)) return;
        const next = kept ?? new BoundingBox();
        next.setFromMinMax(box.min, box.max);
        this._setCullWorldBound(next);
    }

    private static readonly _localBound: BoundingBox = new BoundingBox();
    private static readonly _localMin: Vector3 = new Vector3();
    private static readonly _morphMin: Vector3 = new Vector3();
    private static readonly _morphMax: Vector3 = new Vector3();
    private static readonly _localMax: Vector3 = new Vector3();

    public onDisable(): void {
        super.onDisable();
    }

    public cloneTo(obj: Object3D): void {
        let component = obj.addComponent(MeshRenderer);
        component.copyComponent(this);
    }

    public copyComponent(from: this): this {
        super.copyComponent(from);
        this.receiveShadow = from.receiveShadow;
        return this;
    }

    /**
     * The geometry of the mesh determines its shape
     */
    @EditorInspector
    public get geometry(): GeometryBase {
        return this._geometry;
    }

    public set geometry(value: GeometryBase) {
        //this must use super geometry has reference in super
        super.geometry = value;
        if (value) {
            let isMorphTarget = value.morphTargetDictionary != null;
            if (isMorphTarget) {
                this.morphData ||= new MorphTargetData();
                this.morphData.morphTargetsRelative = value.morphTargetsRelative;
                this.morphData.initMorphTarget(value);
            }
            this.morphData && (this.morphData.enable = isMorphTarget);
            if (this.morphData?.enable) {
                this.addRendererMask(RendererMask.MorphTarget);
            } else {
                this.removeRendererMask(RendererMask.MorphTarget);
            }

            this.object3D.bound = this._geometry.bounds.clone();
            this._trackCullBound();
        } else {
            if (this.morphData) {
                this.morphData.enable = false;
            }
            this.removeRendererMask(RendererMask.MorphTarget);
        }
        if (!this._readyPipeline) {
            this.initPipeline();

            if (this._computes) {
                this.onCompute = mergeFunctions(this.onCompute, (view: View3D) => {
                    for (let i = 0; i < this._computes.length; i++) {
                        const compute = this._computes[i];
                        compute.onUpdate(view);
                    }
                });
            }
        }
    }

    /**
     * material
     */
    @EditorInspector
    public get material(): Material {
        return this._materials[0];
    }

    public set material(value: Material) {
        this.materials = [value];
    }

    /**
     * Set deformation animation parameters
     */
    public setMorphInfluence(key: string, value: number) {
        if (this.morphData && this.morphData.enable) {
            let index = this._geometry.morphTargetDictionary[key];
            if (index >= 0) {
                this.morphData.updateInfluence(index, value);
            }
        }
    }

    public setMorphInfluenceIndex(index: number, value: number) {
        if (this.morphData && this.morphData.enable) {
            if (index >= 0) {
                this.morphData.updateInfluence(index, value);
            }
        }
    }


    public onCompute(view: View3D, command: GPUCommandEncoder): void {
        if (this.morphData && this.morphData.enable) {
            this.morphData.computeMorphTarget(view, command);
        }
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
        if (this.morphData && this.morphData.enable) {
            for (let i = 0; i < this.materials.length; i++) {
                const material = this.materials[i];
                let passes = material.getPass(passType);
                if (passes) {
                    for (let j = 0; j < passes.length; j++) {
                        this.morphData.applyRenderShader(passes[j]);
                    }
                }
            }
        }
        super.nodeUpdate(view, passType, renderPassState, clusterLightingBuffer);
    }

    public destroy(force?: boolean): void {
        super.destroy(force);
    }

    // public onGraphic(view?: View3D) {
    //     let graphic3D = view.scene.getChildByName('graphic3D')
    //     if(!graphic3D)
    //         return
    //     if (this._geometry)
    //         graphic3D.drawMeshWireframe(this._geometry.instanceID, this._geometry, this.transform, Color.COLOR_RED);
    // }
}
