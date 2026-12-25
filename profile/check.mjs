// Checks every rendered card against what GitHub allows in a README image,
// and README.md against the cards. Exits 1 on the first problem list.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CARDS = path.join(ROOT, 'cards');

const FORBIDDEN = [
    [/<script/i, 'contains a script'],
    [/\son[a-z]+\s*=/i, 'contains an event handler'],
    [/<foreignObject/i, 'contains foreignObject'],
    [/<a[\s>]/i, 'contains a link (SVG images are not clickable)'],
    [/:hover/i, 'uses :hover'],
    [/(href|src)\s*=\s*"(?!#)/i, 'references an outside file'],
    // url(#id) points into the same file: the dot field's pattern and mask.
    [/url\((?!data:|#)/i, 'loads an outside resource'],
    [/@import/i, 'uses @import'],
];
const REQUIRED = [
    [/prefers-reduced-motion:no-preference/, 'animates without a reduced-motion guard'],
    [/@font-face\{font-family:J(BM|LL|LB)/, 'has no embedded font'],
    [/@keyframes/, 'has no keyframes'],
    [/<title>[^<]+<\/title>/, 'has no title'],
];

const problems = [];
const files = (await readdir(CARDS)).filter((file) => file.endsWith('.svg')).sort();
let bytes = 0;

for (const file of files) {
    const buffer = await readFile(path.join(CARDS, file));
    const svg = buffer.toString('utf8');
    bytes += buffer.length;

    try {
        // librsvg parses the file strictly: malformed XML fails here.
        const meta = await sharp(buffer).metadata();
        const [, width, height] = svg.match(/viewBox="0 0 (\d+) (\d+)"/) ?? [];
        if (meta.width !== +width || meta.height !== +height) {
            problems.push(`${file}: size ${meta.width}x${meta.height} does not match its viewBox`);
        }
    } catch (error) {
        problems.push(`${file}: not a valid SVG (${error.message})`);
    }

    for (const [pattern, message] of FORBIDDEN) {
        if (pattern.test(svg)) {
            problems.push(`${file}: ${message}`);
        }
    }
    for (const [pattern, message] of REQUIRED) {
        if (!pattern.test(svg)) {
            problems.push(`${file}: ${message}`);
        }
    }

    const twin = file.includes('-light.svg')
        ? file.replace('-light.svg', '-dark.svg')
        : file.replace('-dark.svg', '-light.svg');
    if (!files.includes(twin)) {
        problems.push(`${file}: missing ${twin}`);
    }
}

const readme = await readFile(path.join(ROOT, '..', 'README.md'), 'utf8');
const referenced = new Set(
    [...readme.matchAll(/profile\/cards\/([a-z0-9-]+\.svg)/g)].map((m) => m[1]),
);
for (const file of referenced) {
    if (!files.includes(file)) {
        problems.push(`README.md: ${file} does not exist`);
    }
}
for (const file of files) {
    if (!referenced.has(file)) {
        problems.push(`README.md: ${file} is never used`);
    }
}
for (const [image] of readme.matchAll(/<img[^>]*>/g)) {
    if (!/alt="[^"]+"/.test(image)) {
        problems.push(`README.md: image without alt text: ${image}`);
    }
}

if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
}
console.log(
    `${files.length} cards valid (${Math.round(bytes / 1024)} KB in total), README.md consistent.`,
);
