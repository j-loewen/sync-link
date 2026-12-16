import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fakeSqlitePlugin } from './fake-plugin';

/** plugin/www/sync-link.js as scripts/build.mjs makes it, loaded the way Cordova loads a js-module. */
async function loadBundle(): Promise<{ exports: Record<string, unknown>; bytes: number }> {
  const out = await build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: ['src/bundle.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    logLevel: 'silent',
  });
  const module = { exports: {} as Record<string, unknown> };
  // cordova.define(id, function (require, exports, module) { <file> }): no Node globals inside.
  new Function('require', 'exports', 'module', 'process', out.outputFiles[0]!.text)(
    () => {
      throw new Error('no require in a WebView');
    },
    module.exports,
    module,
    undefined,
  );
  return { exports: module.exports, bytes: out.outputFiles[0]!.contents.length };
}

describe('the plugin bundle (window.syncLink)', () => {
  it('has the client and the store, without the schemas of the server API', async () => {
    const { exports: syncLink, bytes } = await loadBundle();
    // zod (the API schemas) alone would be about 450 KiB.
    expect(bytes).toBeLessThan(100_000);
    expect(Object.keys(syncLink).sort()).toEqual(['CordovaSqliteStore', 'LocalWriteError', 'MemoryStore', 'SyncClient', 'SyncError', 'httpTransport', 'liveSocket']);

    const plugin = fakeSqlitePlugin();
    type Store = { query(sql: string): Promise<Record<string, unknown>[]> };
    const { CordovaSqliteStore, SyncClient } = syncLink as {
      CordovaSqliteStore: { open(o: object, p: unknown): Promise<Store> };
      SyncClient: { open(o: object): Promise<{ account(): Promise<unknown> }> };
    };
    const store = await CordovaSqliteStore.open({ name: 'app.db' }, plugin.sqlitePlugin);
    const transport = { request: async () => ({ status: 503, body: null }) };
    const client = await SyncClient.open({ store, transport, deviceName: 'Phone' });
    expect(await client.account()).toBeNull();
    expect(await store.query("SELECT key FROM _sl_meta WHERE key = 'deviceId'")).toHaveLength(1);
  });
});
