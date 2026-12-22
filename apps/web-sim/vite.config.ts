import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset URLs so the static build also works from a sub-path
  // (for example GitHub Pages or an artifact preview).
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
