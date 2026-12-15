/**
 * The contract between the sync-link server, its admin web app and the client libraries.
 * Consumed as TypeScript source (no build). The device protocol may only grow: old clients
 * meet new servers and the other way round. docs/protocol.md describes it language-neutrally.
 */
export * from './admin-auth';
export * from './health';
