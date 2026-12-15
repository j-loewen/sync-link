# Device protocol

The contract between the sync-link server and the client libraries. The zod schemas in
`packages/protocol` are the reference; this page describes the protocol language-neutrally for
client libraries in other languages (.NET, ...).

The protocol may only grow: old clients meet new servers and the other way round.

## Transport

HTTP + JSON on the sync port (container port 3001). Errors have the shape
`{ "error": "<code>", "message": "<English text>", "details"?: ... }`.

## GET /sync/health

```json
{ "ok": true, "app": "sync-link", "protocolVersions": [1] }
```

A client checks `app` and that one of `protocolVersions` is a version it speaks.

Login, handshake, push, pull and live notifications follow in milestones 7–9 (see [roadmap.md](roadmap.md)).
