import { build } from 'esbuild';
import { chmodSync } from 'node:fs';
await build({
  entryPoints: ['src/local/main.ts'],
  outfile: 'dist/local/main.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  banner: { js: '#!/usr/bin/env node' },
  logLevel: 'info',
});
chmodSync('dist/local/main.mjs', 0o755);
