import { BoundingBox } from '../../core/bound/BoundingBox';
import { CSM } from '../../core/csm/CSM';
import { EntityCollect } from '../../gfx/renderJob/collect/EntityCollect';
import { Color } from '../../math/Color';
import { Vector3 } from '../../math/Vector3';
import { ComponentBase } from '../ComponentBase';
import { Transform } from '../Transform';
import { GILighting } from './GILighting';
import { LightData } from './LightData';
import { ShadowLightsCollect } from '../../gfx/renderJob/collect/ShadowLightsCollect';
import { ReflectionPass } from '../../gfx/renderJob/graph/passes/ReflectionPass';
import { IESProfiles } from './IESProfiles';
import { ILight } from './ILight';

/**
 * @internal
 * @group Lights
 */
export class LightBase extends ComponentBase implements ILight {
    /**
     * light name
     */
    public name: string;
    /**
     * light size
     */
    public size: number = 1;
    /**
     * Per-light PCSS penumbra multiplier. Default -1 means "fall back to the
     * global `engine.setting.shadow.shadowSoft`". Set a positive value to
     * override on this light only (e.g. a large area light casts a wider
     * penumbra than a small spotlight). Live-tunable — the value is
     * republished to the GPU each frame via LightEntries.
     */
    public get softness(): number { return this.lightData?.softness ?? -1; }
    public set softness(value: number) {
        if (this.lightData) this.lightData.softness = value;
    }
    /**
     * light shadow map size
     */
    public shadowMapWidth: number = 0;
    public shadowMapHeight: number = 0;

    /**
     * light source data
     */
    public lightData: LightData;

    /**
     * fix light direction
     */
    public dirFix: number = 1;

    /**
     * Callback function when binding changes
     */
    public bindOnChange: () => void;

    public needUpdateShadow: boolean = true;

    /**
     * Whether to enable real-time rendering of shadows
     */
    public realTimeShadow: boolean = true;

    protected _castGI: boolean = false;
    protected _castShadow: boolean = false;
    protected _shadowBoundWidth: number = 0;
    protected _shadowBoundHeight: number = 0;
    private _iesProfiles: IESProfiles;

    constructor() {
        super();
    }

    public init(): void {
        this.transform.object3D.bound = new BoundingBox(new Vector3(), new Vector3());

        this.lightData = new LightData();
        this.lightData.lightMatrixIndex = this.transform.worldMatrix.index;
        // shadowBias sized at start() once transform.view3D is available so
        // we can read maxCascades from the owning engine's setting.
    }

    protected onChange() {
        if (!this.object3D) return;
        if (this.bindOnChange) this.bindOnChange();
        this.transform.object3D.bound.setFromCenterAndSize(this.transform.worldPosition, new Vector3(this.size, this.size, this.size));
        if (this._castGI) {
            EntityCollect.instance.state.giLightingChange = true;
        }

        if (this._castShadow) {
            this.needUpdateShadow = true;
            ShadowLightsCollect.addShadowLight(this);
        } else {
            ShadowLightsCollect.removeShadowLight(this);
        }

        const view = this.transform.view3D;
        if (view) {
            // ReflectionPass owns the cube-face cache; bumping its
            // dirty flag ensures the next frame re-renders all probes
            // with the new lighting. graph-only path — legacy pre-FG
            // code path is no longer reachable.
            const reflectionPass = view.renderGraph?.getPass<ReflectionPass>('ReflectionPass');
            reflectionPass?.forceUpdate();
        }
    }

    public start(): void {
        // Now that the light is attached to a scene/view we can resolve the
        // owning engine's setting and size the per-cascade shadow bias array.
        const shadow = this.transform.view3D?.engine3D?.setting.shadow;
        if (shadow) {
            if (!this.shadowMapWidth) this.shadowMapWidth = shadow.shadowSize;
            if (!this.shadowMapHeight) this.shadowMapHeight = shadow.shadowSize;
            if (!this.lightData.shadowBias || this.lightData.shadowBias.length === 0) {
                this.lightData.shadowBias = new Array<number>(CSM.Cascades).fill(0);
            }
            if (!this.lightData.normalBias || this.lightData.normalBias.length === 0) {
                this.lightData.normalBias = new Array<number>(CSM.Cascades).fill(0);
            }
        }
        this.transform.onPositionChange = () => this.onPositionChange();
        // this.transform.onScaleChange = () => this.onScaleChange();
        this.transform.onRotationChange = () => this.onRotChange();
        this.onPositionChange();
        this.onRotChange();
        // this.onScaleChange();
    }

    protected onPositionChange() {
        this.lightData.lightPosition.copy(this.transform.worldPosition);
        this.onChange();
    }

    protected onRotChange() {
        if (this.dirFix == 1) {
            this.lightData.direction.copy(this.transform.forward);
        } else {
            this.lightData.direction.copy(this.transform.back);
        }
        this.lightData.lightTangent.copy(this.transform.up);
        this.onChange();
    }

    protected onScaleChange() {
        this.onChange();
    }

    public onEnable(): void {
        this.onChange();
        EntityCollect.instance.addLight(this.transform.scene3D, this);
    }

    public onDisable(): void {
        this.onChange();
        EntityCollect.instance.removeLight(this.transform.scene3D, this);
        ShadowLightsCollect.removeShadowLight(this);
    }

    public set iesProfiles(iesProfiles: IESProfiles) {
        this._iesProfiles = iesProfiles;
        // The layer index is assigned when LightEntries registers the
        // profile into the owning engine's IESProfilesPool at upload
        // time — the engine ctx is unknown here (light may not be
        // attached to a rendered view yet).
        this.lightData.iesIndex = iesProfiles ? iesProfiles.index : -1;
        this.onChange();
    }

    public get iesProfile(): IESProfiles {
        return this._iesProfiles;
    }

    /**
     * Get the red component of the lighting color
     */
    public get r(): number {
        return this.lightData.lightColor.r;
    }

    /**
     * Set the red component of the lighting color
     */
    public set r(value: number) {
        this.lightData.lightColor.r = value;
        this.onChange();
    }

    /**
     * Get the green component of the lighting color
     */
    public get g(): number {
        return this.lightData.lightColor.g;
    }

    /**
     * Set the green component of the lighting color
     */
    public set g(value: number) {
        this.lightData.lightColor.g = value;
        this.onChange();
    }

    /**
     * Get the blue component of the lighting color
     */
    public get b(): number {
        return this.lightData.lightColor.b;
    }
    /**
     * Set the blue component of the lighting color
     */
    public set b(value: number) {
        this.lightData.lightColor.b = value;
        this.onChange();
    }
    /**
     * Get light source color
     * @return Color
     */
    public get lightColor(): Color {
        return this.lightData.lightColor;
    }
    /**
     * Set light source color
     * @param Color
     */
    public set lightColor(value: Color) {
        this.lightData.lightColor = value;
        this.onChange();
    }

    /**
     * Get light source color
     * @return Color
     */
    public get color(): Color {
        return this.lightData.lightColor;
    }

    /**
     * Set light source color
     * @param Color
     */
    public set color(value: Color) {
        this.lightData.lightColor = value;
        this.onChange();
    }

    /**
     * Get Illumination intensity of light source
     * @return number
     */
    public get intensity(): number {
        return this.lightData.intensity as number;
    }

    /**
     * Set Illumination intensity of light source
     * @param value
     */
    public set intensity(value: number) {
        this.lightData.intensity = value;
        this.onChange();
    }

    /**
     * Cast Light Shadow
     * @param value 
     *  */
    public set castShadow(value: boolean) {
        if (value != this._castShadow) {
            this._castShadow = value;
            this.onChange();
        }
    }

    public get castShadow(): boolean {
        return this._castShadow;
    }

    /**
     * get shadow index at shadow map list
     */
    public get shadowIndex(): number {
        return this.lightData.castShadowIndex as number;
    }


    /**
    * get gi is enable 
    * @return boolean
    *  */
    public get castGI(): boolean {
        return this._castGI;
    }
    /**
     * set gi is enable 
     * @param value  
     *  */
    public set castGI(value: boolean) {
        if (value) {
            GILighting.add(this);
        } else {
            GILighting.remove(this);
        }
        this._castGI = value;
        if (value) this.onChange();
    }

    /**
     * light source direction
     * @return Vector3
     *  */
    public get direction(): Vector3 {
        return this.lightData.direction;
    }

    public destroy(force?: boolean): void {
        this.bindOnChange = null;
        EntityCollect.instance.removeLight(this.transform.scene3D, this);
        ShadowLightsCollect.removeShadowLight(this);
        this.transform.eventDispatcher.removeEventListener(Transform.ROTATION_ONCHANGE, this.onRotChange, this);
        this.transform.eventDispatcher.removeEventListener(Transform.SCALE_ONCHANGE, this.onScaleChange, this);
        super.destroy(force);
    }

}
