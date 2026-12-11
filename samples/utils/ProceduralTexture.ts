/**
 * Textures the samples draw themselves instead of fetching them: a sample that only needs
 * "some pattern" on a surface then runs without an asset server. Each function returns a
 * data URL, which goes wherever a texture URL goes (`res.loadTexture`, `BitmapTexture2D.load`).
 */

function draw(size: number, paint: (g: CanvasRenderingContext2D, size: number) => void): string {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    paint(canvas.getContext('2d')!, size);
    return canvas.toDataURL('image/png');
}

const cache: { [key: string]: string } = {};

/** A light surface ruled into `cells` squares, every fourth line heavier: shows UV mapping and stretch. */
export function gridTextureURL(cells: number = 8, size: number = 512): string {
    return cache[`grid${cells}:${size}`] ??= draw(size, (g, s) => {
        g.fillStyle = '#d9dce0';
        g.fillRect(0, 0, s, s);
        const step = s / cells;
        for (let i = 0; i <= cells; i++) {
            const heavy = i % 4 === 0;
            g.fillStyle = heavy ? '#3c4250' : '#8a909c';
            const w = heavy ? 4 : 2, at = Math.round(i * step) - w / 2;
            g.fillRect(at, 0, w, s);
            g.fillRect(0, at, s, w);
        }
    });
}

/** Rounded tiles in two tones on a dark ground. */
export function cellTextureURL(cells: number = 8, size: number = 512): string {
    return cache[`cell${cells}:${size}`] ??= draw(size, (g, s) => {
        g.fillStyle = '#20242c';
        g.fillRect(0, 0, s, s);
        const step = s / cells, gap = step * 0.08, r = step * 0.18;
        for (let y = 0; y < cells; y++) for (let x = 0; x < cells; x++) {
            g.fillStyle = (x + y) % 2 ? '#5fa8d8' : '#e6edf2';
            g.beginPath();
            g.roundRect(x * step + gap, y * step + gap, step - 2 * gap, step - 2 * gap, r);
            g.fill();
        }
    });
}

/** A white arrow pointing up on a transparent ground. */
export function arrowTextureURL(size: number = 256): string {
    return cache[`arrow${size}`] ??= draw(size, (g, s) => {
        g.clearRect(0, 0, s, s);
        g.fillStyle = '#ffffff';
        g.beginPath();
        g.moveTo(s * 0.5, s * 0.08);
        g.lineTo(s * 0.88, s * 0.5);
        g.lineTo(s * 0.64, s * 0.5);
        g.lineTo(s * 0.64, s * 0.92);
        g.lineTo(s * 0.36, s * 0.92);
        g.lineTo(s * 0.36, s * 0.5);
        g.lineTo(s * 0.12, s * 0.5);
        g.closePath();
        g.fill();
    });
}
