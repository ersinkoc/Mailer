import { oxogConfig } from './eslint.base.mjs';

export default [
  ...oxogConfig(),
  {
    // Kept from the previous config: the library logs only through the configured logger
    files: ['src/**/*.ts'],
    rules: { 'no-console': ['error', { allow: ['warn', 'error'] }] },
  },
];
