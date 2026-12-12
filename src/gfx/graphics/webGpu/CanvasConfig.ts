
/**
 * config data for canvas
 * @group GFX
 */
export type CanvasConfig = {
    /**
     * reference of canvas. An OffscreenCanvas makes the engine independent of the page, so
     * it can run in a worker: transfer the canvas with `transferControlToOffscreen()`, send
     * input with `InputSystem.forwardEvents` and size changes to `Context3D.resize`.
     */
    canvas?: HTMLCanvasElement | OffscreenCanvas;
    /**
     * wheter use transparent background
     * To set a transparent background, the SkyRenderer{@link SkyRenderer} component should be disabled
     * skyRender.enable = false
     */
    alpha?: boolean;
    /**
     * canvas styler zIndex
     */
    zIndex?: number;
    /**
     * canvas pixel ratio
     * use window.devicePixelRatio is not provided
     */
    devicePixelRatio?: number;
    /**
     * Present through a floating-point canvas (`rgba16float`) with extended
     * tone mapping, so that colors brighter than white reach an HDR display
     * instead of being clipped. What ends up above white is decided by
     * `setting.render.tonemap`: the filmic curves compress into 0..1, while
     * `mode: 'None'` passes the scene's linear values, scaled by `exposure`.
     * On a display or browser without HDR the picture is the same as without
     * this flag. See {@link Context3D.hdrOutput}.
     */
    hdr?: boolean;
    /**
     * Features of the device the application wants besides those the engine asks for
     * (`'float32-filterable'`, `'shader-f16'`, `'dual-source-blending'`, ...), for its
     * own shaders and pipelines. The ones the adapter does not offer are left out:
     * look at `context3D.device.features` for what was granted.
     */
    requiredFeatures?: GPUFeatureName[];
    /**
     * Limits of the device the application needs above the defaults, as in
     * `GPUDeviceDescriptor.requiredLimits`; each is capped at what the adapter offers.
     * They are merged over the ones the engine asks for.
     */
    requiredLimits?: Record<string, number>;
    /**
     * canvas background image
     * a canvas background when skybox is hide/disabled and CanvasConfig.alpha is true
     */
    backgroundImage?: string;
};
