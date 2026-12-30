#!/usr/bin/env node
// Vendors the canonical map documents from the cng-map-spec repo into
// demo/maps/ (the demo serves them from its own dir): everything in
// samples/ (all-real, link-checked URLs) plus the teaching documents in
// examples/ (deliberate placeholder URLs, shown in their own optgroup).
// Do not edit the copied files by hand — edit them in the spec repo and
// re-run:
//
//   node scripts/sync-examples.mjs            # uses ../cng-map-spec
//   CNG_MAP_SPEC_DIR=/path node scripts/sync-examples.mjs
//
// Documents in LOCAL are this repo's own, written to exercise deck.gl
// behaviours the corpus does not cover; they are kept, never overwritten.

import { readdirSync, copyFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOCAL = new Set(['counties.map.json', 'pois.map.json', 'alternates.map.json']);

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const specDir = process.env.CNG_MAP_SPEC_DIR ?? join(root, '..', 'cng-map-spec');
const dest = join(root, 'demo', 'maps');

mkdirSync(dest, { recursive: true });
for (const f of readdirSync(dest)) {
  if (f.endsWith('.map.json') && !LOCAL.has(f)) unlinkSync(join(dest, f));
}
let n = 0;
for (const dir of ['samples', 'examples']) {
  const srcDir = join(specDir, dir);
  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith('.map.json')) continue;
    if (LOCAL.has(f)) {
      throw new Error(`spec document ${f} collides with a local demo document`);
    }
    copyFileSync(join(srcDir, f), join(dest, f));
    n++;
  }
}
console.log(`copied ${n} map documents from ${specDir} (samples/ + examples/) to demo/maps/`);
