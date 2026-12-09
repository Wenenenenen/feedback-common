import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    modulePreload: {
      polyfill: true,
      resolveDependencies: (_filename, deps) => deps,
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes('/src/curve/') ||
            id.includes('/src/dossier/') ||
            id.includes('/src/data/')
          ) {
            return 'station-domain';
          }
          return undefined;
        },
      },
    },
  },
});
