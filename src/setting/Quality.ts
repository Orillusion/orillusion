import type { Engine3D } from '../Engine3D';
import type { CanvasConfig } from '../gfx/graphics/webGpu/CanvasConfig';

/**
 * How much rendering a device is expected to afford.
 * @group Setting
 */
export type QualityLevel = 'low' | 'medium' | 'high';

/**
 * What {@link Quality.detect} looks at. All fields are optional: pass what is known.
 * @group Setting
 */
export interface QualityHints {
    /** `adapter.info.isFallbackAdapter`, or `adapter.isFallbackAdapter`: a software rasterizer. */
    software?: boolean;
    /** `adapter.info.vendor`, lower case in practice (`apple`, `intel`, `nvidia`, `amd`, `qualcomm`, `arm`). */
    vendor?: string;
    /** `adapter.info.architecture`. */
    architecture?: string;
    /** A phone or tablet. */
    mobile?: boolean;
    /** `navigator.deviceMemory`, in GiB (Chromium only, capped at 8). */
    memory?: number;
    /** `adapter.limits.maxTextureDimension2D`. */
    maxTextureSize?: number;
}

/**
 * Settings by device class.
 *
 * ```ts
 * const level = await Quality.detect();
 * const engine = await Engine3D.init({
 *     canvasConfig: Quality.canvasConfig(level),
 *     setting: Quality.settings(level),
 * });
 * ```
 *
 * The levels only touch what the engine sets up itself: shadow map sizes and filtering,
 * reflection probe size, anti-aliasing and the resolution of the canvas. Post effects are
 * added by the application, which can ask {@link Quality.detect} whether to add them.
 *
 * @group Setting
 */
export class Quality {
    /** Largest device pixel ratio the canvas is given at each level. */
    public static readonly PIXEL_RATIO: Record<QualityLevel, number> = { low: 1, medium: 1.5, high: 2 };

    /**
     * Guess the level of the device the page runs on, from the WebGPU adapter and what the
     * browser tells about the device.
     * @param hints leave out to have them collected from `navigator` and a freshly requested adapter
     */
    public static async detect(hints?: QualityHints): Promise<QualityLevel> {
        return Quality.classify(hints ?? await Quality.hints());
    }

    /** Collect {@link QualityHints} from `navigator`. */
    public static async hints(): Promise<QualityHints> {
        const hints: QualityHints = {};
        const nav: any = typeof navigator !== 'undefined' ? navigator : {};
        hints.mobile = nav.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent ?? '');
        if (typeof nav.deviceMemory === 'number') hints.memory = nav.deviceMemory;
        try {
            const adapter: any = await nav.gpu?.requestAdapter({ powerPreference: 'high-performance' });   // the adapter the engine asks for
            if (adapter) {
                hints.software = !!(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter);
                hints.vendor = String(adapter.info?.vendor ?? '').toLowerCase();
                hints.architecture = String(adapter.info?.architecture ?? '').toLowerCase();
                hints.maxTextureSize = adapter.limits?.maxTextureDimension2D;
                // SwiftShader reports itself by name where the fallback flag is not set.
                if (/swiftshader|llvmpipe|software/.test(`${hints.architecture} ${adapter.info?.device ?? ''} ${adapter.info?.description ?? ''}`.toLowerCase())) hints.software = true;
            }
        } catch { /* no WebGPU: nothing more to learn */ }
        return hints;
    }

    /** The rule behind {@link detect}. */
    public static classify(hints: QualityHints): QualityLevel {
        if (hints.software) return 'low';
        if (hints.mobile) return hints.memory !== undefined && hints.memory >= 8 ? 'medium' : 'low';
        if (hints.memory !== undefined && hints.memory <= 4) return 'low';
        if (hints.maxTextureSize !== undefined && hints.maxTextureSize < 8192) return 'low';
        // Integrated graphics of PCs; Apple's integrated GPUs are a class above.
        if (hints.vendor === 'intel') return 'medium';
        return 'high';
    }

    /**
     * The engine settings of a level, for `Engine3D.init({ setting })`. Merge your own
     * settings over or under them as needed.
     */
    public static settings(level: QualityLevel): { shadow: any; render: any; reflectionSetting: any } {
        switch (level) {
            case 'low':
                return {
                    shadow: { type: 'HARD', shadowSize: 1024, pointShadowSize: 512, maxCascades: 2, maxShadowMapWidth: 1024, maxShadowMapHeight: 1024 },
                    render: { msaa: 0 },
                    reflectionSetting: { reflectionProbeMaxCount: 8, reflectionProbeSize: 128, width: 128 * 6, height: 8 * 128, enable: true },
                };
            case 'medium':
                return {
                    shadow: { type: 'PCF', shadowSize: 2048, pointShadowSize: 1024, maxCascades: 3, maxShadowMapWidth: 2048, maxShadowMapHeight: 2048 },
                    render: { msaa: 0 },
                    reflectionSetting: { reflectionProbeMaxCount: 8, reflectionProbeSize: 256, width: 256 * 6, height: 8 * 256, enable: true },
                };
            default:
                return {
                    shadow: { type: 'SOFT', shadowSize: 4096, pointShadowSize: 1024, maxCascades: 4, maxShadowMapWidth: 4096, maxShadowMapHeight: 4096 },
                    render: { msaa: 4 },
                    reflectionSetting: { reflectionProbeMaxCount: 8, reflectionProbeSize: 256, width: 256 * 6, height: 8 * 256, enable: true },
                };
        }
    }

    /** A canvas configuration whose pixel ratio is the device's, capped for the level. */
    public static canvasConfig(level: QualityLevel, config: CanvasConfig = {}): CanvasConfig {
        const device = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        return { ...config, devicePixelRatio: Math.min(config.devicePixelRatio ?? device, Quality.PIXEL_RATIO[level]) };
    }
}

/**
 * Options of {@link AdaptiveResolution}.
 * @group Setting
 */
export interface AdaptiveResolutionOptions {
    /** Frame time to hold, in milliseconds. Default 1000 / 60. */
    targetMs?: number;
    /** Lowest pixel ratio. Default 0.5. */
    min?: number;
    /** Highest pixel ratio. Default: the ratio the engine started with. */
    max?: number;
    /** Change per adjustment. Default 0.125. */
    step?: number;
    /** Frames averaged before deciding. Default 30. */
    window?: number;
}

/**
 * Keeps the frame time near a target by lowering and raising the resolution the scene is
 * rendered at ({@link Context3D.setPixelRatio}); the canvas keeps its size on the page.
 *
 * ```ts
 * const adaptive = new AdaptiveResolution(engine, { targetMs: 1000 / 60, min: 0.6 });
 * // every frame, for instance in Engine3D.init({ lateRender })
 * adaptive.update(Time.delta);
 * ```
 *
 * The resolution goes down when the average frame took over 15 % longer than the target.
 * It goes back up when frames hold the target; if the higher resolution then proves too
 * much, that ratio is not tried again for a while, so the picture does not pump.
 * Every change reallocates the render targets, so changes are spaced out.
 *
 * @group Setting
 */
export class AdaptiveResolution {
    public readonly engine: Engine3D;
    public targetMs: number;
    public min: number;
    public max: number;
    public step: number;
    public window: number;
    /** Set false to hold the current ratio. */
    public enabled: boolean = true;
    /** Number of resolution changes made. */
    public changes: number = 0;

    private _sum = 0;
    private _frames = 0;
    /** Windows to sit out after a change, while the new targets settle. */
    private _cooldown = 0;
    /** A ratio that turned out too expensive, and the windows left before it may be tried again. */
    private _ceiling = Infinity;
    private _ceilingWindows = 0;
    private _raised = false;

    constructor(engine: Engine3D, options: AdaptiveResolutionOptions = {}) {
        this.engine = engine;
        this.targetMs = options.targetMs ?? 1000 / 60;
        this.min = options.min ?? 0.5;
        this.max = options.max ?? engine.context3D.pixelRatio;
        this.step = options.step ?? 0.125;
        this.window = options.window ?? 30;
    }

    /** The pixel ratio in use. */
    public get ratio(): number {
        return this.engine.context3D.pixelRatio;
    }

    /**
     * Account for one frame.
     * @param frameMs time the frame took, in milliseconds (`Time.delta`)
     * @returns true when the resolution was changed
     */
    public update(frameMs: number): boolean {
        if (!this.enabled || !(frameMs > 0)) return false;
        this._sum += frameMs;
        if (++this._frames < this.window) return false;
        const average = this._sum / this._frames;
        this._sum = this._frames = 0;
        if (this._cooldown > 0) {
            this._cooldown--;
            return false;
        }
        if (this._ceilingWindows > 0 && --this._ceilingWindows === 0) this._ceiling = Infinity;
        const ratio = this.ratio;
        // What `setPixelRatio` takes; a bound outside it would never be reached.
        const min = Math.min(2, Math.max(0.25, this.min)), max = Math.min(2, Math.max(min, this.max));
        // A frame rate cap makes frames longer than the target without the scene being slow.
        const cap = this.engine.frameRate > 0 && this.engine.frameRate < 360 ? 1000 / this.engine.frameRate : 0;
        const target = Math.max(this.targetMs, cap);
        if (average > target * 1.15) {
            if (this._raised) {
                // The last raise is what broke the target: remember not to go there.
                this._ceiling = ratio;
                this._ceilingWindows = 20;
            }
            this._raised = false;
            return this._set(Math.max(min, ratio - this.step));
        }
        this._raised = false;
        if (average <= target * 1.03) {
            const next = Math.min(max, ratio + this.step);
            if (next > ratio && next < this._ceiling) {
                this._raised = this._set(next);
                return this._raised;
            }
        }
        return false;
    }

    private _set(ratio: number): boolean {
        if (Math.abs(ratio - this.ratio) < 1e-6) return false;
        this.engine.context3D.setPixelRatio(ratio);
        this._cooldown = 1;
        this.changes++;
        return true;
    }
}
