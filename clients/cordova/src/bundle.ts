/**
 * The plugin's JavaScript (www/sync-link.js, `window.syncLink`): the client and the store for apps
 * without a bundler. Apps with one import @sync-link/client-core and @sync-link/client-cordova.
 */
export { httpTransport, liveSocket, LocalWriteError, MemoryStore, SyncClient, SyncError } from '@sync-link/client-core';
export { CordovaSqliteStore } from './index';
