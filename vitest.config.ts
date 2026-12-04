import { defineConfig } from 'vitest/config';

/**
 * The server tests are `.ts` files, which Node reads itself through `module.registerHooks` (Node 22.15+, so the repo's
 * own 24.10). On an older Node that hook is missing and nothing can load a `.ts` file, so there Vitest transpiles the
 * tests with its own module runner instead of handing them to Node.
 */
const nodeReadsTsItself = (() => {
  const [major = 0, minor = 0] = process.versions.node.split('.').map((part) => Number(part));
  return major > 22 || (major === 22 && minor >= 15);
})();

export default defineConfig({
  test: {
    execArgv: ['--disable-warning=ExperimentalWarning'],
    projects: [
      {
        extends: true,
        test: { name: 'server', include: ['tests/unit/**/*.test.ts'], environment: 'node', experimental: { viteModuleRunner: !nodeReadsTsItself } },
      },
      { extends: true, test: { name: 'client', include: ['tests/client/**/*.test.tsx'], environment: 'node' } },
    ],
  },
});
