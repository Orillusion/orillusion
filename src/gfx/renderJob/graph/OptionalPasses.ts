import { RenderGraphPass } from './RenderGraphPass';

type PassCtor = new (...args: any[]) => RenderGraphPass;

/**
 * Passes of opt-in features, kept out of the applications that do not use them.
 *
 * Water, fluid, decals and global illumination are off by default and take a
 * good share of the render graph code. {@link ForwardRendererJob} does not
 * import their passes; the module of the feature's component does
 * (`WaterRenderer`, `FluidRenderer`, `DecalComponent`,
 * `GlobalIlluminationComponent`) and registers them here when it is loaded.
 * An application that never uses the component therefore does not carry the
 * passes in its bundle — and has nothing for them to draw.
 *
 * A feature without a component of its own (order-independent transparency)
 * is registered with {@link lazy}: its passes are a separate chunk that
 * `Engine3D.init` fetches when the feature's setting is on.
 *
 * @group Graph
 */
export class OptionalPasses {
    private static _features: Map<string, () => { [name: string]: PassCtor }> = new Map();
    private static _warned: Set<string> = new Set();
    private static _loaders: Map<string, () => Promise<{ [name: string]: PassCtor }>> = new Map();
    private static _loading: Map<string, Promise<void>> = new Map();

    /**
     * @param feature the `setting.render` switch the passes belong to
     * @param passes returns the pass classes by name; called when a render job is built,
     *        so that the caller may register before the pass modules have finished loading
     */
    public static register(feature: string, passes: () => { [name: string]: PassCtor }): void {
        this._features.set(feature, passes);
    }

    /**
     * Register a feature whose passes are imported on demand.
     * @param loader imports the pass modules and returns the classes by name
     */
    public static lazy(feature: string, loader: () => Promise<{ [name: string]: PassCtor }>): void {
        this._loaders.set(feature, loader);
    }

    /**
     * Import the passes of a {@link lazy} feature. `Engine3D.init` does this
     * for the features its settings switch on; call it yourself, and wait for
     * it, before `startRenderView` when you switch one on later.
     */
    public static load(feature: string): Promise<void> {
        if (this._features.has(feature)) return Promise.resolve();
        const loader = this._loaders.get(feature);
        if (!loader) return Promise.reject(new Error(`OptionalPasses: no feature "${feature}"`));
        let loading = this._loading.get(feature);
        if (!loading) {
            loading = loader().then(passes => { this._features.set(feature, () => passes); });
            this._loading.set(feature, loading);
        }
        return loading;
    }

    /**
     * The passes of a feature whose setting is on, or null when they are not
     * part of the application: its component is not used, or the passes of a
     * {@link lazy} feature were not loaded.
     * @param component name of the component class, for the warning
     */
    public static get(feature: string, component?: string): { [name: string]: PassCtor } | null {
        const passes = this._features.get(feature);
        if (passes) return passes();
        if (!this._warned.has(feature)) {
            this._warned.add(feature);
            console.warn(this._loaders.has(feature)
                ? `The setting for ${feature} was switched on after Engine3D.init, so its render passes are not loaded: pass it to Engine3D.init, or await OptionalPasses.load('${feature}') before startRenderView.`
                : `The setting for ${feature} is on, but ${component} is not used by this application, so its render passes are not included.`);
        }
        return null;
    }
}
