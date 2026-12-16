// Builds plugin/www/sync-link.js, the plugin's JavaScript module (plugin/plugin.xml): the client and
// the store in one file. Cordova wraps it as a CommonJS module and puts its exports on window.syncLink.
// Not minified: the app loads it from the device, and stack traces stay readable.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/bundle.ts'],
  outfile: 'plugin/www/sync-link.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  // WebViews of Android 7+ (updated through the Play Store) and iOS 14+.
  target: 'es2020',
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'eof',
  metafile: true,
  logLevel: 'warning',
});
const bytes = Object.values(result.metafile.outputs).find((o) => o.entryPoint)?.bytes ?? 0;
console.log(`plugin/www/sync-link.js: ${(bytes / 1024).toFixed(1)} KiB`);
