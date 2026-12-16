using System;
using System.Text.Json;

namespace SyncLink.Client
{
    /// <summary>
    /// Why a call failed. <see cref="Code"/> is the server's error code (docs/protocol.md), or one of
    /// the client's: <c>offline</c> (the server could not be reached; nothing is lost),
    /// <c>not_signed_in</c>, <c>pending_changes</c> (another user cannot sign in while this one's
    /// changes are not sent), <c>bad_response</c>. Local writes the client refuses throw a
    /// <see cref="LocalWriteException"/> instead.
    /// </summary>
    public sealed class SyncException : Exception
    {
        public SyncException(string code, string message, int? status = null, JsonElement? details = null, Exception? inner = null)
            : base(message, inner)
        {
            Code = code;
            Status = status;
            Details = details;
        }

        public string Code { get; }
        public int? Status { get; }
        public JsonElement? Details { get; }

        /// <summary>The device must sign in again: its token is unknown or was revoked.</summary>
        public bool SignedOut => Code == "invalid_token" || Code == "not_signed_in";

        /// <summary>The admin stopped this device or user: syncing again does not help.</summary>
        public bool Stopped => Code == "device_blocked" || Code == "user_disabled";

        /// <summary>Trying again later may work (network, server or its database not available).</summary>
        public bool Temporary => Code == "offline" || Status == 429 || Status >= 500;
    }

    /// <summary>
    /// A local change the client refuses, before anything is stored: <c>unknown_table</c>,
    /// <c>unknown_column</c>, <c>not_writable</c> (the table or column only comes from the server),
    /// <c>key_change</c>, <c>invalid_value</c>, <c>required</c>, <c>row_exists</c>, <c>row_missing</c>.
    /// </summary>
    public sealed class LocalWriteException : Exception
    {
        public LocalWriteException(string code, string message) : base(message)
        {
            Code = code;
        }

        public string Code { get; }
    }

    /// <summary>The server wants a new handshake (409 handshake_required): the sync run starts again.</summary>
    internal sealed class HandshakeRequiredException : Exception
    {
    }
}
