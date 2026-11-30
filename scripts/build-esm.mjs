import { copyFileSync, mkdirSync } from 'fs';

const output = new URL('../dist/', import.meta.url);
mkdirSync(output, { recursive: true });

for (const file of ['index.mjs', 'index.d.mts']) {
  copyFileSync(new URL(`./esm/${file}`, import.meta.url), new URL(file, output));
}
