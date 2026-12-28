import { defineConfig } from 'tsdown'

export default defineConfig({
  name: '@yycode/plugin-llm',
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: true,
  deps: {
    neverBundle: [/^@deepseek-ai\//, /^@yycode\//],
  },
})
