import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, normalizePath } from 'vite';
import type { InlineConfig, Plugin, Rolldown } from 'vite';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { envClientFoldPlugin } from '../../src/plugin-env-client-fold.ts';
import { envClientGuardPlugin } from '../../src/plugin-env-client-guard.ts';
import { createHonoCompressionPlugin } from '../../src/plugin-worker-environment.ts';
import { string } from '../../src/runtime/env/helpers.ts';
import { defineEnv } from '../../src/runtime/env/public.ts';

// Rolldown checks a hook's filter before it calls into JavaScript. A hook without one runs for
// every module of every environment, which these builds would record.

const PACKAGE_DIR = join(import.meta.dirname, '..', '..');
const roots: Array<string> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(files: Record<string, string>): string {
  // Module ids are real paths.
  const root = realpathSync.native(createPackageFixtureDir(PACKAGE_DIR, 'void-hook-filters-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), contents);
  }
  return root;
}

type HookHandler = (this: unknown, ...args: Array<unknown>) => unknown;

/** Records the module id of every call that reaches the plugin's hook. */
function recordCalls(plugin: Plugin, hook: 'transform' | 'load', ids: Array<string>): Plugin {
  const value = plugin[hook] as HookHandler | { handler: HookHandler } | undefined;
  if (!value) {
    throw new Error(`${plugin.name} has no ${hook} hook`);
  }
  const handler = typeof value === 'function' ? value : value.handler;
  const recorded: HookHandler = function (...args) {
    ids.push(String(args[hook === 'transform' ? 1 : 0]));
    return handler.apply(this, args);
  };
  return {
    ...plugin,
    [hook]: typeof value === 'function' ? recorded : { ...value, handler: recorded },
  };
}

async function buildCode(root: string, config: InlineConfig): Promise<string> {
  const output = (await build({
    root,
    configFile: false,
    logLevel: 'silent',
    ...config,
    build: {
      write: false,
      minify: false,
      rollupOptions: {
        input: join(root, 'entry.js'),
        external: ['void/env'],
        preserveEntrySignatures: 'strict',
      },
    },
  })) as Rolldown.RolldownOutput;
  return output.output.map((chunk) => ('code' in chunk ? chunk.code : '')).join('\n');
}

it('runs the void/env transforms only for app modules that mention void/env', async () => {
  defineEnv({ VITE_TITLE: string() });
  vi.stubEnv('VITE_TITLE', 'Hello');
  const root = createRoot({
    'entry.js':
      "import './plain.js';\nimport 'env-dependency';\nexport { title } from './title.js';\n",
    'plain.js': 'globalThis.plain = 1;\n',
    'title.js': "import { env } from 'void/env';\nexport const title = env.VITE_TITLE;\n",
    'node_modules/env-dependency/package.json': JSON.stringify({
      name: 'env-dependency',
      type: 'module',
      exports: './index.js',
    }),
    // A dependency is never checked, even when its source names void/env.
    'node_modules/env-dependency/index.js': '// void/env\nglobalThis.dependency = 1;\n',
  });
  const guarded: Array<string> = [];
  const folded: Array<string> = [];

  const code = await buildCode(root, {
    plugins: [
      recordCalls(envClientGuardPlugin(root), 'transform', guarded),
      recordCalls(envClientFoldPlugin(), 'transform', folded),
    ],
  });

  const title = normalizePath(join(root, 'title.js'));
  expect(guarded).toEqual([title]);
  expect(folded).toEqual([title]);
  expect(code).toContain('title = "Hello"');
  expect(code).not.toContain('VITE_TITLE');
});

it('still rejects a server-only env read in a client build', async () => {
  defineEnv({ SECRET: string() });
  const root = createRoot({
    'entry.js': "import { env } from 'void/env';\nexport const secret = env.SECRET;\n",
  });

  await expect(buildCode(root, { plugins: [envClientGuardPlugin(root)] })).rejects.toThrow(
    'Server-only env "SECRET" referenced from client code',
  );
});

it('loads only the replacement module for Hono compress() in a workerd build', async () => {
  const root = createRoot({ 'entry.js': "export { compress } from 'hono/compress';\n" });
  const loaded: Array<string> = [];

  const code = await buildCode(root, {
    resolve: { conditions: ['workerd', 'worker', 'module', 'browser'] },
    plugins: [recordCalls(createHonoCompressionPlugin(), 'load', loaded)],
  });

  expect(loaded).toHaveLength(1);
  expect(loaded[0]).toMatch(/^\0void:hono-compress:.*[\\/]hono[\\/]/);
  expect(code).toContain('compress = () => (c, next) => next()');
});
