import { run, root } from './lib.mjs';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
await run(process.execPath, [
  '--import',
  'tsx',
  '--test',
  ...(await readdir(path.join(root, 'tests')))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => path.join(root, 'tests', f)),
]);
