// Draws every card twice (light and dark) into profile/cards/ and writes README.md.
// Everything personal comes from profile/config.json; the numbers come from
// profile/data/github.json (see fetch.mjs) or, without it, labelled sample data.
//
// The cards are loaded by GitHub as images: no JavaScript, no hover, no outside
// files. Each SVG carries its own subsets of the fonts it uses (the portfolio's
// Tenor Sans and Nunito Sans, JetBrains Mono for what is code) and animates with CSS keyframes only. The un-animated state is always the finished card.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';
import * as simpleIcons from 'simple-icons';
import subsetFont from 'subset-font';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(ROOT);
const CARDS = path.join(ROOT, 'cards');

const FULL = 1280;
const GAP = 24; // between cards that share a README row
// Cards that share a row are drawn into equal slots of the full width with the
// gap inside the image, so the row's outer edges line up with a full card's.
const slotWidth = (count) => (FULL - (count - 1) * GAP) / count;
const HALF = slotWidth(2);
const PAD = 36;
const CHAR = 0.6; // JetBrains Mono advance width in em
const STEP = 0.05; // animation delays are quantised to this many seconds
const CLEAR_START = 92; // % of the loop at which a card clears
const CLEAR_END = 95;
const PHOTO_GRID = 40;
const PHOTO_DETAIL = 10; // photo pixels read per portrait cell, each way
const SHADES = 7;

/* ------------------------------------------------------------------ helpers */

const esc = (value) =>
    String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

const num = (value) => +value.toFixed(2);

const slug = (value) =>
    value
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

function hexToRgb(hex) {
    const value = parseInt(hex.slice(1), 16);
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function mix(from, to, amount) {
    const a = hexToRgb(from);
    const b = hexToRgb(to);
    return (
        '#' +
        a
            .map((channel, i) =>
                Math.round(channel + (b[i] - channel) * amount)
                    .toString(16)
                    .padStart(2, '0'),
            )
            .join('')
            .toUpperCase()
    );
}

// Evenly spaced samples along a polyline of colours.
function sampleRamp(stops, count) {
    return Array.from({ length: count }, (_, i) => {
        const position = (i / (count - 1)) * (stops.length - 1);
        const index = Math.min(Math.floor(position), stops.length - 2);
        return mix(stops[index], stops[index + 1], position - index);
    });
}

function seededRandom(seed) {
    let state = parseInt(
        createHash('sha1').update(seed).digest('hex').slice(0, 8),
        16,
    );
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function wrap(text, firstMax, restMax = firstMax) {
    const lines = [];
    let current = '';
    for (const word of text.split(/\s+/)) {
        const max = lines.length ? restMax : firstMax;
        if (current && (current + ' ' + word).length > max) {
            lines.push(current);
            current = word;
        } else {
            current = current ? current + ' ' + word : word;
        }
    }
    if (current) {
        lines.push(current);
    }
    return lines;
}

function clampLines(lines, max) {
    if (lines.length <= max) {
        return lines;
    }
    const kept = lines.slice(0, max);
    kept[max - 1] = kept[max - 1].replace(/.{0,2}$/, '') + '…';
    return kept;
}

const formatNumber = (value) =>
    value >= 10000
        ? (value / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
        : value.toLocaleString('en-US');

const formatDate = (date) =>
    new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
    });

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/* ------------------------------------------------------------------- themes */

function buildTheme(colors) {
    const [s0, s1, s2, s3, s4] = colors.squares;
    const theme = {
        ...colors,
        // What a tile or a tag stands on: one step off the card.
        surface: colors.surface ?? colors.card,
        // The dot field's ink, and the red a line of text is set in.
        field: colors.field ?? colors.border,
        accentText: colors.accentText ?? colors.accent,
        sq: colors.squares,
        // Seven shades for the portrait and the language grid, from faint to full.
        ramp: sampleRamp([mix(s0, s1, 0.35), s1, s2, s3, s4], SHADES),
    };
    // The portrait may have a colour of its own: `portrait` lists its stops
    // from faint to full. Without it the portrait is drawn in the squares' ink.
    theme.portrait = colors.portrait
        ? sampleRamp(colors.portrait, SHADES)
        : theme.ramp;
    return theme;
}

/* -------------------------------------------------------------------- fonts */

// Three voices: the portfolio's title face (Tenor Sans: titles, figures and,
// set in tracked capitals, the labels), its body sans (Nunito Sans) for prose,
// and the mono for what is code. The portfolio's display serif has exactly two
// places on the site and none here.
const FACES = {
    mono400: { family: 'JBM', weight: 400, file: 'JetBrainsMono-Regular.ttf' },
    mono700: { family: 'JBM', weight: 700, file: 'JetBrainsMono-Bold.ttf' },
    label400: { family: 'JLL', weight: 400, file: 'TenorSans-Regular.ttf', cls: 'fl' },
    body400: { family: 'JLB', weight: 400, file: 'NunitoSans-Regular.ttf', cls: 'fb' },
    body700: { family: 'JLB', weight: 700, file: 'NunitoSans-Bold.ttf', cls: 'fb' },
};
const FALLBACKS = {
    fl: "JLL,'Helvetica Neue',Arial,sans-serif",
    fb: "JLB,'Helvetica Neue',Arial,sans-serif",
};

// Advance widths straight from the font file (cmap format 4 and hmtx), so a
// proportional face can be wrapped and boxed without a browser. No kerning:
// the result is a hair wide, which is the safe side for a box.
function readAdvances(font) {
    const tables = {};
    for (let i = 0; i < font.readUInt16BE(4); i++) {
        const entry = 12 + i * 16;
        tables[font.toString('latin1', entry, entry + 4)] = font.readUInt32BE(entry + 8);
    }
    const unitsPerEm = font.readUInt16BE(tables.head + 18);
    const metrics = font.readUInt16BE(tables.hhea + 34);
    const advance = (glyph) =>
        font.readUInt16BE(tables.hmtx + Math.min(glyph, metrics - 1) * 4);
    let table = 0;
    for (let i = 0; i < font.readUInt16BE(tables.cmap + 2); i++) {
        const offset = tables.cmap + font.readUInt32BE(tables.cmap + 4 + i * 8 + 4);
        if (font.readUInt16BE(offset) === 4) {
            table = offset;
        }
    }
    const segments = font.readUInt16BE(table + 6) / 2;
    const ends = table + 14;
    const starts = ends + segments * 2 + 2;
    const deltas = starts + segments * 2;
    const ranges = deltas + segments * 2;
    const glyphOf = (code) => {
        for (let segment = 0; segment < segments; segment++) {
            if (code > font.readUInt16BE(ends + segment * 2)) {
                continue;
            }
            const start = font.readUInt16BE(starts + segment * 2);
            if (code < start) {
                return 0;
            }
            const delta = font.readUInt16BE(deltas + segment * 2);
            const range = font.readUInt16BE(ranges + segment * 2);
            if (!range) {
                return (code + delta) & 0xffff;
            }
            const glyph = font.readUInt16BE(
                ranges + segment * 2 + range + (code - start) * 2,
            );
            return glyph ? (glyph + delta) & 0xffff : 0;
        }
        return 0;
    };
    return (text) =>
        [...text].reduce(
            (sum, character) => sum + advance(glyphOf(character.codePointAt(0))),
            0,
        ) / unitsPerEm;
}

for (const face of Object.values(FACES)) {
    face.data = await readFile(path.join(ROOT, 'assets/fonts', face.file));
    face.em = readAdvances(face.data);
}
const fontCache = new Map();

// Width in pixels of a line set in one of the faces.
function measure(face, value, size, spacing = 0) {
    const text = String(value);
    return (FACES[face].em(text) + spacing * [...text].length) * size;
}

// Breaks prose into lines no wider than `width` pixels.
function wrapWidth(text, face, size, width) {
    const lines = [];
    let current = '';
    for (const word of text.split(/\s+/)) {
        const next = current ? current + ' ' + word : word;
        if (current && measure(face, next, size) > width) {
            lines.push(current);
            current = word;
        } else {
            current = next;
        }
    }
    if (current) {
        lines.push(current);
    }
    return lines;
}

async function subsetFace(face, characters) {
    const text = [...characters].sort().join('');
    const key = face + text;
    if (!fontCache.has(key)) {
        const subset = await subsetFont(FACES[face].data, text, {
            targetFormat: 'woff2',
        });
        fontCache.set(key, subset.toString('base64'));
    }
    return fontCache.get(key);
}

/* --------------------------------------------------------------------- logo */

// A mark is an SVG in profile/assets/: the brand's for the header, a project's
// own for its card. Its drawing is inlined, since a card cannot load a second
// file.
async function loadLogo(file) {
    if (!file) {
        return null;
    }
    const svg = await readFile(path.join(ROOT, file), 'utf8');
    const [, width, height] = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
    return {
        size: Math.max(+width, +height),
        markup: svg.replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, ''),
    };
}

/* -------------------------------------------------------------------- icons */

const BRAND_ICONS = new Map(
    Object.values(simpleIcons)
        .filter((icon) => icon && icon.slug && icon.path)
        .map((icon) => [icon.slug, icon]),
);

// Line icons for what simple-icons does not carry, on a 24 unit grid.
const LINE_ICONS = {
    linkedin:
        '<rect x="3" y="3" width="18" height="18"/><path d="M8 11v6M8 7.5v.01M12 11v6M12 14a2.5 2.5 0 0 1 5 0v3"/>',
    mail: '<rect x="3" y="5" width="18" height="14"/><path d="m3 7 9 6 9-6"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    pest: '<rect x="3" y="3" width="18" height="18"/><path d="m8 12.5 3 3 5-6.5"/>',
    code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/>',
};

function drawIcon(name, x, y, size, color) {
    const scale = num(size / 24);
    const brand = BRAND_ICONS.get(name);
    if (brand) {
        return `<path transform="translate(${num(x)} ${num(y)}) scale(${scale})" fill="${color}" d="${brand.path}"/>`;
    }
    return `<g transform="translate(${num(x)} ${num(y)}) scale(${scale})" fill="none" stroke="${color}" stroke-width="1.1" stroke-linecap="square" stroke-linejoin="miter">${LINE_ICONS[name] ?? LINE_ICONS.code}</g>`;
}

/* --------------------------------------------------------------- pixel font */

const GLYPHS = {
    A: '01110 10001 10001 11111 10001 10001 10001',
    B: '11110 10001 10001 11110 10001 10001 11110',
    C: '01110 10001 10000 10000 10000 10001 01110',
    D: '11110 10001 10001 10001 10001 10001 11110',
    E: '11111 10000 10000 11110 10000 10000 11111',
    F: '11111 10000 10000 11110 10000 10000 10000',
    G: '01110 10001 10000 10111 10001 10001 01111',
    H: '10001 10001 10001 11111 10001 10001 10001',
    I: '11111 00100 00100 00100 00100 00100 11111',
    J: '00111 00010 00010 00010 00010 10010 01100',
    K: '10001 10010 10100 11000 10100 10010 10001',
    L: '10000 10000 10000 10000 10000 10000 11111',
    M: '10001 11011 10101 10101 10001 10001 10001',
    N: '10001 10001 11001 10101 10011 10001 10001',
    O: '01110 10001 10001 10001 10001 10001 01110',
    P: '11110 10001 10001 11110 10000 10000 10000',
    Q: '01110 10001 10001 10001 10101 10010 01101',
    R: '11110 10001 10001 11110 10100 10010 10001',
    S: '01111 10000 10000 01110 00001 00001 11110',
    T: '11111 00100 00100 00100 00100 00100 00100',
    U: '10001 10001 10001 10001 10001 10001 01110',
    V: '10001 10001 10001 10001 10001 01010 00100',
    W: '10001 10001 10001 10101 10101 10101 01010',
    X: '10001 10001 01010 00100 01010 10001 10001',
    Y: '10001 10001 01010 00100 00100 00100 00100',
    Z: '11111 00001 00010 00100 01000 10000 11111',
    Ä: '01010 00000 01110 10001 11111 10001 10001',
    Ö: '01010 00000 01110 10001 10001 10001 01110',
    Ü: '01010 00000 10001 10001 10001 10001 01110',
    0: '01110 10001 10011 10101 11001 10001 01110',
    1: '00100 01100 00100 00100 00100 00100 01110',
    2: '01110 10001 00001 00010 00100 01000 11111',
    3: '11110 00001 00001 01110 00001 00001 11110',
    4: '00010 00110 01010 10010 11111 00010 00010',
    5: '11111 10000 11110 00001 00001 10001 01110',
    6: '00110 01000 10000 11110 10001 10001 01110',
    7: '11111 00001 00010 00100 01000 01000 01000',
    8: '01110 10001 10001 01110 10001 10001 01110',
    9: '01110 10001 10001 01111 00001 00010 01100',
    '-': '00000 00000 00000 01110 00000 00000 00000',
    '.': '00000 00000 00000 00000 00000 00000 00100',
    _: '00000 00000 00000 00000 00000 00000 11111',
    ' ': '000 000 000 000 000 000 000',
};

// The name as a set of "column,row" cells, plus its width in columns.
function layoutName(name) {
    const cells = new Set();
    let column = 0;
    for (const letter of name.toUpperCase()) {
        const rows = (GLYPHS[letter] ?? GLYPHS['-']).split(' ');
        rows.forEach((row, y) => {
            [...row].forEach((bit, x) => {
                if (bit === '1') {
                    cells.add(`${column + x},${y}`);
                }
            });
        });
        column += rows[0].length + 1;
    }
    return { cells, columns: column - 1 };
}

/* -------------------------------------------------------------------- photo */

// The portrait as PHOTO_GRID² brightness levels: -1 is background, 0 is the
// darkest shade and SHADES - 1 the brightest. A photo sampled straight down
// to the grid comes out speckled, so each cell is read from PHOTO_DETAIL²
// pixels, after a small median filter has taken out curls and stubble, and the
// result is cleaned up in five steps:
//   0. brightness leans on the red channel, where skin stands out from hair
//      and cloth, and a part of the one-sided studio light is taken out;
//      features are read from the green channel, where lips, brows and
//      lashes are darkest and teeth brightest;
//   1. the outline keeps only cells the subject mostly covers, without stray
//      cells, notches or islands;
//   2. the tone of a cell is half its own and half its surroundings, so skin
//      and hair become calm areas without the face going soft;
//   3. what clearly differs from its surroundings (eyes, brows, nostrils,
//      lips, teeth) is drawn back in, small differences not at all;
//   4. a cell one shade off from most of its neighbours joins them.
async function loadPhoto(photo) {
    const image = sharp(path.join(ROOT, photo.file));
    const meta = await image.metadata();
    const crop = photo.crop ?? { x: 0, y: 0, size: 1 };
    const side = Math.min(meta.width, meta.height);
    const size = Math.round(side * crop.size);
    const width = PHOTO_GRID * PHOTO_DETAIL;
    const { data } = await image
        .extract({
            left: Math.min(Math.round(meta.width * crop.x), meta.width - size),
            top: Math.min(Math.round(meta.height * crop.y), meta.height - size),
            width: size,
            height: size,
        })
        .resize(width, width, { fit: 'fill' })
        .median(3)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const count = PHOTO_GRID * PHOTO_GRID;
    const coverage = new Array(count).fill(0);
    const colour = Array.from({ length: count }, () => [0, 0, 0]);
    const mean = new Array(count).fill(0);
    const marks = new Array(count).fill(0);
    const shadow = new Array(count).fill(0);

    for (let cell = 0; cell < count; cell++) {
        const left = (cell % PHOTO_GRID) * PHOTO_DETAIL;
        const top = Math.floor(cell / PHOTO_GRID) * PHOTO_DETAIL;
        const solid = [];
        let weight = 0;
        for (let y = 0; y < PHOTO_DETAIL; y++) {
            for (let x = 0; x < PHOTO_DETAIL; x++) {
                const i = ((top + y) * width + left + x) * 4;
                const alpha = data[i + 3] / 255;
                weight += alpha;
                for (let channel = 0; channel < 3; channel++) {
                    colour[cell][channel] += data[i + channel] * alpha;
                }
                if (alpha > 0.5) {
                    solid.push(feature(data[i], data[i + 1], data[i + 2]));
                }
            }
        }
        coverage[cell] = weight / PHOTO_DETAIL ** 2;
        colour[cell] = colour[cell].map((sum) => (weight ? sum / weight : 0));
        mean[cell] = brightness(...colour[cell]);
        marks[cell] = feature(...colour[cell]);
        // The darker quarter of a cell: a thin dark line survives in it.
        solid.sort((a, b) => a - b);
        shadow[cell] = solid.length
            ? solid[Math.floor(solid.length * 0.25)]
            : marks[cell];
    }

    const background = cleanOutline(
        meta.hasAlpha
            ? coverage.map((value) => value < 0.7)
            : findPlainBackground((i) => colour[i], count),
    );

    const near = blurSubject(mean, background, 1);
    const wide = blurSubject(marks, background, 3);
    const light = blurSubject(mean, background, 9);
    const tone = near.map((value, i) => {
        const base = (value + mean[i]) / 2 - (light[i] - 128) * 0.25;
        // An edge cell is a mix of subject and nothing, not a feature.
        if (meta.hasAlpha && coverage[i] < 0.98) {
            return base;
        }
        const difference = (marks[i] + shadow[i]) / 2 - wide[i];
        const detail =
            Math.sign(difference) * Math.max(0, Math.abs(difference) - 5);
        return base + detail * (detail < 0 ? 1.4 : 1.2);
    });

    const sorted = tone.filter((_, i) => !background[i]).sort((a, b) => a - b);
    const low = sorted[Math.floor(sorted.length * 0.03)] ?? 0;
    const high = sorted[Math.floor(sorted.length * 0.97)] ?? 255;

    const levels = tone.map((value, i) => {
        if (background[i]) {
            return -1;
        }
        // Mostly linear, partly by rank, so a dark photo still uses every shade.
        const linear = Math.min(
            1,
            Math.max(0, (value - low) / Math.max(1, high - low)),
        );
        const rank = lowerBound(sorted, value) / sorted.length;
        const level = Math.floor((linear * 0.65 + rank * 0.35) * SHADES);
        return Math.min(SHADES - 1, level);
    });
    // A cell on the outline, or one the photo only partly covers (a soft
    // cut-out edge, a fade at the bottom), is a mix of subject and nothing.
    const soft = levels.map(
        (level, i) =>
            level >= 0 &&
            ((meta.hasAlpha && coverage[i] < 0.98) ||
                // The picture's own border cuts through the subject too.
                photoNeighbours(i).length < 4 ||
                photoNeighbours(i).some((j) => background[j])),
    );
    return trimOutline(
        calmShades(settleEdges(dropSpecks(levels), soft)),
        background,
    );
}

const middleOf = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

// A single cell that no neighbour comes within a shade of is noise, not a
// feature: an eye or a mouth is always more than one cell.
function dropSpecks(levels) {
    return levels.map((level, i) => {
        if (level < 0) {
            return level;
        }
        const around = photoNeighbours(i, true)
            .map((j) => levels[j])
            .filter((other) => other >= 0);
        const alone = around.every((other) => Math.abs(other - level) >= 2);
        return around.length >= 5 && alone ? middleOf(around) : level;
    });
}

// Last, a cell on the outline that still stands out from the subject around
// it (at most one neighbour shares its shade) takes the middle shade.
function trimOutline(levels, background) {
    return levels.map((level, i) => {
        const beside = photoNeighbours(i);
        if (level < 0 || (beside.length === 4 && !beside.some((j) => background[j]))) {
            return level;
        }
        const around = photoNeighbours(i, true)
            .map((j) => levels[j])
            .filter((other) => other >= 0);
        const same = around.filter((other) => other === level).length;
        return around.length >= 3 && same <= 1 ? middleOf(around) : level;
    });
}

// Soft cells take the shade of the solid subject beside them, working
// outwards, so the outline carries the shape and not its own stray shades.
function settleEdges(levels, soft) {
    const cells = [...levels];
    let open = soft.map(Boolean);
    for (let pass = 0; pass < 6 && open.some(Boolean); pass++) {
        const next = [...open];
        cells.forEach((level, i) => {
            if (!open[i]) {
                return;
            }
            const solid = photoNeighbours(i, true)
                .filter((j) => cells[j] >= 0 && !open[j])
                .map((j) => cells[j]);
            if (solid.length) {
                cells[i] = middleOf(solid);
                next[i] = false;
            }
        });
        open = next;
    }
    return cells;
}

const brightness = (r, g, b) => 0.6 * r + 0.35 * g + 0.05 * b;
const feature = (r, g, b) => 0.1 * r + 0.8 * g + 0.1 * b;

function photoNeighbours(i, diagonal = false) {
    const x = i % PHOTO_GRID;
    const y = Math.floor(i / PHOTO_GRID);
    const found = [];
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const inside =
                x + dx >= 0 &&
                y + dy >= 0 &&
                x + dx < PHOTO_GRID &&
                y + dy < PHOTO_GRID;
            if ((dx || dy) && inside && (diagonal || !dx || !dy)) {
                found.push((y + dy) * PHOTO_GRID + x + dx);
            }
        }
    }
    return found;
}

// Removes cells that hang on by one side, fills notches and holes, and keeps
// only the largest connected shape.
function cleanOutline(background) {
    let cells = background;
    for (let pass = 0; pass < 3; pass++) {
        cells = cells.map((isBackground, i) => {
            const around = photoNeighbours(i);
            const subject = around.filter((j) => !cells[j]).length;
            if (isBackground) {
                return !(around.length === 4 && subject >= 3);
            }
            return subject <= 1;
        });
    }

    const shape = new Array(cells.length).fill(-1);
    const sizes = [];
    cells.forEach((isBackground, start) => {
        if (isBackground || shape[start] >= 0) {
            return;
        }
        const id = sizes.length;
        const queue = [start];
        shape[start] = id;
        sizes.push(0);
        while (queue.length) {
            const i = queue.pop();
            sizes[id]++;
            for (const j of photoNeighbours(i)) {
                if (!cells[j] && shape[j] < 0) {
                    shape[j] = id;
                    queue.push(j);
                }
            }
        }
    });
    const largest = sizes.indexOf(Math.max(...sizes));
    return cells.map((isBackground, i) => isBackground || shape[i] !== largest);
}

// A Gaussian blur over the subject's cells only, so the background does not
// bleed into the outline.
function blurSubject(values, background, radius) {
    const sigma = radius / 1.5;
    return values.map((value, i) => {
        const x = i % PHOTO_GRID;
        const y = Math.floor(i / PHOTO_GRID);
        let sum = 0;
        let total = 0;
        for (let dy = -radius; dy <= radius; dy++) {
            for (let dx = -radius; dx <= radius; dx++) {
                const column = x + dx;
                const row = y + dy;
                if (
                    column < 0 ||
                    row < 0 ||
                    column >= PHOTO_GRID ||
                    row >= PHOTO_GRID ||
                    background[row * PHOTO_GRID + column]
                ) {
                    continue;
                }
                const weight = Math.exp(
                    -(dx * dx + dy * dy) / (2 * sigma * sigma),
                );
                sum += values[row * PHOTO_GRID + column] * weight;
                total += weight;
            }
        }
        return total ? sum / total : value;
    });
}

// A cell one shade away from the middle of its neighbours, with at most three
// of them on its side, takes their shade. Features differ by two or more and
// stay.
function calmShades(levels) {
    let cells = levels;
    for (let pass = 0; pass < 3; pass++) {
        cells = cells.map((level, i) => {
            if (level < 0) {
                return level;
            }
            const around = photoNeighbours(i, true)
                .map((j) => cells[j])
                .filter((other) => other >= 0)
                .sort((a, b) => a - b);
            if (around.length < 5) {
                return level;
            }
            const middle = around[around.length >> 1];
            const same = around.filter((other) => other === level).length;
            return Math.abs(middle - level) === 1 && same <= 3 ? middle : level;
        });
    }
    return cells;
}

function lowerBound(sorted, value) {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (sorted[middle] < value) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

// A photo without transparency: everything connected to the border that is
// close to the corner colour counts as the plain background.
function findPlainBackground(pixel, count) {
    const corners = [
        0,
        PHOTO_GRID - 1,
        count - PHOTO_GRID,
        count - 1,
    ].map(pixel);
    const average = [0, 1, 2].map(
        (channel) => corners.reduce((sum, c) => sum + c[channel], 0) / 4,
    );
    const isPlain = (i) =>
        Math.hypot(...pixel(i).map((value, c) => value - average[c])) < 42;
    const background = new Array(count).fill(false);
    const queue = [];

    for (let i = 0; i < PHOTO_GRID; i++) {
        queue.push(
            i,
            count - PHOTO_GRID + i,
            i * PHOTO_GRID,
            i * PHOTO_GRID + PHOTO_GRID - 1,
        );
    }
    while (queue.length) {
        const i = queue.pop();
        if (background[i] || !isPlain(i)) {
            continue;
        }
        background[i] = true;
        const x = i % PHOTO_GRID;
        if (x > 0) queue.push(i - 1);
        if (x < PHOTO_GRID - 1) queue.push(i + 1);
        if (i >= PHOTO_GRID) queue.push(i - PHOTO_GRID);
        if (i < count - PHOTO_GRID) queue.push(i + PHOTO_GRID);
    }
    return background;
}

/* --------------------------------------------------------------------- data */

async function loadData(username) {
    try {
        const data = JSON.parse(
            await readFile(path.join(ROOT, 'data/github.json'), 'utf8'),
        );
        return { ...data, sample: false };
    } catch {
        return buildSampleData(username);
    }
}

// Stand-in numbers for a first render without a token. Every card that shows
// them carries a "Sample data" label.
function buildSampleData(username) {
    const random = seededRandom(username + ':sample');
    const today = new Date();
    const end = Date.UTC(
        today.getUTCFullYear(),
        today.getUTCMonth(),
        today.getUTCDate(),
    );
    const start = end - (52 * 7 + new Date(end).getUTCDay()) * 86400000;
    const weeks = [];
    let total = 0;
    let mood = 0.7;

    for (let time = start; time <= end; time += 86400000) {
        const date = new Date(time);
        if (date.getUTCDay() === 0) {
            weeks.push([]);
            mood = 0.45 + random() * 0.5;
        }
        const active = random() < mood * (date.getUTCDay() % 6 ? 1 : 0.6);
        const count = active ? 1 + Math.floor(random() ** 2 * 14) : 0;
        total += count;
        weeks.at(-1).push({
            date: date.toISOString().slice(0, 10),
            count,
            level: count === 0 ? 0 : Math.min(4, 1 + Math.floor(count / 4)),
        });
    }

    return {
        sample: true,
        user: { login: username, followers: 128 },
        stats: {
            commits: 1284,
            pullRequests: 96,
            issues: 41,
            stars: 57,
            repositories: 23,
        },
        languages: [
            { name: 'PHP', size: 46 },
            { name: 'Vue', size: 22 },
            { name: 'JavaScript', size: 14 },
            { name: 'Blade', size: 9 },
            { name: 'SCSS', size: 6 },
            { name: 'Shell', size: 3 },
        ],
        calendar: { total, weeks },
    };
}

function calcStreaks(weeks) {
    const days = weeks.flat();
    let longest = { length: 0, days: [] };
    let run = [];

    for (const day of days) {
        run = day.count > 0 ? [...run, day] : [];
        if (run.length && run.length >= longest.length) {
            longest = { length: run.length, days: run };
        }
    }

    // Today does not break a streak until it is over.
    const upTo = days.at(-1)?.count === 0 ? days.slice(0, -1) : days;
    const current = [];
    for (let i = upTo.length - 1; i >= 0 && upTo[i].count > 0; i--) {
        current.unshift(upTo[i]);
    }

    return { longest, current: { length: current.length, days: current } };
}

// Whole percentages that add up to 100 (largest remainder), top five plus "Other".
function calcLanguageShares(languages) {
    const total = languages.reduce((sum, language) => sum + language.size, 0);
    if (!total) {
        return [];
    }
    const top = languages.slice(0, 5);
    const rest = languages.slice(5).reduce((sum, l) => sum + l.size, 0);
    const entries = [
        ...top,
        ...(rest ? [{ name: 'Other', size: rest, other: true }] : []),
    ].map((language) => {
        const exact = (language.size / total) * 100;
        return { ...language, exact, percent: Math.floor(exact) };
    });
    let missing = 100 - entries.reduce((sum, entry) => sum + entry.percent, 0);
    [...entries]
        .sort((a, b) => (b.exact % 1) - (a.exact % 1))
        .forEach((entry) => {
            if (missing > 0) {
                entry.percent++;
                missing--;
            }
        });
    return entries.filter((entry) => entry.percent > 0);
}

/* --------------------------------------------------------------------- card */

const ANIMATIONS = {
    // pop: a square appearing
    p: {
        hidden: 'opacity:0;transform:scale(.3)',
        over: 'opacity:1;transform:scale(1.18)',
        duration: 0.35,
    },
    // rise: a line of text
    r: { hidden: 'opacity:0;transform:translateY(8px)', duration: 0.45 },
    // fade: a single typed character
    f: { hidden: 'opacity:0', duration: 0.1 },
    // drop: a block falling onto a tower
    d: {
        hidden: 'opacity:0;transform:translateY(-70px)',
        over: 'opacity:1;transform:translateY(4px)',
        duration: 0.45,
    },
    // flip: a tile turning face up
    x: {
        hidden: 'opacity:0;transform:scaleX(0)',
        over: 'opacity:1;transform:scaleX(1.06)',
        duration: 0.45,
    },
};
const SHOWN = 'opacity:1;transform:none';

class Card {
    constructor(width, height, theme, { period = 12, sample = false, slot } = {}) {
        // `slot` is [index, count] for a card that shares its row: the image
        // is a full share of the row and the card sits `offset` into it.
        this.outer = slot ? FULL / slot[1] : width;
        this.offset = slot ? (slot[0] * GAP) / slot[1] : 0;
        this.width = width;
        this.height = height;
        this.theme = theme;
        this.period = period;
        this.sample = sample;
        this.parts = [];
        // Motion that runs on its own clock and not on the card's loop.
        this.css = new Set();
        this.keyframes = new Map();
        this.characters = Object.fromEntries(
            Object.keys(FACES).map((face) => [face, new Set()]),
        );
    }

    percent(seconds) {
        return num(
            (Math.min(seconds, this.period * 0.88) / this.period) * 100,
        );
    }

    // Returns the classes that build an element `delay` seconds into the loop.
    // Every element shares the loop length and the clear time, so the card
    // builds as a ripple, holds, and clears as one.
    anim(kind, delay) {
        const step = Math.round(delay / STEP);
        const name = kind + step;
        if (!this.keyframes.has(name)) {
            const { hidden, over, duration } = ANIMATIONS[kind];
            const start = step * STEP;
            this.keyframes.set(
                name,
                `0%,${this.percent(start)}%{${hidden}}` +
                    (over
                        ? `${this.percent(start + duration * 0.6)}%{${over}}`
                        : '') +
                    `${this.percent(start + duration)}%,${CLEAR_START}%{${SHOWN}}` +
                    `${CLEAR_END}%,100%{${hidden}}`,
            );
        }
        return `k ${name}`;
    }

    // A bar that draws downwards from `delay` over `duration` seconds.
    animGrow(delay, duration) {
        const name = `g${Math.round(delay / STEP)}_${Math.round(duration / STEP)}`;
        this.keyframes.set(
            name,
            `0%,${this.percent(delay)}%{transform:scaleY(0);animation-timing-function:linear}` +
                `${this.percent(delay + duration)}%,${CLEAR_START}%{transform:none;opacity:1}` +
                `${CLEAR_END}%,100%{transform:none;opacity:0}`,
        );
        return `k top ${name}`;
    }

    // A square that is only there early in the loop (the random graph the
    // header name grows out of). Its resting state is hidden.
    animNoise(from, until) {
        const name = `n${Math.round(from / STEP)}_${Math.round(until / STEP)}`;
        const hidden = 'opacity:0;transform:scale(.3)';
        this.keyframes.set(
            name,
            `0%,${this.percent(from)}%{${hidden}}` +
                `${this.percent(from + 0.3)}%,${this.percent(until)}%{${SHOWN}}` +
                `${this.percent(until + 0.35)}%,100%{${hidden}}`,
        );
        return `k ${name}`;
    }

    // Two passes of red over an already built square of ink.
    animSweep(delay, gap) {
        const name = `s${Math.round(delay / STEP)}`;
        const { text: accent, accent: glow } = this.theme;
        const pass = (start) =>
            `${this.percent(start)}%{fill:${accent}}` +
            `${this.percent(start + 0.28)}%{fill:${glow}}` +
            `${this.percent(start + 0.9)}%{fill:${accent}}`;
        this.keyframes.set(
            name,
            `0%{fill:${accent}}${pass(delay)}${pass(delay + gap)}100%{fill:${accent}}`,
        );
        return `k ${name}`;
    }

    add(markup) {
        this.parts.push(markup);
    }

    text(x, y, value, options = {}) {
        const {
            size = 20,
            weight = 400,
            font = 'mono',
            spacing = 0,
            fill = this.theme.text,
            anchor,
            cls,
        } = options;
        const face = FACES[font + weight];
        for (const character of String(value)) {
            this.characters[font + weight].add(character);
        }
        const classes = [face.cls, cls].filter(Boolean).join(' ');
        this.add(
            `<text x="${num(x)}" y="${num(y)}" font-size="${size}" fill="${fill}"` +
                (weight === 700 ? ' font-weight="700"' : '') +
                (spacing ? ` letter-spacing="${spacing}em"` : '') +
                (anchor ? ` text-anchor="${anchor}"` : '') +
                (classes ? ` class="${classes}"` : '') +
                `>${esc(value)}</text>`,
        );
    }

    // A name for something, the way the portfolio sets its navigation: the
    // label face in tracked capitals.
    label(x, y, value, options = {}) {
        this.text(x, y, String(value).toUpperCase(), {
            font: 'label',
            size: 17,
            spacing: 0.14,
            fill: this.theme.muted,
            ...options,
        });
    }

    // Text that appears one character at a time, as if typed.
    typed(x, y, value, start, step, options = {}) {
        const size = options.size ?? 20;
        [...value].forEach((character, i) => {
            if (character !== ' ') {
                this.text(x + i * size * CHAR, y, character, {
                    ...options,
                    cls: this.anim('f', start + i * step),
                });
            }
        });
    }

    // Corners are square throughout, as on the portfolio.
    square(x, y, size, fill, { cls, extra = '' } = {}) {
        this.add(
            `<rect${cls ? ` class="${cls}"` : ''} x="${num(x)}" y="${num(y)}" width="${num(size)}" height="${num(size)}" fill="${fill}"${extra}/>`,
        );
    }

    // The portfolio's four-pointed mark, the one place the red belongs.
    star(cx, cy, radius, { cls, fill = this.theme.accent } = {}) {
        const r = radius;
        const c = num(r * 0.16);
        this.add(
            // The group carries the position: an animated element's own
            // transform attribute would be replaced by the animation's.
            `<g transform="translate(${num(cx)} ${num(cy)})"><path${cls ? ` class="${cls}"` : ''} fill="${fill}" d="M0-${r}Q${c}-${c} ${r} 0Q${c} ${c} 0 ${r}Q-${c} ${c}-${r} 0Q-${c}-${c} 0-${r}z"/></g>`,
        );
    }

    title(label, { code = false } = {}) {
        const { muted, border } = this.theme;
        this.star(PAD + 7, 40, 8);
        if (code) {
            this.text(PAD + 26, 46, label, { size: 18, fill: muted });
        } else {
            this.label(PAD + 26, 46, label, { size: 18, spacing: 0.16 });
        }
        if (this.sample) {
            const text = 'Sample data';
            const width = text.length * 15 * CHAR + 20;
            const x = this.width - PAD - width;
            this.add(
                `<rect x="${num(x)}" y="27" width="${num(width)}" height="26" fill="none" stroke="${border}" stroke-width="1.5"/>`,
            );
            this.text(x + 10, 45, text, { size: 15, fill: muted });
        }
    }

    async render(label) {
        const { card, border } = this.theme;
        const faces = [];
        const families = new Set();
        for (const [key, face] of Object.entries(FACES)) {
            if (this.characters[key].size) {
                const font = await subsetFace(key, this.characters[key]);
                faces.push(
                    `@font-face{font-family:${face.family};font-weight:${face.weight};src:url(data:font/woff2;base64,${font}) format('woff2')}`,
                );
                if (face.cls) {
                    families.add(`.${face.cls}{font-family:${FALLBACKS[face.cls]}}`);
                }
            }
        }
        const w = this.width;
        const h = this.height;
        const x = num(this.offset);
        // The portfolio's dot field: a grid of small dots that thins out
        // across the card. It lies under everything, and stays put.
        const field =
            `<defs><pattern id="d" width="14" height="14" patternUnits="userSpaceOnUse"><rect x="6" y="6" width="2" height="2" fill="${this.theme.field}"/></pattern>` +
            `<linearGradient id="g" x1="1" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset=".75" stop-color="#fff" stop-opacity="0"/></linearGradient>` +
            `<mask id="m"><rect x="${x}" width="${w}" height="${h}" fill="url(#g)"/></mask></defs>` +
            `<rect x="${x + 1.5}" y="1.5" width="${w - 3}" height="${h - 3}" fill="url(#d)" mask="url(#m)"/>`;
        const names = [...this.keyframes.keys()];
        const motion = names.length
            ? '@media (prefers-reduced-motion:no-preference){' +
              `.k{animation-duration:${this.period}s;animation-iteration-count:infinite;animation-timing-function:ease-out;transform-box:fill-box;transform-origin:50% 50%}` +
              '.top{transform-origin:50% 0}' +
              names.map((name) => `.${name}{animation-name:${name}}`).join('') +
              names
                  .map(
                      (name) => `@keyframes ${name}{${this.keyframes.get(name)}}`,
                  )
                  .join('') +
              [...this.css].join('') +
              '}'
            : '';

        return (
            `<svg xmlns="http://www.w3.org/2000/svg" width="${this.outer}" height="${h}" viewBox="0 0 ${this.outer} ${h}" role="img" aria-label="${esc(label)}">` +
            `<title>${esc(label)}</title>` +
            `<style>${faces.join('')}text{font-family:JBM,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-ligatures:none;white-space:pre}${[...families].join('')}${motion}</style>` +
            `<rect x="${x + 0.75}" y=".75" width="${w - 1.5}" height="${h - 1.5}" fill="${card}" stroke="${border}" stroke-width="1.5"/>` +
            field +
            (x ? `<g transform="translate(${x} 0)">${this.parts.join('')}</g>` : this.parts.join('')) +
            '</svg>\n'
        );
    }
}

/* -------------------------------------------------------------------- cards */

function drawHeader({ theme, mode, config, photo, logo }) {
    const card = new Card(FULL, 420, theme, { period: 13 });
    const { sq, portrait, text, muted } = theme;

    // Left: the portrait, one small square per sampled pixel.
    const cell = 9;
    const size = 7.4;
    const left = 30;
    const top = 30;
    let empty = '';
    photo.forEach((level, i) => {
        const x = left + (i % PHOTO_GRID) * cell;
        const y = top + Math.floor(i / PHOTO_GRID) * cell;
        // The empty grid lies under every cell, so the portrait builds on a
        // whole grid and not on a hole in the shape of the head.
        empty += `M${num(x)} ${num(y)}h${size}v${size}h-${size}z`;
        if (level < 0) {
            return;
        }
        // Light mode paints shadows dark, dark mode paints highlights bright.
        // The faintest shade is too close to an empty cell to hold the outline
        // of a lit cheek, so light mode starts one shade up.
        const shade = mode === 'light' ? Math.max(1, SHADES - 1 - level) : level;
        const diagonal = (i % PHOTO_GRID) + Math.floor(i / PHOTO_GRID);
        card.square(x, y, size, portrait[shade], {
            cls: card.anim('p', diagonal * 0.022),
        });
    });
    card.parts.unshift(`<path fill="${sq[0]}" d="${empty}"/>`);

    // Right: the name on a grid that starts out as a random contribution graph.
    const name = layoutName(config.name);
    const gridLeft = 436;
    const available = FULL - PAD + 2 - gridLeft;
    const nameCell = Math.max(
        8,
        Math.min(18, Math.floor(available / (name.columns + 2))),
    );
    const columns = Math.floor(available / nameCell);
    const rows = 9;
    const gridTop = 92;
    const offset = Math.floor((columns - name.columns) / 2);
    const dot = nameCell - 3;
    const random = seededRandom(config.username + ':header');
    const nameStart = 1;
    const columnStep = 1.5 / columns;
    let base = '';

    // The brand line: the mark and the wordmark as they stand in the
    // portfolio's navigation, the GitHub handle at the far end.
    let handleX = gridLeft;
    if (logo) {
        const mark = 36;
        card.add(
            `<g class="${card.anim('p', 0.1)}"><g transform="translate(${gridLeft} 32) scale(${num(mark / logo.size)})">${logo.markup}</g></g>`,
        );
        handleX += mark + 12;
    }
    if (config.brand?.wordmark) {
        card.text(handleX, 58, config.brand.wordmark, {
            font: 'label',
            size: 24,
            spacing: 0.06,
            fill: text,
            cls: card.anim('r', 0.2),
        });
        card.text(FULL - PAD, 57, '@' + config.username, {
            size: 18,
            fill: muted,
            anchor: 'end',
            cls: card.anim('r', 0.3),
        });
    } else {
        card.text(handleX, 58, '@' + config.username, { size: 20, fill: muted });
    }

    for (let column = 0; column < columns; column++) {
        for (let row = 0; row < rows; row++) {
            const x = gridLeft + column * nameCell;
            const y = gridTop + row * nameCell;
            const lit = name.cells.has(`${column - offset},${row - 1}`);
            const level = Math.floor(random() ** 1.6 * 5);
            const turn = nameStart + column * columnStep;
            base += `M${x} ${y}h${dot}v${dot}h-${dot}z`;

            if (level > 0) {
                card.square(x, y, dot, sq[level], {
                    cls: card.animNoise(column * 0.012, turn),
                    extra: ' opacity="0"',
                });
            }
            if (lit) {
                card.add(`<g class="${card.anim('p', turn)}">`);
                card.square(x, y, dot, text, {
                    cls: card.animSweep(turn + 2.2, 4.6),
                });
                card.add('</g>');
            }
        }
    }
    card.parts.unshift(`<path fill="${sq[0]}" d="${base}"/>`);

    const below = gridTop + rows * nameCell;
    card.text(gridLeft, below + 56, config.role, {
        font: 'body',
        size: 30,
        weight: 700,
        fill: text,
        cls: card.anim('r', 2.2),
    });
    const place = [config.location, config.website].filter(Boolean).join('  ·  ');
    card.text(gridLeft, below + 94, place, {
        font: 'body',
        size: 21,
        fill: muted,
        cls: card.anim('r', 2.4),
    });
    if (config.status) {
        // The portfolio's availability badge: a green dot whose echo spreads
        // and fades every 2.4 seconds for as long as the card stands. The
        // echo rests invisible, so reduced motion shows the dot alone.
        const live = theme.status ?? theme.accent;
        const dot = `cx="${gridLeft + 7}" cy="${below + 124}" r="6" fill="${live}"`;
        card.css.add(
            '.pu{animation:pu 2.4s ease-out infinite;transform-box:fill-box;transform-origin:50% 50%}' +
                '@keyframes pu{from{transform:scale(1);opacity:.6}to{transform:scale(2.75);opacity:0}}',
        );
        card.add(
            `<g class="${card.anim('f', 3.05)}"><circle class="pu" ${dot} opacity="0"/></g>`,
        );
        card.add(`<circle class="${card.anim('p', 2.6)}" ${dot}/>`);
        card.label(gridLeft + 26, below + 130, config.status, {
            size: 17,
            spacing: 0.18,
            cls: card.anim('r', 2.6),
        });
    }

    return card.render(
        `${config.name}: ${config.role}, ${config.location}. Portrait and name drawn from small squares.`,
    );
}

function drawAbout({ theme, config }) {
    const { accent, muted, text, sq } = theme;
    const size = 20;
    const charWidth = size * CHAR;
    const lineHeight = 30;
    const gap = 16;
    const nodeX = PAD + 8;
    const hashX = PAD + 36;
    const messageX = hashX + 8 * charWidth;
    const head = '(HEAD -> main) ';
    const dateWidth =
        Math.max(...config.about.map((entry) => entry.date.length)) * 18 * CHAR;
    const maxChars = Math.floor(
        (FULL - PAD - dateWidth - 28 - messageX) / charWidth,
    );

    const commits = config.about.map((entry, i) => ({
        ...entry,
        hash: createHash('sha1')
            .update(entry.message + entry.date)
            .digest('hex')
            .slice(0, 7),
        lines: clampLines(
            wrap(entry.message, maxChars - (i === 0 ? head.length : 0), maxChars),
            3,
        ),
    }));

    const top = 92;
    let y = top;
    for (const commit of commits) {
        commit.y = y;
        y += commit.lines.length * lineHeight + gap;
    }
    const card = new Card(FULL, y - gap + 22, theme);
    const step = Math.min(0.45, 2.4 / commits.length);
    const start = 0.3;

    card.title('$ git log --graph --oneline', { code: true });
    card.add(
        `<rect class="${card.animGrow(start, step * (commits.length - 1) + 0.2)}" x="${nodeX - 1.5}" y="${commits[0].y - 7}" width="3" height="${commits.at(-1).y - commits[0].y}" fill="${sq[1]}"/>`,
    );

    commits.forEach((commit, i) => {
        const delay = start + i * step;
        const rise = card.anim('r', delay + 0.05);
        card.square(nodeX - 7, commit.y - 14, 14, i === 0 ? accent : sq[2], {
            cls: card.anim('p', delay),
        });
        card.text(hashX, commit.y, commit.hash, { size, fill: muted, cls: rise });
        if (i === 0) {
            card.text(messageX, commit.y, head, {
                size,
                weight: 700,
                fill: theme.accentText,
                cls: rise,
            });
        }
        commit.lines.forEach((line, row) => {
            const indent = i === 0 && row === 0 ? head.length * charWidth : 0;
            card.text(messageX + indent, commit.y + row * lineHeight, line, {
                size,
                fill: text,
                cls: rise,
            });
        });
        card.text(FULL - PAD, commit.y, commit.date, {
            size: 18,
            fill: muted,
            anchor: 'end',
            cls: rise,
        });
    });

    return card.render(
        'About me as a git log: ' +
            commits.map((c) => `${c.message} (${c.date})`).join('; '),
    );
}

function drawStack({ theme, config }) {
    const { surface, border, text } = theme;
    const perRow = 8;
    const gap = 14;
    const tile = 138;
    const left = (FULL - (perRow * tile + (perRow - 1) * gap)) / 2;
    const top = 74;
    const tools = config.stack.slice(0, 16);
    const rows = Math.ceil(tools.length / perRow);
    const card = new Card(FULL, top + rows * tile + (rows - 1) * gap + PAD, theme);
    const step = Math.min(0.11, 1.8 / tools.length);

    card.title('Stack');
    tools.forEach((tool, i) => {
        const x = left + (i % perRow) * (tile + gap);
        const y = top + Math.floor(i / perRow) * (tile + gap);
        card.add(`<g class="${card.anim('x', 0.2 + i * step)}">`);
        card.square(x + 0.75, y + 0.75, tile - 1.5, surface, {
            extra: ` stroke="${border}" stroke-width="1.5"`,
        });
        card.add(drawIcon(tool.icon, x + (tile - 44) / 2, y + 30, 44, text));
        card.text(x + tile / 2, y + 110, tool.name, {
            font: 'label',
            size: 18,
            fill: text,
            anchor: 'middle',
        });
        card.add('</g>');
    });

    return card.render('My stack: ' + tools.map((tool) => tool.name).join(', '));
}

function drawStats({ theme, data }) {
    const { sq, text } = theme;
    const card = new Card(HALF, 380, theme, { sample: data.sample, slot: [0, 2] });
    const stats = [
        ['commits', data.stats.commits],
        ['PRs', data.stats.pullRequests],
        ['issues', data.stats.issues],
        ['stars', data.stats.stars],
        ['repos', data.stats.repositories],
    ];
    const levels = 7;
    const block = 26;
    const pitch = block + 4;
    const base = 322;
    const columnWidth = (HALF - 2 * PAD) / stats.length;
    const max = Math.max(...stats.map(([, value]) => value), 1);

    card.title('Stats');
    stats.forEach(([label, value], column) => {
        const center = PAD + columnWidth * (column + 0.5);
        const left = center - pitch + 2;
        // Log scale, so a 3 next to a 3,000 still stands as a tower.
        const height =
            value > 0
                ? Math.max(
                      1,
                      Math.round((levels * Math.log1p(value)) / Math.log1p(max)),
                  )
                : 0;

        for (let level = 0; level < levels; level++) {
            const y = base - (level + 1) * pitch + 4;
            for (const x of [left, left + pitch]) {
                if (level === 0 && height === 0) {
                    card.square(x, y, block, sq[0]);
                }
                if (level < height) {
                    const shade = 1 + Math.floor((level / levels) * 4);
                    card.square(x, y, block, sq[shade], {
                        cls: card.anim('d', 0.2 + column * 0.14 + level * 0.09),
                    });
                }
            }
        }
        // An empty tower still shows its base, so its number stands on that.
        card.text(center, base - Math.max(1, height) * pitch - 8, formatNumber(value), {
            font: 'label',
            size: 28,
            fill: text,
            anchor: 'middle',
            cls: card.anim('r', 0.5 + column * 0.14 + height * 0.09),
        });
        card.label(center, base + 30, label, {
            size: 17,
            spacing: 0.08,
            anchor: 'middle',
        });
    });

    return card.render(
        'GitHub stats: ' +
            stats.map(([label, value]) => `${value} ${label}`).join(', ') +
            (data.sample ? ' (sample data)' : ''),
    );
}

function drawLanguages({ theme, data }) {
    const { sq, ramp, text, muted, card: cardColor } = theme;
    const card = new Card(HALF, 380, theme, { sample: data.sample, slot: [1, 2] });
    const shares = calcLanguageShares(data.languages);
    const named = shares.filter((share) => !share.other);
    const colorOf = (share) =>
        share.other
            ? mix(muted, cardColor, 0.45)
            : ramp[
                  Math.round(
                      SHADES -
                          1 -
                          named.indexOf(share) *
                              ((SHADES - 2) / Math.max(1, named.length - 1)),
                  )
              ];
    const cell = 26;
    const dot = 22;
    const left = PAD;
    const top = 84;
    const squares = shares.flatMap((share) =>
        new Array(share.percent).fill(colorOf(share)),
    );

    card.title('Languages');
    for (let i = 0; i < 100; i++) {
        const x = left + (i % 10) * cell;
        const y = top + Math.floor(i / 10) * cell;
        card.square(x, y, dot, sq[0]);
        if (squares[i]) {
            card.square(x, y, dot, squares[i], {
                cls: card.anim('p', 0.2 + i * 0.02),
            });
        }
    }

    const legendX = left + 10 * cell + 34;
    shares.forEach((share, i) => {
        const y = top + 22 + i * 40;
        const rise = card.anim('r', 0.4 + i * 0.16);
        card.square(legendX, y - 14, 14, colorOf(share), {
            cls: card.anim('p', 0.4 + i * 0.16),
        });
        card.text(legendX + 26, y, share.name, {
            font: 'body',
            size: 19,
            fill: text,
            cls: rise,
        });
        card.text(HALF - PAD, y, share.percent + '%', {
            font: 'body',
            size: 19,
            weight: 700,
            fill: muted,
            anchor: 'end',
            cls: rise,
        });
    });
    if (!shares.length) {
        card.text(legendX, top + 22, 'No public code yet', {
            font: 'body',
            size: 19,
            fill: muted,
        });
    }

    return card.render(
        'Languages by code size: ' +
            shares.map((share) => `${share.name} ${share.percent}%`).join(', ') +
            (data.sample ? ' (sample data)' : ''),
    );
}

function drawStreak({ theme, data }) {
    const { sq, text, muted, accent, border } = theme;
    const card = new Card(FULL, 340, theme, { period: 14, sample: data.sample });
    const weeks = data.calendar.weeks.slice(-53);
    const days = weeks.flat();
    const { longest, current } = calcStreaks(weeks);
    const cell = 16;
    const dot = 13;
    const left = PAD + 54;
    const top = 104;
    const position = new Map();

    card.title('Contributions');

    ['Mon', 'Wed', 'Fri'].forEach((label, i) => {
        card.label(PAD, top + (1 + i * 2) * cell + 12, label, {
            size: 17,
            spacing: 0.04,
        });
    });

    let lastLabel = -4;
    weeks.forEach((week, column) => {
        const first = new Date(week[0].date + 'T00:00:00Z');
        const previous = weeks[column - 1]
            ? new Date(weeks[column - 1][0].date + 'T00:00:00Z').getUTCMonth()
            : -1;
        if (
            first.getUTCMonth() !== previous &&
            column - lastLabel >= 3 &&
            column < weeks.length - 1
        ) {
            lastLabel = column;
            card.label(
                left + column * cell,
                top - 12,
                first.toLocaleDateString('en-US', {
                    month: 'short',
                    timeZone: 'UTC',
                }),
                { size: 17, spacing: 0.04 },
            );
        }
        for (const day of week) {
            const row = new Date(day.date + 'T00:00:00Z').getUTCDay();
            const x = left + column * cell;
            const y = top + row * cell;
            position.set(day.date, [x, y]);
            card.square(x, y, dot, sq[day.level], {
                cls: card.anim('p', 0.1 + column * 0.026 + row * 0.012),
            });
        }
    });

    // The longest streak lights up one day at a time once the year stands.
    const streakStep = Math.min(0.08, 1.8 / Math.max(1, longest.length));
    longest.days.forEach((day, i) => {
        const [x, y] = position.get(day.date);
        card.square(x, y, dot, accent, {
            cls: card.anim('p', 2 + i * streakStep),
        });
    });

    const legendY = top + 7 * cell + 26;
    card.square(left, legendY - 12, dot, accent);
    card.label(left + 24, legendY, 'longest streak', { spacing: 0.08 });
    const graphRight = left + weeks.length * cell - 3;
    card.label(graphRight, legendY, 'More', { spacing: 0.08, anchor: 'end' });
    sq.forEach((color, i) => {
        card.square(graphRight - 66 - (5 - i) * cell, legendY - 12, dot, color);
    });
    card.label(graphRight - 66 - 5 * cell - 8, legendY, 'Less', {
        spacing: 0.08,
        anchor: 'end',
    });

    const panel = 986;
    card.add(
        `<rect x="${panel - 30}" y="76" width="1.5" height="232" fill="${border}"/>`,
    );
    const range = (list) =>
        list.length
            ? `${formatDate(list[0].date)} – ${formatDate(list.at(-1).date)}`
            : 'no active days yet';
    const facts = [
        [formatNumber(data.calendar.total), 'contributions', range(days)],
        [plural(current.length, 'day'), 'current streak', range(current.days)],
        [plural(longest.length, 'day'), 'longest streak', range(longest.days)],
    ];
    facts.forEach(([value, label, dates], i) => {
        const y = 94 + i * 82;
        const rise = card.anim('r', 0.5 + i * 0.3);
        card.label(panel, y, label, { spacing: 0.1, cls: rise });
        card.text(panel, y + 33, value, {
            font: 'label',
            size: 30,
            fill: text,
            cls: rise,
        });
        card.text(panel, y + 56, dates, { font: 'body', size: 17, fill: muted, cls: rise });
    });

    return card.render(
        `Contribution graph of the last year: ${data.calendar.total} contributions, current streak ${plural(current.length, 'day')}, longest streak ${plural(longest.length, 'day')}` +
            (data.sample ? ' (sample data)' : ''),
    );
}

function drawProjectsHeading({ theme, config }) {
    const { sq, text } = theme;
    const card = new Card(FULL, 96, theme);
    const random = seededRandom(config.username + ':projects');
    const cell = 16;
    const columns = 30;

    card.star(PAD + 9, 48, 10, { cls: card.anim('p', 0.05) });
    card.text(PAD + 32, 59, 'Projects', {
        font: 'label',
        size: 32,
        fill: text,
        cls: card.anim('r', 0.1),
    });
    card.label(
        PAD + 32 + measure('label400', 'Projects', 32) + 20,
        58,
        plural(config.projects.length, 'repo'),
        { cls: card.anim('r', 0.3) },
    );
    for (let column = 0; column < columns; column++) {
        for (let row = 0; row < 3; row++) {
            const level = Math.floor(random() ** 1.4 * 5);
            card.square(
                FULL - PAD - (columns - column) * cell + 3,
                24 + row * cell,
                13,
                sq[level],
                { cls: card.anim('p', 0.2 + column * 0.04 + row * 0.03) },
            );
        }
    }

    return card.render('Projects');
}

const wrapDescription = (project, width) =>
    clampLines(wrapWidth(project.description, 'body400', 19, width - 2 * PAD), 3);

function drawProject({ theme, project, logo, width, rowLines, slot }) {
    const { sq, text, muted, surface, border } = theme;
    const baseline = 118 + rowLines * 28;
    const card = new Card(width, baseline + 36, theme, { slot });
    const random = seededRandom(project.name);
    const lines = wrapDescription(project, width);

    // The project's own logo where it has one, the GitHub mark otherwise.
    const mark = logo ? 32 : 28;
    card.add(
        `<g class="${card.anim('p', 0.15)}">${
            logo
                ? `<g transform="translate(${PAD} 34) scale(${num(mark / logo.size)})">${logo.markup}</g>`
                : drawIcon('github', PAD, 36, mark, text)
        }</g>`,
    );
    card.text(PAD + mark + 14, 60, project.name, {
        font: 'label',
        size: 28,
        fill: text,
        cls: card.anim('r', 0.2),
    });
    for (let column = 0; column < 5; column++) {
        for (let row = 0; row < 2; row++) {
            card.square(
                width - PAD - (5 - column) * 16 + 3,
                34 + row * 16,
                13,
                sq[Math.floor(random() * 5)],
                { cls: card.anim('p', 0.3 + column * 0.06 + row * 0.04) },
            );
        }
    }
    lines.forEach((line, i) => {
        card.text(PAD, 104 + i * 28, line, {
            font: 'body',
            size: 19,
            fill: text,
            cls: card.anim('r', 0.45 + i * 0.12),
        });
    });

    // A divider, not a pointer: this mark is grey.
    card.star(PAD + 7, baseline - 6, 8, { cls: card.anim('p', 0.9), fill: muted });
    card.label(PAD + 24, baseline, project.language, {
        spacing: 0.12,
        cls: card.anim('r', 0.9),
    });

    let right = width - PAD;
    [...project.tags].reverse().forEach((tag, i, all) => {
        const tagWidth = measure('label400', tag, 17, 0.02) + 24;
        right -= tagWidth;
        card.add(`<g class="${card.anim('p', 1 + (all.length - 1 - i) * 0.12)}">`);
        card.add(
            `<rect x="${num(right)}" y="${baseline - 21}" width="${num(tagWidth)}" height="30" fill="${surface}" stroke="${border}" stroke-width="1.5"/>`,
        );
        card.text(right + 12, baseline, tag, { font: 'label', size: 17, spacing: 0.02, fill: text });
        card.add('</g>');
        right -= 10;
    });

    return card.render(
        `${project.name}: ${project.description} ${project.language}. ${project.tags.join(', ')}.`,
    );
}

function drawLink({ theme, link, slot }) {
    const { sq, text } = theme;
    const width = slotWidth(slot[1]);
    const card = new Card(width, 96, theme, { slot });

    card.add(
        `<g class="${card.anim('p', 0.2)}">${drawIcon(link.icon, 30, 32, 32, text)}</g>`,
    );
    card.label(80, 54, link.label, {
        size: 18,
        fill: text,
        cls: card.anim('r', 0.35),
    });
    [1, 2, 3].forEach((level, i) => {
        card.square(width - 30 - 13, 24 + i * 17, 13, sq[level + 1], {
            cls: card.anim('p', 0.5 + i * 0.12),
        });
    });

    return card.render(link.label);
}

function drawFooter({ theme, config }) {
    const { sq, text } = theme;
    const card = new Card(FULL, 150, theme, { period: 13 });
    const command = '$ git push origin main';
    const cell = 23;
    const count = Math.floor((FULL - 2 * PAD) / cell);

    card.typed(PAD, 50, command, 0.3, 0.04, { size: 20, fill: text });
    const typedUntil = 0.3 + command.length * 0.04;
    for (let i = 0; i < count; i++) {
        const x = PAD + i * cell + 2;
        card.square(x, 68, 18, sq[0]);
        card.square(x, 68, 18, sq[1 + Math.floor((i / count) * 4)], {
            cls: card.anim('p', typedUntil + 0.15 + i * 0.026),
        });
    }
    const filledAt = typedUntil + 0.15 + count * 0.026;
    card.star(PAD + 8, 117, 9, { cls: card.anim('p', filledAt + 0.15), fill: theme.muted });
    card.text(PAD + 28, 124, 'Everything up-to-date', {
        size: 20,
        weight: 700,
        fill: text,
        cls: card.anim('r', filledAt + 0.2),
    });
    if (config.website) {
        card.label(FULL - PAD, 123, config.website, {
            anchor: 'end',
            cls: card.anim('r', filledAt + 0.4),
        });
    }

    return card.render('git push origin main: Everything up-to-date');
}

/* ------------------------------------------------------------------- readme */

const picture = (file, alt, width) =>
    `<picture><source media="(prefers-color-scheme: dark)" srcset="profile/cards/${file}-dark.svg"><source media="(prefers-color-scheme: light)" srcset="profile/cards/${file}-light.svg"><img src="profile/cards/${file}-light.svg" width="${width}" alt="${esc(alt)}"></picture>`;

const linked = (url, markup) => `<a href="${esc(url)}">${markup}</a>`;

function buildReadme(config, data, projectCards) {
    const row = (...items) => `<p align="center">\n  ${items.join('\n  ')}\n</p>`;
    // Cards that share a row stand shoulder to shoulder: any whitespace between
    // them would be a word space, and the row would no longer fit its width.
    const tight = (...items) => `<p align="center">\n  ${items.join('')}\n</p>`;
    const share = (count) => num(100 / count) + '%';
    const projectRows = [];
    for (let i = 0; i < projectCards.length; i += 2) {
        projectRows.push(
            tight(
                ...projectCards
                    .slice(i, i + 2)
                    .map(({ project, file, width }) =>
                        linked(
                            project.url,
                            picture(
                                file,
                                `${project.name}: ${project.description}`,
                                width === FULL ? '100%' : '50%',
                            ),
                        ),
                    ),
            ),
        );
    }

    return (
        [
            '<!-- Generated by profile/render.mjs. Edit profile/config.json, not this file. -->',
            row(picture('header', `${config.name}, ${config.role}, ${config.location}`, '100%')),
            row(picture('about', 'About me, as a git log', '100%')),
            row(picture('stack', 'My stack: ' + config.stack.map((t) => t.name).join(', '), '100%')),
            tight(
                picture('stats', 'GitHub stats: commits, pull requests, issues, stars and repositories', '50%'),
                picture('languages', 'Languages I use most, by code size', '50%'),
            ),
            row(picture('streak', 'Contribution graph of the last year with total contributions, current and longest streak', '100%')),
            ...(projectCards.length
                ? [row(picture('projects', 'Projects', '100%')), ...projectRows]
                : []),
            tight(
                ...config.links.map((link, i, all) =>
                    linked(
                        link.url,
                        picture('link-' + slug(link.label), link.label, share(all.length)),
                    ),
                ),
            ),
            row(picture('footer', 'git push origin main: Everything up-to-date', '100%')),
            row(
                '<sub>© ' +
                    new Date().getFullYear() +
                    ' Jan-Lukas Müller. All rights reserved, see <a href="LICENSE">LICENSE</a>.</sub>',
            ),
        ].join('\n\n') + '\n'
    );
}

/* --------------------------------------------------------------------- main */

const config = JSON.parse(await readFile(path.join(ROOT, 'config.json'), 'utf8'));
const data = await loadData(config.username);
const photo = await loadPhoto(config.photo);
const logo = await loadLogo(config.brand?.logo);

// An odd project out gets the full width, so a single repo is not left
// sitting in half a row.
const projectCards = config.projects.map((project, i, all) => ({
    project,
    file: 'project-' + slug(project.name),
    width: all.length % 2 === 1 && i === all.length - 1 ? FULL : HALF,
    slot: all.length % 2 === 1 && i === all.length - 1 ? undefined : [i % 2, 2],
}));
for (const entry of projectCards) {
    entry.logo = await loadLogo(entry.project.logo);
}
// Cards that share a README row share a height.
projectCards.forEach((entry, i) => {
    const pair = projectCards.slice(i - (i % 2), i - (i % 2) + 2);
    entry.rowLines = Math.max(
        ...pair.map((other) => wrapDescription(other.project, other.width).length),
    );
});

await mkdir(CARDS, { recursive: true });
for (const file of await readdir(CARDS)) {
    if (file.endsWith('.svg')) {
        await rm(path.join(CARDS, file));
    }
}

let written = 0;
for (const mode of ['light', 'dark']) {
    const context = { theme: buildTheme(config.colors[mode]), mode, config, data, photo, logo };
    const cards = {
        header: drawHeader(context),
        about: drawAbout(context),
        stack: drawStack(context),
        stats: drawStats(context),
        languages: drawLanguages(context),
        streak: drawStreak(context),
        footer: drawFooter(context),
    };
    if (projectCards.length) {
        cards.projects = drawProjectsHeading(context);
    }
    for (const { project, file, width, rowLines, slot, logo } of projectCards) {
        cards[file] = drawProject({ ...context, project, logo, width, rowLines, slot });
    }
    config.links.forEach((link, i, all) => {
        cards['link-' + slug(link.label)] = drawLink({
            ...context,
            link,
            slot: [i, all.length],
        });
    });
    for (const [name, svg] of Object.entries(cards)) {
        await writeFile(path.join(CARDS, `${name}-${mode}.svg`), await svg);
        written++;
    }
}

await writeFile(path.join(REPO, 'README.md'), buildReadme(config, data, projectCards));
console.log(
    `Rendered ${written} cards and README.md` +
        (data.sample
            ? ' with SAMPLE data (no profile/data/github.json; run fetch.mjs with GITHUB_TOKEN).'
            : ` with GitHub data fetched ${data.fetchedAt}.`),
);
