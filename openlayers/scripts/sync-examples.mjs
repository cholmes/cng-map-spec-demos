#!/usr/bin/env node
// Vendors the canonical example map documents from the cng-map-spec repo
// into demo/examples/ (the demo serves them from its own dir). Do not
// edit the copied files by hand — edit them in the spec repo and re-run:
//
//   node scripts/sync-examples.mjs            # uses ../cng-map-spec
//   CNG_MAP_SPEC_DIR=/path node scripts/sync-examples.mjs

import { readdirSync, copyFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const specExamples = join(
  process.env.CNG_MAP_SPEC_DIR ?? join(root, '..', 'cng-map-spec'),
  'examples'
);
const dest = join(root, 'demo', 'examples');

mkdirSync(dest, { recursive: true });
for (const f of readdirSync(dest)) {
  if (f.endsWith('.map.json')) unlinkSync(join(dest, f));
}
let n = 0;
for (const f of readdirSync(specExamples)) {
  if (!f.endsWith('.map.json')) continue;
  copyFileSync(join(specExamples, f), join(dest, f));
  n++;
}
console.log(`copied ${n} map documents from ${specExamples} to demo/examples/`);
