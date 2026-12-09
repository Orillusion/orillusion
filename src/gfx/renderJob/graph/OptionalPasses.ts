import { RenderGraphPass } from './RenderGraphPass';

type PassCtor = new (...args: any[]) => RenderGraphPass;

/**
 * Passes of opt-in features, registered by the component that needs them.
 *
 * Water, fluid and decals are off by default and take a good share of the
 * render graph code. {@link ForwardRendererJob} does not import their passes;
 * the module of the feature's component does (`WaterRenderer`,
 * `FluidRenderer`, `DecalComponent`) and registers them here when it is
 * loaded. An application that never uses the component therefore does not
 * carry the passes in its bundle — and has nothing for them to draw.
 *
 * @group Graph
 */
export class OptionalPasses {
    private static _features: Map<string, () => { [name: string]: PassCtor }> = new Map();
    private static _warned: Set<string> = new Set();

    /**
     * @param feature the `setting.render` switch the passes belong to
     * @param passes returns the pass classes by name; called when a render job is built,
     *        so that the caller may register before the pass modules have finished loading
     */
    public static register(feature: string, passes: () => { [name: string]: PassCtor }): void {
        this._features.set(feature, passes);
    }

    /**
     * The passes of a feature whose setting is on, or null when its component
     * is not part of the application.
     * @param component name of the component class, for the warning
     */
    public static get(feature: string, component: string): { [name: string]: PassCtor } | null {
        const passes = this._features.get(feature);
        if (passes) return passes();
        if (!this._warned.has(feature)) {
            this._warned.add(feature);
            console.warn(`setting.render.${feature} is on, but ${component} is not used by this application, so its render passes are not included.`);
        }
        return null;
    }
}
