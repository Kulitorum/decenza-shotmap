import * as esbuild from 'esbuild';

// The server that hosts every former Lambda handler, and the one-shot AWS importer.
await esbuild.build({
  entryPoints: { server: './server/main.ts', 'import-aws': './scripts/importAws.ts' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outdir: './dist',
  outExtension: { '.js': '.mjs' },
  sourcemap: true,
  // ws loads these optional native accelerators if present; it works without them.
  external: ['bufferutil', 'utf-8-validate'],
  banner: {
    js: `import { createRequire } from 'module'; const require = createRequire(import.meta.url);`,
  },
});
console.log('Build complete!');
