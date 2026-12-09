import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: true,
    modulePreload: {
      polyfill: true,
      resolveDependencies: (_filename, deps) => deps,
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          // The 420-device core catalog only ever loads on the curve route.
          if (id.includes('/src/curve/catalog-data.js')) {
            return 'curve-catalog';
          }
          // The 300-clause library only ever loads on the dossier route.
          if (id.includes('/src/dossier/clauses-data.js')) {
            return 'dossier-clauses';
          }
          return undefined;
        },
      },
    },
  },
});
