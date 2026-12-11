import type { Context3D } from '../../graphics/webGpu/Context3D';

/**
 * What one render graph pass cost in a frame.
 *
 * @group Profiling
 */
export interface GPUProfileEntry {
    /** Name of the render graph pass, or `(outside graph)` for work issued between two graph runs. */
    name: string;
    /** GPU time of the pass, in milliseconds, averaged over the last frames. */
    gpuMs: number;
    /** GPU time of the pass in the last measured frame. */
    lastGpuMs: number;
    /** CPU time spent in the pass's `execute`, averaged over the last frames. */
    cpuMs: number;
    /** GPU render and compute passes the graph pass began in the last measured frame. */
    passes: number;
}

/**
 * Times every render graph pass on the GPU with timestamp queries.
 *
 * ```ts
 * const profiler = GPUProfiler.of(engine.context3D);
 * profiler.enabled = true;                      // costs nothing while false
 * // some frames later
 * console.table(profiler.results);
 * console.log(profiler.frameGpuMs);
 * ```
 *
 * A graph pass begins any number of GPU render and compute passes; each of
 * them gets a timestamp at its start and at its end, and the pass is
 * charged the sum. The time between GPU passes (copies, buffer uploads) is
 * not seen. Results arrive a few frames late: the timestamps are read back
 * without blocking.
 *
 * Needs the `timestamp-query` feature ({@link supported}). Browsers round
 * the timestamps (Chrome: to 0.1 ms) unless started with developer
 * features on, so short passes read 0 or 0.1.
 *
 * With several views on one engine a pass's times are averaged over the
 * views that ran it.
 *
 * @group Profiling
 */
export class GPUProfiler {
    /** Name given to GPU passes begun outside a render graph run (component compute, texture tools). */
    public static readonly OUTSIDE = '(outside graph)';
    /** GPU passes that can be timed per frame; further ones go unmeasured. */
    public static readonly CAPACITY = 256;

    /** Whether the device has timestamp queries. Without them only {@link GPUProfileEntry.cpuMs} is filled. */
    public readonly supported: boolean;
    /** Turn measuring on or off. */
    public enabled: boolean = false;
    /** One entry per graph pass that ran, in execution order. */
    public results: GPUProfileEntry[] = [];
    /** Sum of {@link GPUProfileEntry.gpuMs}. */
    public frameGpuMs: number = 0;
    /** Sum of {@link GPUProfileEntry.cpuMs}. */
    public frameCpuMs: number = 0;
    /** Frames whose timestamps have been read back. */
    public measuredFrames: number = 0;
    /** Called with {@link results} whenever a frame has been read back. */
    public onResults: ((results: GPUProfileEntry[]) => void) | null = null;

    private readonly _ctx: Context3D;
    private _querySet: GPUQuerySet | null = null;
    private _resolve: GPUBuffer | null = null;
    private readonly _free: GPUBuffer[] = [];
    private _readbacks = 0;
    /** Graph pass of each GPU pass stamped this frame. */
    private readonly _owners: string[] = [];
    private _current: string = GPUProfiler.OUTSIDE;
    private _started = 0;
    private readonly _order: string[] = [];
    private readonly _cpu = new Map<string, number>();
    private readonly _average = new Map<string, GPUProfileEntry>();
    private _destroyed = false;

    /** The profiler of a context, made on first use. */
    public static of(ctx: Context3D): GPUProfiler {
        return ctx.gpuProfiler ??= new GPUProfiler(ctx);
    }

    private constructor(ctx: Context3D) {
        this._ctx = ctx;
        this.supported = !!ctx.device?.features?.has('timestamp-query');
    }

    /**
     * Make the passes begun on `encoder` carry timestamps. Called for every
     * command encoder the engine opens; does nothing while not {@link enabled}.
     */
    public instrument(encoder: GPUCommandEncoder): void {
        if (!this.enabled || !this.supported || this._destroyed) return;
        const beginRenderPass = encoder.beginRenderPass.bind(encoder);
        const beginComputePass = encoder.beginComputePass.bind(encoder);
        (encoder as any).beginRenderPass = (descriptor: GPURenderPassDescriptor) => beginRenderPass(this._stamp(descriptor));
        (encoder as any).beginComputePass = (descriptor?: GPUComputePassDescriptor) => beginComputePass(this._stamp(descriptor ?? {}));
    }

    private _stamp<T extends { timestampWrites?: any }>(descriptor: T): T {
        const index = this._owners.length;
        if (index >= GPUProfiler.CAPACITY || descriptor.timestampWrites) return descriptor;
        if (!this._querySet) {
            const device = this._ctx.device;
            this._querySet = device.createQuerySet({ type: 'timestamp', count: GPUProfiler.CAPACITY * 2 });
            this._resolve = device.createBuffer({ size: GPUProfiler.CAPACITY * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        }
        this._owners.push(this._current);
        // A copy: the engine keeps and reuses its descriptors.
        return { ...descriptor, timestampWrites: { querySet: this._querySet, beginningOfPassWriteIndex: index * 2, endOfPassWriteIndex: index * 2 + 1 } };
    }

    /** A render graph pass starts executing. */
    public beginPass(name: string): void {
        if (!this.enabled) return;
        this._current = name;
        this._started = performance.now();
        if (!this._cpu.has(name)) this._order.push(name);
    }

    /** The render graph pass begun last is done. */
    public endPass(): void {
        if (!this.enabled) return;
        const name = this._current;
        this._cpu.set(name, (this._cpu.get(name) ?? 0) + performance.now() - this._started);
        this._current = GPUProfiler.OUTSIDE;
    }

    /** A render graph run is over: read this frame's timestamps back. */
    public endFrame(): void {
        if (!this.enabled || this._destroyed) {
            this._reset();
            return;
        }
        const owners = this._owners.slice();
        const order = this._order.slice();
        const cpu = new Map(this._cpu);
        this._reset();
        if (!owners.length || !this._querySet) {
            this._publish(order, cpu, owners, null);
            return;
        }
        // Two frames in flight at most: a slow readback drops frames, it does not pile them up.
        if (!this._free.length && this._readbacks >= 2) return;
        const device = this._ctx.device;
        const bytes = owners.length * 16;
        const target = this._free.pop() ?? device.createBuffer({ size: GPUProfiler.CAPACITY * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const gpu = this._ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        command.resolveQuerySet(this._querySet, 0, owners.length * 2, this._resolve!, 0);
        command.copyBufferToBuffer(this._resolve!, 0, target, 0, bytes);
        gpu.endCommandEncoder(command);
        this._readbacks++;
        target.mapAsync(GPUMapMode.READ, 0, bytes).then(() => {
            const times = new BigUint64Array(target.getMappedRange(0, bytes).slice(0));
            target.unmap();
            this._readbacks--;
            if (this._destroyed) target.destroy();
            else {
                this._free.push(target);
                this._publish(order, cpu, owners, times);
            }
        }).catch(() => { this._readbacks--; /* device lost or destroyed */ });
    }

    private _reset(): void {
        this._owners.length = 0;
        this._order.length = 0;
        this._cpu.clear();
        this._current = GPUProfiler.OUTSIDE;
    }

    private _publish(order: string[], cpu: Map<string, number>, owners: string[], times: BigUint64Array | null): void {
        const gpuMs = new Map<string, number>();
        const passes = new Map<string, number>();
        for (let i = 0; i < owners.length; i++) {
            const name = owners[i];
            passes.set(name, (passes.get(name) ?? 0) + 1);
            if (!times) continue;
            const begin = times[i * 2], end = times[i * 2 + 1];
            // A pass the driver dropped leaves its queries unwritten or out of order.
            if (end > begin) gpuMs.set(name, (gpuMs.get(name) ?? 0) + Number(end - begin) / 1e6);
        }
        const names = order.slice();
        if (passes.has(GPUProfiler.OUTSIDE)) names.unshift(GPUProfiler.OUTSIDE);
        const results: GPUProfileEntry[] = [];
        let frameGpu = 0, frameCpu = 0;
        for (const name of names) {
            const gpu = gpuMs.get(name) ?? 0, c = cpu.get(name) ?? 0;
            let entry = this._average.get(name);
            if (!entry) {
                entry = { name, gpuMs: gpu, lastGpuMs: gpu, cpuMs: c, passes: 0 };
                this._average.set(name, entry);
            } else {
                entry.gpuMs += (gpu - entry.gpuMs) * 0.1;
                entry.cpuMs += (c - entry.cpuMs) * 0.1;
                entry.lastGpuMs = gpu;
            }
            entry.passes = passes.get(name) ?? 0;
            frameGpu += entry.gpuMs;
            frameCpu += entry.cpuMs;
            results.push(entry);
        }
        this.results = results;
        this.frameGpuMs = frameGpu;
        this.frameCpuMs = frameCpu;
        this.measuredFrames++;
        this.onResults?.(results);
    }

    /** {@link results} as lines of text, slowest GPU pass first. */
    public format(): string {
        const rows = this.results.slice().sort((a, b) => b.gpuMs - a.gpuMs);
        const width = rows.reduce((w, r) => Math.max(w, r.name.length), 4);
        const lines = [`${'pass'.padEnd(width)}  gpu ms  cpu ms  passes`];
        for (const r of rows) lines.push(`${r.name.padEnd(width)}  ${r.gpuMs.toFixed(2).padStart(6)}  ${r.cpuMs.toFixed(2).padStart(6)}  ${String(r.passes).padStart(6)}`);
        lines.push(`${'total'.padEnd(width)}  ${this.frameGpuMs.toFixed(2).padStart(6)}  ${this.frameCpuMs.toFixed(2).padStart(6)}`);
        return lines.join('\n');
    }

    /** Forget the averages. */
    public clear(): void {
        this._average.clear();
        this.results = [];
        this.frameGpuMs = this.frameCpuMs = 0;
        this.measuredFrames = 0;
    }

    public destroy(): void {
        this._destroyed = true;
        this.enabled = false;
        this._querySet?.destroy();
        this._resolve?.destroy();
        for (const buffer of this._free) buffer.destroy();
        this._free.length = 0;
        this._querySet = this._resolve = null;
    }
}
