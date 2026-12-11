import { Color, Engine3D, GPUProfileEntry, GPUProfiler, Object3D, RenderNode, View3D } from '@orillusion/core';

/**
 * One row of the scene tree.
 */
export interface InspectorNode {
    object: Object3D;
    depth: number;
    name: string;
    /** Component class names, in the order they were added. */
    components: string[];
}

export interface InspectorOptions {
    /** Element the panel is appended to. Default `document.body`. */
    parent?: HTMLElement;
    /** Milliseconds between refreshes of the panel. Default 250. */
    interval?: number;
    /** Start with the per-pass GPU timings switched on. Default false. */
    profile?: boolean;
}

const STYLE = `
.ori-inspector{position:fixed;top:0;right:0;width:300px;max-height:100vh;overflow:auto;z-index:9999;background:rgba(20,22,26,.92);color:#d8dce3;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;border-left:1px solid #3a3f48}
.ori-inspector section{border-bottom:1px solid #3a3f48}
.ori-inspector h3{margin:0;padding:4px 8px;font:inherit;font-weight:bold;background:#2a2e36;cursor:pointer;user-select:none}
.ori-inspector section.closed>div{display:none}
.ori-inspector .row{padding:1px 8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.ori-inspector .row:hover{background:#333842}
.ori-inspector .row.selected{background:#2f5d9a;color:#fff}
.ori-inspector .row.off{opacity:.45}
.ori-inspector .tag{color:#8b93a1;margin-left:6px}
.ori-inspector label{display:flex;align-items:center;gap:4px;padding:1px 8px}
.ori-inspector label span{flex:0 0 78px;color:#aab2bf}
.ori-inspector input[type=number]{width:58px;background:#15171b;color:inherit;border:1px solid #3a3f48;font:inherit;padding:0 2px}
.ori-inspector input[type=text]{flex:1;min-width:0;background:#15171b;color:inherit;border:1px solid #3a3f48;font:inherit;padding:0 2px}
.ori-inspector table{border-collapse:collapse;width:100%}
.ori-inspector td{padding:0 8px;text-align:right}
.ori-inspector td:first-child{text-align:left}
.ori-inspector .bar{display:inline-block;height:6px;background:#4f8fdd;vertical-align:middle}
.ori-inspector .empty{padding:2px 8px;color:#8b93a1}
`;

/**
 * A panel on the page that shows what an engine is drawing: the scene tree, the transform,
 * components and material of the selected object, and what every render pass costs.
 *
 * ```ts
 * import { Inspector } from '@orillusion/inspector';
 * const inspector = new Inspector(engine, view);
 * // ...
 * inspector.destroy();
 * ```
 *
 * It reads the scene on a timer and writes back what is edited; it keeps no state of its own
 * beyond the selection, so it can be created and destroyed at any time.
 */
export class Inspector {
    public readonly engine: Engine3D;
    public readonly view: View3D;
    /** The panel. */
    public readonly element: HTMLDivElement;
    /** The object whose properties are shown, or null. */
    public selected: Object3D | null = null;

    private _timer: number;
    private _profiled: boolean;
    private _tree: HTMLDivElement;
    private _object: HTMLDivElement;
    private _passes: HTMLDivElement;
    private _stats: HTMLDivElement;
    private _treeKey = '';
    private _objectKey = '';
    private _profile: HTMLInputElement;

    constructor(engine: Engine3D, view: View3D, options: InspectorOptions = {}) {
        this.engine = engine;
        this.view = view;
        if (!document.getElementById('ori-inspector-style')) {
            const style = document.createElement('style');
            style.id = 'ori-inspector-style';
            style.textContent = STYLE;
            document.head.appendChild(style);
        }
        this.element = document.createElement('div');
        this.element.className = 'ori-inspector';
        // Keep clicks in the panel away from the engine's camera controls. Keys typed into
        // its fields are left alone by the engine's input system itself.
        for (const type of ['pointerdown', 'wheel']) this.element.addEventListener(type, e => e.stopPropagation());
        this._stats = this._section('Frame');
        this._tree = this._section('Scene');
        this._object = this._section('Object');
        this._passes = this._section('Render passes');
        const toggle = document.createElement('label');
        toggle.innerHTML = '<span>GPU timings</span>';
        this._profile = document.createElement('input');
        this._profile.type = 'checkbox';
        // An application that profiles on its own keeps doing so, with or without the panel.
        this._profiled = GPUProfiler.of(this.engine.context3D).enabled;
        this._profile.checked = options.profile ?? this._profiled;
        this._profile.onchange = () => { GPUProfiler.of(this.engine.context3D).enabled = this._profile.checked; };
        toggle.appendChild(this._profile);
        this._passes.parentElement!.insertBefore(toggle, this._passes);
        GPUProfiler.of(this.engine.context3D).enabled = this._profile.checked;
        (options.parent ?? document.body).appendChild(this.element);
        this.refresh();
        this._timer = window.setInterval(() => this.refresh(), options.interval ?? 250);
    }

    private _section(title: string): HTMLDivElement {
        const section = document.createElement('section');
        const head = document.createElement('h3');
        head.textContent = title;
        head.onclick = () => section.classList.toggle('closed');
        const body = document.createElement('div');
        section.append(head, body);
        this.element.appendChild(section);
        return body;
    }

    /** The scene as rows, depth first. */
    public tree(): InspectorNode[] {
        const rows: InspectorNode[] = [];
        const walk = (object: Object3D, depth: number) => {
            rows.push({
                object, depth,
                name: object.name || object.constructor.name || '(unnamed)',
                components: Array.from(object.components.values()).map(c => c.constructor.name).filter(n => n !== 'Transform'),
            });
            for (const child of object.entityChildren) walk(child as Object3D, depth + 1);
        };
        if (this.view.scene) for (const child of this.view.scene.entityChildren) walk(child as Object3D, 0);
        return rows;
    }

    /** Show the properties of `object`; null clears the selection. */
    public select(object: Object3D | null): void {
        this.selected = object;
        this._treeKey = this._objectKey = '';
        this.refresh();
    }

    /** Bring the panel up to date with the scene. Runs on a timer; call it to force an update. */
    public refresh(): void {
        // The engine was disposed under the panel: there is nothing left to show.
        if (this.engine.disposed) return this.destroy();
        this._refreshStats();
        this._refreshTree();
        this._refreshObject();
        this._refreshPasses();
    }

    private _refreshStats(): void {
        const gpu = this.engine.context3D.gpuContext;
        const profiler = GPUProfiler.of(this.engine.context3D);
        const size = `${this.engine.context3D.windowWidth}×${this.engine.context3D.windowHeight}`;
        const timing = profiler.enabled && profiler.measuredFrames ? ` · gpu ${profiler.frameGpuMs.toFixed(2)} ms · cpu ${profiler.frameCpuMs.toFixed(2)} ms` : '';
        this._stats.innerHTML = `<div class="empty">${size} · ${gpu.drawCount} draws · ${gpu.renderPassCount} passes${timing}</div>`;
    }

    private _refreshTree(): void {
        const rows = this.tree();
        // Rebuild only when the list changed: a rebuild under the pointer would eat clicks.
        const key = rows.map(r => `${r.object.instanceID}:${r.depth}:${r.name}:${r.object.transform.enable}:${r.components.join(',')}`).join('|') + '#' + (this.selected?.instanceID ?? '');
        if (key === this._treeKey) return;
        this._treeKey = key;
        this._tree.textContent = '';
        if (!rows.length) this._tree.innerHTML = '<div class="empty">empty scene</div>';
        for (const row of rows) {
            const div = document.createElement('div');
            div.className = 'row' + (row.object === this.selected ? ' selected' : '') + (row.object.transform.enable ? '' : ' off');
            div.style.paddingLeft = 8 + row.depth * 12 + 'px';
            div.dataset.id = String(row.object.instanceID);
            div.textContent = row.name;
            if (row.components.length) {
                const tag = document.createElement('span');
                tag.className = 'tag';
                tag.textContent = row.components.join(' ');
                div.appendChild(tag);
            }
            div.onclick = () => this.select(row.object === this.selected ? null : row.object);
            this._tree.appendChild(div);
        }
    }

    private _number(label: string, get: () => number, set: (v: number) => void, step = 0.1): HTMLInputElement {
        const input = document.createElement('input');
        input.type = 'number';
        input.step = String(step);
        input.title = label;
        input.dataset.field = label;
        input.value = String(+get().toFixed(4));
        input.oninput = () => { const v = parseFloat(input.value); if (Number.isFinite(v)) set(v); };
        // Follow the scene, except while the field is being typed in.
        (input as any)._sync = () => { if (document.activeElement !== input) input.value = String(+get().toFixed(4)); };
        return input;
    }

    private _line(label: string, ...inputs: HTMLElement[]): HTMLLabelElement {
        const line = document.createElement('label');
        const span = document.createElement('span');
        span.textContent = label;
        line.append(span, ...inputs);
        return line;
    }

    private _refreshObject(): void {
        const object = this.selected;
        if (object && (object as any)._dispose) this.selected = null;
        const o = this.selected;
        const materials = o ? this._materials(o) : [];
        const key = o ? `${o.instanceID}:${Array.from(o.components.values()).map(c => c.constructor.name)}:${materials.map(m => m.instanceID)}` : '';
        if (key === this._objectKey) {
            this._object.querySelectorAll('input').forEach(input => (input as any)._sync?.());
            return;
        }
        this._objectKey = key;
        this._object.textContent = '';
        if (!o) {
            this._object.innerHTML = '<div class="empty">select an object in the scene</div>';
            return;
        }
        const name = document.createElement('input');
        name.type = 'text';
        name.value = o.name ?? '';
        name.dataset.field = 'name';
        name.oninput = () => { o.name = name.value; };
        this._object.appendChild(this._line('name', name));
        const enable = document.createElement('input');
        enable.type = 'checkbox';
        enable.dataset.field = 'enable';
        enable.checked = o.transform.enable;
        enable.onchange = () => { o.transform.enable = enable.checked; };
        (enable as any)._sync = () => { enable.checked = o.transform.enable; };
        this._object.appendChild(this._line('enabled', enable));
        const t: any = o;
        const axes = ['x', 'y', 'z'];
        this._object.appendChild(this._line('position', ...axes.map(a => this._number(`position.${a}`, () => t[a], v => { t[a] = v; }))));
        this._object.appendChild(this._line('rotation', ...axes.map(a => this._number(`rotation.${a}`, () => t['rotation' + a.toUpperCase()], v => { t['rotation' + a.toUpperCase()] = v; }, 1))));
        this._object.appendChild(this._line('scale', ...axes.map(a => this._number(`scale.${a}`, () => t['scale' + a.toUpperCase()], v => { t['scale' + a.toUpperCase()] = v; }))));
        for (const component of o.components.values()) {
            const type = component.constructor.name;
            if (type === 'Transform') continue;
            const on = document.createElement('input');
            on.type = 'checkbox';
            on.dataset.field = `component.${type}`;
            on.checked = component.enable;
            on.onchange = () => { component.enable = on.checked; };
            (on as any)._sync = () => { on.checked = component.enable; };
            this._object.appendChild(this._line(type, on));
        }
        materials.forEach((material: any, index) => {
            const title = document.createElement('div');
            title.className = 'empty';
            title.textContent = `material ${index}: ${material.constructor.name}${material.name ? ' ' + material.name : ''}`;
            this._object.appendChild(title);
            if (material.baseColor instanceof Color) {
                const channels = ['r', 'g', 'b', 'a'];
                this._object.appendChild(this._line('baseColor', ...channels.map(c => this._number(`material${index}.baseColor.${c}`, () => material.baseColor[c], v => {
                    const color = material.baseColor.clone();
                    color[c] = v;
                    material.baseColor = color;
                }, 0.05))));
            }
            for (const field of ['roughness', 'metallic', 'emissiveIntensity', 'alphaCutoff', 'envIntensity']) {
                let value: any;
                try { value = material[field]; } catch { value = undefined; }
                if (typeof value !== 'number') continue;
                this._object.appendChild(this._line(field, this._number(`material${index}.${field}`, () => material[field], v => { material[field] = v; }, 0.05)));
            }
        });
    }

    private _materials(object: Object3D): any[] {
        const list: any[] = [];
        for (const component of object.components.values()) {
            if (component instanceof RenderNode && component.materials) for (const m of component.materials) if (m && !list.includes(m)) list.push(m);
        }
        return list;
    }

    private _refreshPasses(): void {
        const profiler = GPUProfiler.of(this.engine.context3D);
        const job: any = this.engine.getRenderJob(this.view);
        const graphPasses: any[] = job?.graph?.passes ?? [];
        const measured = new Map<string, GPUProfileEntry>();
        if (profiler.enabled) for (const entry of profiler.results) measured.set(entry.name, entry);
        const longest = Math.max(0.01, ...Array.from(measured.values()).map(e => e.gpuMs));
        let html = '<table>';
        for (const pass of graphPasses) {
            const entry = measured.get(pass.name);
            const gpu = entry ? `${entry.gpuMs.toFixed(2)}` : '';
            const cpu = entry ? `${entry.cpuMs.toFixed(2)}` : '';
            const bar = entry ? `<span class="bar" style="width:${Math.round(40 * entry.gpuMs / longest)}px"></span>` : '';
            html += `<tr data-pass="${pass.name}"${pass.enabled ? '' : ' style="opacity:.45"'}><td>${pass.name}</td><td>${bar}</td><td>${gpu}</td><td>${cpu}</td></tr>`;
        }
        html += '</table>';
        if (profiler.enabled && !profiler.supported) html += '<div class="empty">no timestamp queries on this device: CPU times only</div>';
        this._passes.innerHTML = html;
    }

    /** Remove the panel and stop the timer. GPU timings go back to what they were before the panel. */
    public destroy(): void {
        window.clearInterval(this._timer);
        if (!this.engine.disposed) GPUProfiler.of(this.engine.context3D).enabled = this._profiled;
        this.element.remove();
    }
}
