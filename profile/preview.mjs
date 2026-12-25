// Writes profile/preview.html: README.md as GitHub lays it out, once in light
// and once in dark, at the width of a profile README.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const README_WIDTH = 846; // content width of a profile README on github.com

const readme = await readFile(path.join(ROOT, '..', 'README.md'), 'utf8');
const { username } = JSON.parse(
    await readFile(path.join(ROOT, 'config.json'), 'utf8'),
);

// <picture> follows the system theme; the preview pins each column to one.
const pinned = (mode) =>
    readme
        .replace(/<source[^>]*>/g, '')
        .replace(/profile\/cards\/([a-z0-9-]+)-light\.svg/g, `cards/$1-${mode}.svg`);

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Profile README preview</title>
<style>
    body { margin: 0; font: 14px/1.5 -apple-system, "Segoe UI", sans-serif; background: #6e7681; }
    main { display: flex; flex-wrap: wrap; gap: 24px; justify-content: center; padding: 24px; }
    section { box-sizing: content-box; width: ${README_WIDTH}px; padding: 24px; border-radius: 6px; }
    h1 { margin: 0 0 16px; font-size: 12px; font-weight: 400; font-family: ui-monospace, monospace; }
    .light { background: #ffffff; color: #59636e; border: 1px solid #d1d9e0; }
    .dark { background: #0d1117; color: #9198a1; border: 1px solid #3d444d; }
    p { margin: 0 0 16px; }
    img { max-width: 100%; height: auto; vertical-align: middle; }
</style>
</head>
<body>
<main>
<section class="light"><h1>${username} / README.md · light · ${README_WIDTH}px</h1>
${pinned('light')}
</section>
<section class="dark"><h1>${username} / README.md · dark · ${README_WIDTH}px</h1>
${pinned('dark')}
</section>
</main>
</body>
</html>
`;

const file = path.join(ROOT, 'preview.html');
await writeFile(file, html);
console.log(`Preview: ${pathToFileURL(file).href}`);
