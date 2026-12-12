/**
 * Triangles sorted into the cells of a box, to find how far a point is from the nearest
 * of them.
 *
 * @internal
 */
export class TriangleGrid {
    private _cell: number;
    private _dims: Int32Array = new Int32Array(3);
    private _start: Uint32Array;
    private _items: Uint32Array;
    private _stamp: Int32Array;
    private _turn: number = 0;
    /** The triangle the last call of {@link nearest} found nearest; -1 when it found none. */
    public hit: number = -1;

    /**
     * @param P positions, `stride` numbers per vertex, the first three its place
     * @param tris vertex numbers, three per triangle
     * @param min the least corner of a box around the triangles and around every point that will be asked about
     * @param max the other corner
     * @param cellsPerTriangle cells there may be for each triangle: more make a search shorter and the grid larger
     */
    constructor(private _P: ArrayLike<number>, private _stride: number, private _tris: ArrayLike<number>, private _min: ArrayLike<number>, max: ArrayLike<number>, cellsPerTriangle: number = 16) {
        const n = _tris.length / 3, P = _P, stride = _stride;
        // Cells about as large as the triangles, and not many more of them.
        let size = 0;
        for (let t = 0; t < n; t++) {
            const a = _tris[t * 3] * stride, b = _tris[t * 3 + 1] * stride, c = _tris[t * 3 + 2] * stride;
            for (let k = 0; k < 3; k++) size += Math.max(P[a + k], P[b + k], P[c + k]) - Math.min(P[a + k], P[b + k], P[c + k]);
        }
        const extent = [max[0] - _min[0], max[1] - _min[1], max[2] - _min[2]];
        let cell = Math.max(n ? size / n * 0.4 : 0, Math.max(extent[0], extent[1], extent[2]) / 64, 1e-30);
        for (; ;) {
            let cells = 1;
            for (let k = 0; k < 3; k++) cells *= this._dims[k] = Math.max(1, Math.ceil(extent[k] / cell));
            if (cells <= n * cellsPerTriangle + 64) break;
            cell *= 1.26;
        }
        this._cell = cell;
        const cells = this._dims[0] * this._dims[1] * this._dims[2];
        const count = new Uint32Array(cells + 1);
        const lo = new Int32Array(3), hi = new Int32Array(3);
        const range = (t: number) => {
            const a = _tris[t * 3] * stride, b = _tris[t * 3 + 1] * stride, c = _tris[t * 3 + 2] * stride;
            for (let k = 0; k < 3; k++) {
                lo[k] = this._at(Math.min(P[a + k], P[b + k], P[c + k]), k);
                hi[k] = this._at(Math.max(P[a + k], P[b + k], P[c + k]), k);
            }
        };
        const dy = this._dims[1], dz = this._dims[2];
        for (let t = 0; t < n; t++) {
            range(t);
            for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) count[(x * dy + y) * dz + z + 1]++;
        }
        for (let i = 0; i < cells; i++) count[i + 1] += count[i];
        this._start = count;
        this._items = new Uint32Array(count[cells]);
        const fill = count.slice(0, cells);
        for (let t = 0; t < n; t++) {
            range(t);
            for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) this._items[fill[(x * dy + y) * dz + z]++] = t;
        }
        this._stamp = new Int32Array(n).fill(-1);
    }

    private _at(v: number, k: number): number {
        const i = Math.floor((v - this._min[k]) / this._cell);
        return i < 0 ? 0 : i >= this._dims[k] ? this._dims[k] - 1 : i;
    }

    /**
     * The square of the distance from a point to the nearest triangle; infinite when there is none.
     * @param limit a square of a distance the caller does not tell larger ones from: the search stops there
     * @param enough a square of a distance that is small enough: the first triangle found that near is the answer
     * @param owner a number for each triangle, with `skip`: the triangles with that number are passed over
     */
    public nearest(px: number, py: number, pz: number, limit: number = Infinity, enough: number = -1, owner?: Int32Array, skip?: number): number {
        const dims = this._dims, dy = dims[1], dz = dims[2], start = this._start, items = this._items, stamp = this._stamp;
        const cx = this._at(px, 0), cy = this._at(py, 1), cz = this._at(pz, 2);
        const turn = ++this._turn, most = Math.max(dims[0], dy, dz);
        const min = this._min, cell = this._cell;
        let best = Infinity;
        this.hit = -1;
        for (let r = 0; r <= most; r++) {
            const x0 = Math.max(0, cx - r), x1 = Math.min(dims[0] - 1, cx + r), y0 = Math.max(0, cy - r), y1 = Math.min(dy - 1, cy + r), z0 = Math.max(0, cz - r), z1 = Math.min(dz - 1, cz + r);
            for (let x = x0; x <= x1; x++) {
                const edgeX = x === cx - r || x === cx + r;
                for (let y = y0; y <= y1; y++) {
                    // Only the shell of the cube: its inside was looked at in the rounds before.
                    const shell = edgeX || y === cy - r || y === cy + r;
                    for (let z = shell ? z0 : cz - r; z <= z1; z += shell ? 1 : 2 * r) {
                        if (z < z0) continue;
                        const c = (x * dy + y) * dz + z;
                        if (start[c] === start[c + 1]) continue;
                        if (r > 0 && best < Infinity) {
                            // A cell that is farther than what was found has nothing nearer.
                            const lx = min[0] + x * cell - px, ly = min[1] + y * cell - py, lz = min[2] + z * cell - pz;
                            const ex = lx > 0 ? lx : lx < -cell ? -cell - lx : 0, ey = ly > 0 ? ly : ly < -cell ? -cell - ly : 0, ez = lz > 0 ? lz : lz < -cell ? -cell - lz : 0;
                            if (ex * ex + ey * ey + ez * ez >= best) continue;
                        }
                        for (let i = start[c]; i < start[c + 1]; i++) {
                            const t = items[i];
                            if (stamp[t] === turn) continue;
                            stamp[t] = turn;
                            if (owner && owner[t] === skip) continue;
                            const d = this._distance(t, px, py, pz);
                            if (d < best) { best = d; this.hit = t; }
                            if (d <= enough) return d;
                        }
                    }
                }
            }
            // What was not looked at is at least `r` cells away.
            const reach = (r * this._cell) ** 2;
            if (best <= reach || reach >= limit) break;
        }
        return best;
    }

    private _distance(t: number, px: number, py: number, pz: number): number {
        const P = this._P, s = this._stride, a = this._tris[t * 3] * s, b = this._tris[t * 3 + 1] * s, c = this._tris[t * 3 + 2] * s;
        const ax = P[a], ay = P[a + 1], az = P[a + 2];
        const abx = P[b] - ax, aby = P[b + 1] - ay, abz = P[b + 2] - az, acx = P[c] - ax, acy = P[c + 1] - ay, acz = P[c + 2] - az;
        const apx = px - ax, apy = py - ay, apz = pz - az;
        // The nearest point as a + u * ab + v * ac, by the region of the triangle it falls in.
        const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
        let u = 0, v = 0;
        if (!(d1 <= 0 && d2 <= 0)) {
            const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
            const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
            const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
            const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
            const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
            if (d3 >= 0 && d4 <= d3) { u = 1; }
            else if (vc <= 0 && d1 >= 0 && d3 <= 0) { u = d1 / (d1 - d3 || 1); }
            else if (d6 >= 0 && d5 <= d6) { v = 1; }
            else if (vb <= 0 && d2 >= 0 && d6 <= 0) { v = d2 / (d2 - d6 || 1); }
            else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { v = (d4 - d3) / ((d4 - d3) + (d5 - d6) || 1); u = 1 - v; }
            else { const sum = va + vb + vc || 1; u = vb / sum; v = vc / sum; }
        }
        const dx = apx - abx * u - acx * v, dy = apy - aby * u - acy * v, dz = apz - abz * u - acz * v;
        return dx * dx + dy * dy + dz * dz;
    }
}
