import { defineConfig } from 'vite';

// One ESM graph keeps the kernel registry and class identities shared
// between entry points. UMD still ships as a single standalone file.
export default defineConfig(({ mode }) => {
  const standalone = mode === 'umd';
  return {
    build: {
      lib: standalone ? {
        entry: 'index.ts',
        name: '@tstwo/core',
        fileName: 'index',
        formats: ['umd'],
      } : {
        entry: {
          index: 'index.ts',
          compact: 'src/compact.ts',
          verify: 'src/verify.ts',
          protocol: 'src/protocol.ts',
          'protocol/webgpu': 'src/stark/webgpu.ts',
        },
        formats: ['es'],
        fileName: (_format, entry) => entry + '.js',
      },
      emptyOutDir: !standalone,
      minify: false,
      sourcemap: true,
    },
  };
});
