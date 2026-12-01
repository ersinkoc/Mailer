import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  // Keep the syntax level of the 1.x builds (tsc, ES2020).
  target: 'es2020',
  platform: 'node',
  // Without it, classes can be renamed (e.g. MailerError.name / constructor.name).
  keepNames: true,
  sourcemap: true,
  splitting: false,
});
