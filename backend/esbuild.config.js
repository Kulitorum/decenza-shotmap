import * as esbuild from 'esbuild';

// One bundle: the server that hosts every former Lambda handler.
await esbuild.build({
  entryPoints: ['./server/main.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: './dist/server.mjs',
  sourcemap: true,
  // ws loads these optional native accelerators if present; it works without them.
  external: ['bufferutil', 'utf-8-validate'],
  banner: {
    js: `import { createRequire } from 'module'; const require = createRequire(import.meta.url);`,
  },
});
console.log('Build complete!');
