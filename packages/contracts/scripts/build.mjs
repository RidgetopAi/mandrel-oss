// Builds packages/contracts to dist/esm (ES modules) and dist/cjs (CommonJS), each with a
// package.json "type" marker so node loads the .js files in the right mode.
// Invoked as `npm run build -w @mandrel/contracts` or `npm run build` in this directory.
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tscBin = createRequire(join(root, 'package.json')).resolve('typescript/bin/tsc');

rmSync(join(root, 'dist'), { recursive: true, force: true });
for (const [flavour, type] of [['esm', 'module'], ['cjs', 'commonjs']]) {
  const r = spawnSync(process.execPath, [tscBin, '-p', join(root, `tsconfig.${flavour}.json`)], {
    cwd: root,
    stdio: 'inherit',
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
  mkdirSync(join(root, 'dist', flavour), { recursive: true });
  writeFileSync(join(root, 'dist', flavour, 'package.json'), JSON.stringify({ type }) + '\n');
}
