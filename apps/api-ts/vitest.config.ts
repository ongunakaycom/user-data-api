import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only run tests located in src/; keep compiled output in dist/ out of the suite.
    include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
  },
});
