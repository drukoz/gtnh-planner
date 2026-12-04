import { defineConfig } from 'vitest/config';

/**
 * The Node this runs on. The project pins Node >=24.10, where a `.ts` file loads natively and vitest's module loader
 * hooks (`module.registerHooks`, Node 22.15+) exist. On an older Node — a sandbox, a machine mid-upgrade — both are
 * missing and every test file fails to even load (`Unknown file extension ".ts"`). There the worker is started with
 * Node's own type stripping, which reads these sources as they are (the project compiles with `erasableSyntaxOnly`,
 * so nothing needs transforming), and vitest's own loader is turned off, exactly as vitest advises for a Node without
 * the hooks. On the pinned Node nothing is added and this file changes nothing.
 */
function needsLegacyNodeArgs(): boolean {
  const m = /^v(\d+)\.(\d+)/.exec(process.version);
  if (m === null) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major < 22 || (major === 22 && minor < 18);   // Node 22.18 and 23.6 read TypeScript natively
}

const legacyNode = needsLegacyNodeArgs();

export default defineConfig({
  test: {
    execArgv: ['--disable-warning=ExperimentalWarning', ...(legacyNode ? ['--experimental-strip-types'] : [])],
    projects: [
      {
        extends: true,
        test: {
          name: 'server', include: ['tests/unit/**/*.test.ts'], environment: 'node',
          experimental: { viteModuleRunner: false, ...(legacyNode ? { nodeLoader: false } : {}) },
        },
      },
      { extends: true, test: { name: 'client', include: ['tests/client/**/*.test.tsx'], environment: 'node' } },
    ],
  },
});
