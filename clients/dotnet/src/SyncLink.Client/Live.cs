using System;
using System.Diagnostics;
using System.IO;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace SyncLink.Client
{
    /// <summary>
    /// Connecting: opening or signing in. Online: connected, the server says when to sync. Offline:
    /// waiting to reconnect. Stopped: not connected and not trying (stopped by the app, signed out,
    /// blocked, replaced).
    /// </summary>
    public enum LiveState
    {
        Connecting,
        Online,
        Offline,
        Stopped,
    }

    public sealed class LiveOptions
    {
        /// <summary>First wait before reconnecting; doubles up to <see cref="MaxDelay"/>, with jitter.</summary>
        public TimeSpan MinDelay { get; set; } = TimeSpan.FromSeconds(1);
        public TimeSpan MaxDelay { get; set; } = TimeSpan.FromSeconds(60);
        /// <summary>How often the client pings; a connection silent for two of these is given up.</summary>
        public TimeSpan Ping { get; set; } = TimeSpan.FromSeconds(25);
    }

    /// <summary>Opening the WebSocket to GET /sync/v1/live.</summary>
    public static class LiveSockets
    {
        /// <summary>A <see cref="ClientWebSocket"/> to the server's sync URL, e.g. https://sync.example.com.</summary>
        public static Func<CancellationToken, Task<WebSocket>> Connect(string syncUrl, Action<ClientWebSocketOptions>? configure = null)
        {
            var url = new Uri(WebSocketUrl(syncUrl.TrimEnd('/')) + "/sync/v1/live");
            return async cancellationToken =>
            {
                var socket = new ClientWebSocket();
                configure?.Invoke(socket.Options);
                try
                {
                    await socket.ConnectAsync(url, cancellationToken).ConfigureAwait(false);
                    return socket;
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            };
        }

        private static string WebSocketUrl(string url) =>
            url.StartsWith("https:", StringComparison.OrdinalIgnoreCase) ? "wss:" + url.Substring(6)
            : url.StartsWith("http:", StringComparison.OrdinalIgnoreCase) ? "ws:" + url.Substring(5)
            : url;
    }

    /// <summary>What the live connection needs from its client.</summary>
    internal interface ILiveHost
    {
        Task<string?> TokenAsync();
        void Sync();
        void State(LiveState state);
        /// <summary>The server closed the connection for good: invalid_token, device_blocked, user_disabled, replaced.</summary>
        void Ended(string code, string message);
    }

    /// <summary>One live connection with reconnects (docs/protocol.md, "Live notifications").</summary>
    internal sealed class LiveConnection
    {
        /// <summary>LIVE_CLOSE of packages/protocol.</summary>
        private const int InvalidToken = 4401;
        private const int Forbidden = 4403;
        private const int Replaced = 4409;

        private static readonly Random Jitter = new Random();

        private readonly Func<CancellationToken, Task<WebSocket>> open;
        private readonly ILiveHost host;
        private readonly LiveOptions options;
        private readonly CancellationTokenSource stopping = new CancellationTokenSource();
        private readonly object gate = new object();
        private bool stopped;
        private TimeSpan delay;
        private WebSocket? socket;

        public LiveConnection(Func<CancellationToken, Task<WebSocket>> open, ILiveHost host, LiveOptions? options)
        {
            this.open = open;
            this.host = host;
            this.options = options ?? new LiveOptions();
            delay = this.options.MinDelay;
        }

        public void Start() => _ = Task.Run(RunAsync);

        public void Stop()
        {
            WebSocket? current;
            lock (gate)
            {
                if (stopped) return;
                stopped = true;
                current = socket;
                socket = null;
            }
            if (current != null) _ = CloseQuietlyAsync(current, WebSocketCloseStatus.NormalClosure, "stopped");
            stopping.Cancel();
            host.State(LiveState.Stopped);
        }

        private bool IsStopped
        {
            get
            {
                lock (gate) return stopped;
            }
        }

        private async Task RunAsync()
        {
            while (!IsStopped)
            {
                string? token;
                try
                {
                    token = await host.TokenAsync().ConfigureAwait(false);
                }
                catch
                {
                    await RetryWaitAsync().ConfigureAwait(false);
                    continue;
                }
                if (IsStopped) return;
                if (token == null)
                {
                    End("not_signed_in", "Sign in first");
                    return;
                }
                host.State(LiveState.Connecting);
                WebSocket ws;
                try
                {
                    ws = await open(stopping.Token).ConfigureAwait(false);
                }
                catch
                {
                    if (IsStopped) return;
                    await RetryWaitAsync().ConfigureAwait(false);
                    continue;
                }
                lock (gate)
                {
                    if (!stopped) socket = ws;
                }
                if (IsStopped)
                {
                    await CloseQuietlyAsync(ws, WebSocketCloseStatus.NormalClosure, "stopped").ConfigureAwait(false);
                    return;
                }
                var (code, reason) = await RunSocketAsync(ws, token).ConfigureAwait(false);
                lock (gate)
                {
                    if (socket == ws) socket = null;
                }
                ws.Dispose();
                if (IsStopped) return;
                if (code == InvalidToken)
                {
                    End("invalid_token", "The device token is not valid: sign in again");
                    return;
                }
                if (code == Forbidden)
                {
                    End(reason.Length > 0 ? reason : "device_blocked", "The admin stopped this device or user");
                    return;
                }
                if (code == Replaced)
                {
                    End("replaced", "The device opened another live connection");
                    return;
                }
                await RetryWaitAsync().ConfigureAwait(false);
            }
        }

        private void End(string code, string message)
        {
            lock (gate)
            {
                if (stopped) return;
                stopped = true;
            }
            host.State(LiveState.Stopped);
            host.Ended(code, message);
        }

        private async Task RetryWaitAsync()
        {
            if (IsStopped) return;
            host.State(LiveState.Offline);
            double factor;
            lock (Jitter) factor = 0.75 + Jitter.NextDouble() * 0.5;
            var wait = TimeSpan.FromTicks((long)(delay.Ticks * factor));
            delay = TimeSpan.FromTicks(Math.Min(delay.Ticks * 2, options.MaxDelay.Ticks));
            try
            {
                await Task.Delay(wait, stopping.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // Stopped.
            }
        }

        /// <summary>Signs in, then reads messages until the connection ends; returns the close code and reason.</summary>
        private async Task<(int, string)> RunSocketAsync(WebSocket ws, string token)
        {
            using var connection = CancellationTokenSource.CreateLinkedTokenSource(stopping.Token);
            var sending = new SemaphoreSlim(1, 1);
            var heard = Stopwatch.StartNew();
            Task? pinger = null;
            try
            {
                await SendAsync(ws, sending, Json.Serialize(new { type = "auth", token }), connection.Token).ConfigureAwait(false);
                pinger = PingAsync(ws, sending, heard, connection);
                var buffer = new byte[8192];
                using var message = new MemoryStream();
                while (true)
                {
                    var r = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), connection.Token).ConfigureAwait(false);
                    if (r.MessageType == WebSocketMessageType.Close)
                    {
                        var code = ws.CloseStatus.HasValue ? (int)ws.CloseStatus.Value : 1005;
                        var reason = ws.CloseStatusDescription ?? "";
                        await CloseQuietlyAsync(ws, WebSocketCloseStatus.NormalClosure, "").ConfigureAwait(false);
                        return (code, reason);
                    }
                    message.Write(buffer, 0, r.Count);
                    if (!r.EndOfMessage) continue;
                    lock (heard) heard.Restart();
                    var text = Encoding.UTF8.GetString(message.ToArray());
                    message.SetLength(0);
                    Handle(text);
                }
            }
            catch
            {
                // Lost, timed out or stopped: an abnormal close.
                return (1006, "");
            }
            finally
            {
                connection.Cancel();
                if (pinger != null)
                {
                    try
                    {
                        await pinger.ConfigureAwait(false);
                    }
                    catch
                    {
                        // Ended with the connection.
                    }
                }
            }
        }

        private void Handle(string text)
        {
            string? type;
            try
            {
                using var doc = JsonDocument.Parse(text);
                type = doc.RootElement.TryGetProperty("type", out var t) ? t.GetString() : null;
            }
            catch (JsonException)
            {
                return;
            }
            if (type == "hello")
            {
                delay = options.MinDelay;
                host.State(LiveState.Online);
                // Changes made while the device was not connected were not announced.
                host.Sync();
            }
            else if (type == "sync")
            {
                host.Sync();
            }
        }

        private async Task PingAsync(WebSocket ws, SemaphoreSlim sending, Stopwatch heard, CancellationTokenSource connection)
        {
            while (!connection.IsCancellationRequested)
            {
                await Task.Delay(options.Ping, connection.Token).ConfigureAwait(false);
                TimeSpan silent;
                lock (heard) silent = heard.Elapsed;
                if (silent > TimeSpan.FromTicks(options.Ping.Ticks * 2))
                {
                    // Silent too long: the connection is gone even if no close arrives.
                    connection.Cancel();
                    return;
                }
                try
                {
                    await SendAsync(ws, sending, "{\"type\":\"ping\"}", connection.Token).ConfigureAwait(false);
                }
                catch
                {
                    // The receive loop notices the end.
                }
            }
        }

        private static async Task SendAsync(WebSocket ws, SemaphoreSlim sending, string text, CancellationToken cancellationToken)
        {
            await sending.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                await ws.SendAsync(new ArraySegment<byte>(Encoding.UTF8.GetBytes(text)), WebSocketMessageType.Text, true, cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                sending.Release();
            }
        }

        private static async Task CloseQuietlyAsync(WebSocket ws, WebSocketCloseStatus status, string reason)
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                // Only the close frame: a receive may be waiting on the socket (it ends with the close).
                if (ws.State == WebSocketState.Open || ws.State == WebSocketState.CloseReceived)
                    await ws.CloseOutputAsync(status, reason, cts.Token).ConfigureAwait(false);
            }
            catch
            {
                // Gone already.
            }
        }
    }
}
