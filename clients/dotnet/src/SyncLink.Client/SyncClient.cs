using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Net.WebSockets;
using System.Reflection;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace SyncLink.Client
{
    public sealed class SyncClientOptions
    {
        public IClientStore Store { get; set; } = null!;
        public ISyncTransport Transport { get; set; } = null!;
        /// <summary>Shown to the admin, e.g. "Anna's laptop".</summary>
        public string DeviceName { get; set; } = "";
        public string? Platform { get; set; }
        public string? ClientVersion { get; set; }
        /// <summary>Rows per snapshot page and changes per pull page (1–5000).</summary>
        public int PageSize { get; set; } = 500;
        /// <summary>Changes per push (1–1000).</summary>
        public int BatchSize { get; set; } = 200;
        /// <summary>The device's clock (tests move it).</summary>
        public Func<DateTimeOffset>? Now { get; set; }
    }

    /// <summary>
    /// A device's side of sync-link (docs/protocol.md, "The client contract"): local writes go to the
    /// local tables and an outbox in one transaction; <see cref="SyncAsync"/> sends the outbox and
    /// brings the tables up to date. Every step that stores something is one local transaction, so an
    /// app that is killed or loses its connection at any point continues with the next sync.
    /// Thread-safe: local transactions run one after another.
    /// </summary>
    public sealed class SyncClient
    {
        private static class Meta
        {
            public const string DeviceId = "deviceId";
            public const string DeviceToken = "deviceToken";
            public const string Account = "account";
            public const string Schema = "schema";
            public const string Ref = "ref";
            public const string InstallationId = "installationId";
            public const string Cursor = "cursor";
            /// <summary>Hashes of tables whose snapshot is complete.</summary>
            public const string Hashes = "hashes";
            /// <summary>Hashes of the last handshake, kept for the tables still to load.</summary>
            public const string PendingHashes = "pendingHashes";
            /// <summary>Table → the server's state for exactly the rows the table holds; kept only while that is sure.</summary>
            public const string RowStates = "rowStates";
            /// <summary>Temporary keys count down from -1 and are never used twice: the server remembers them.</summary>
            public const string NextKey = "nextKey";
            /// <summary>The batch being sent.</summary>
            public const string Sending = "sending";
            public const string LastSync = "lastSync";
        }

        private sealed class Sending
        {
            public string BatchId { get; set; } = "";
            public SchemaRef Schema { get; set; } = new SchemaRef();
        }

        private const int ProtocolVersion = 1;

        private readonly IClientStore store;
        private readonly ISyncTransport transport;
        private readonly SyncClientOptions options;
        private readonly int pageSize;
        private readonly int batchSize;
        private readonly Func<DateTimeOffset> now;
        private readonly SemaphoreSlim txGate = new SemaphoreSlim(1, 1);
        private readonly object gate = new object();
        private readonly List<Action<ClientEvent>> listeners = new List<Action<ClientEvent>>();
        private DeviceSchema schemaNow = new DeviceSchema();
        private Task<SyncReport>? running;
        /// <summary>The run after the current one, shared by everyone who asked meanwhile.</summary>
        private Task<SyncReport>? queued;
        /// <summary>From the handshake of the current run.</summary>
        private string runToken = "";
        /// <summary>The device token the current run signs its requests with.</summary>
        private string? deviceTokenOfRun;
        private LiveConnection? live;
        private (Func<CancellationToken, Task<WebSocket>> Open, LiveOptions? Options)? liveSetup;

        private SyncClient(SyncClientOptions options)
        {
            this.options = options;
            store = options.Store ?? throw new ArgumentException("Store is required");
            transport = options.Transport ?? throw new ArgumentException("Transport is required");
            pageSize = Math.Max(1, Math.Min(options.PageSize, 5000));
            batchSize = Math.Max(1, Math.Min(options.BatchSize, 1000));
            now = options.Now ?? (() => DateTimeOffset.UtcNow);
        }

        /// <summary>Opens a client on its local database (creating the device id the first time).</summary>
        public static async Task<SyncClient> OpenAsync(SyncClientOptions options)
        {
            var client = new SyncClient(options);
            await client.Tx(async tx =>
            {
                if (await GetMeta<string>(tx, Meta.DeviceId).ConfigureAwait(false) == null)
                    await SetMeta(tx, Meta.DeviceId, Guid.NewGuid().ToString("D")).ConfigureAwait(false);
                client.schemaNow = await GetMeta<DeviceSchema>(tx, Meta.Schema).ConfigureAwait(false) ?? new DeviceSchema();
                return true;
            }).ConfigureAwait(false);
            return client;
        }

        public async Task CloseAsync()
        {
            StopLive();
            Task? run;
            lock (gate) run = running;
            if (run != null)
            {
                try
                {
                    await run.ConfigureAwait(false);
                }
                catch
                {
                    // Reported already.
                }
            }
            await txGate.WaitAsync().ConfigureAwait(false);
            try
            {
                await store.CloseAsync().ConfigureAwait(false);
            }
            finally
            {
                txGate.Release();
            }
        }

        /// <summary>Events: sync runs, errors, schema changes, the live connection. Dispose the result to unsubscribe.</summary>
        public IDisposable Subscribe(Action<ClientEvent> listener)
        {
            lock (listeners) listeners.Add(listener);
            return new Unsubscriber(() =>
            {
                lock (listeners) listeners.Remove(listener);
            });
        }

        private sealed class Unsubscriber : IDisposable
        {
            private Action? action;

            public Unsubscriber(Action action) => this.action = action;

            public void Dispose()
            {
                Interlocked.Exchange(ref action, null)?.Invoke();
            }
        }

        private void Emit(ClientEvent e)
        {
            Action<ClientEvent>[] current;
            lock (listeners) current = listeners.ToArray();
            foreach (var l in current)
            {
                try
                {
                    l(e);
                }
                catch
                {
                    // A listener's error is the app's.
                }
            }
        }

        /// <summary>The tables the device has now.</summary>
        public DeviceSchema Schema => schemaNow;

        /// <summary>Local transactions run one after another.</summary>
        private async Task<T> Tx<T>(Func<IStoreTx, Task<T>> fn)
        {
            await txGate.WaitAsync().ConfigureAwait(false);
            try
            {
                return await store.TransactionAsync(fn).ConfigureAwait(false);
            }
            finally
            {
                txGate.Release();
            }
        }

        private Task Tx(Func<IStoreTx, Task> fn) => Tx(async tx =>
        {
            await fn(tx).ConfigureAwait(false);
            return true;
        });

        private static async Task<T?> GetMeta<T>(IStoreTx tx, string key)
        {
            var json = await tx.GetMetaAsync(key).ConfigureAwait(false);
            return json == null ? default : Json.Deserialize<T>(json);
        }

        private static Task SetMeta<T>(IStoreTx tx, string key, T value) => tx.SetMetaAsync(key, value == null ? null : Json.Serialize(value));

        // --- account ---------------------------------------------------------------------------

        public Task<string> DeviceIdAsync() => Tx(async tx => (await GetMeta<string>(tx, Meta.DeviceId).ConfigureAwait(false))!);

        /// <summary>The signed-in user and device; null: not signed in (or the token stopped working).</summary>
        public Task<SignedIn?> AccountAsync() => Tx(async tx =>
            await GetMeta<string>(tx, Meta.DeviceToken).ConfigureAwait(false) != null ? await GetMeta<SignedIn>(tx, Meta.Account).ConfigureAwait(false) : null);

        /// <summary>
        /// Signs the device in. Another user than the last one gets an empty device: the tables of the
        /// last user are dropped (refused while that user's changes are not sent: pending_changes).
        /// </summary>
        public async Task<SignedIn> LoginAsync(string username, string password)
        {
            var (deviceId, last, pending) = await Tx(async tx => (
                (await GetMeta<string>(tx, Meta.DeviceId).ConfigureAwait(false))!,
                await GetMeta<SignedIn>(tx, Meta.Account).ConfigureAwait(false),
                await tx.OutboxCountAsync().ConfigureAwait(false))).ConfigureAwait(false);
            var json = await CallAsync("POST", "/sync/v1/login", new
            {
                username,
                password,
                deviceId,
                deviceName = options.DeviceName,
                platform = options.Platform ?? "",
                clientVersion = options.ClientVersion ?? "",
            }, null).ConfigureAwait(false);
            var res = Json.Required<LoginResult>(json, "login");
            var otherUser = last != null && last.User.Id != res.User.Id;
            if (otherUser && pending > 0)
            {
                throw new SyncException("pending_changes",
                    $"{last!.User.Username} has {pending} changes that are not sent yet: sign in as {last.User.Username} and synchronize first");
            }
            var account = new SignedIn { User = res.User, Device = res.Device };
            await Tx(async tx =>
            {
                if (otherUser) await ForgetDataAsync(tx).ConfigureAwait(false);
                await SetMeta(tx, Meta.DeviceToken, res.Token).ConfigureAwait(false);
                await SetMeta(tx, Meta.Account, account).ConfigureAwait(false);
            }).ConfigureAwait(false);
            // A live connection that ended with the old token starts again.
            if (liveSetup != null) ConnectLive();
            return account;
        }

        /// <summary>Signs the device out on the server; local data and unsent changes stay.</summary>
        public async Task LogoutAsync()
        {
            var token = await Tx(tx => GetMeta<string>(tx, Meta.DeviceToken)).ConfigureAwait(false);
            if (token != null)
            {
                try
                {
                    await CallAsync("POST", "/sync/v1/logout", new { }, token).ConfigureAwait(false);
                }
                catch (SyncException e) when (e.SignedOut || e.Code == "offline")
                {
                    // Signed out anyway.
                }
            }
            await Tx(tx => SetMeta<string?>(tx, Meta.DeviceToken, null)).ConfigureAwait(false);
        }

        // --- live notifications ----------------------------------------------------------------

        /// <summary>
        /// Keeps a WebSocket to the server open and syncs when it says so (and after each reconnect).
        /// Reconnects with backoff; stops for good when the device is signed out, blocked or replaced
        /// (a <see cref="SyncErrorEvent"/> says why). Signing in again starts it again.
        /// </summary>
        public void StartLive(string syncUrl, LiveOptions? liveOptions = null) => StartLive(LiveSockets.Connect(syncUrl), liveOptions);

        /// <summary><see cref="StartLive(string, LiveOptions)"/> with a socket of the app's (proxy, certificates, ...).</summary>
        public void StartLive(Func<CancellationToken, Task<WebSocket>> open, LiveOptions? liveOptions = null)
        {
            lock (gate) liveSetup = (open, liveOptions);
            ConnectLive();
        }

        public void StopLive()
        {
            LiveConnection? current;
            lock (gate)
            {
                liveSetup = null;
                current = live;
                live = null;
            }
            current?.Stop();
        }

        private void ConnectLive()
        {
            LiveConnection? previous;
            LiveConnection next;
            lock (gate)
            {
                if (liveSetup == null) return;
                previous = live;
                var host = new LiveHost(this);
                next = new LiveConnection(liveSetup.Value.Open, host, liveSetup.Value.Options);
                host.Connection = next;
                live = next;
            }
            previous?.Stop();
            next.Start();
        }

        private bool IsCurrent(LiveConnection? c)
        {
            lock (gate) return c != null && live == c;
        }

        private sealed class LiveHost : ILiveHost
        {
            private readonly SyncClient client;

            public LiveHost(SyncClient client) => this.client = client;

            public LiveConnection? Connection { get; set; }

            public Task<string?> TokenAsync() => client.Tx(tx => GetMeta<string>(tx, Meta.DeviceToken));

            public void Sync()
            {
                // Failures are error events.
                _ = client.SyncAsync().ContinueWith(t => _ = t.Exception, TaskScheduler.Default);
            }

            public void State(LiveState state)
            {
                if (client.IsCurrent(Connection)) client.Emit(new LiveStateEvent(state));
            }

            public void Ended(string code, string message)
            {
                if (!client.IsCurrent(Connection)) return;
                if (code == "invalid_token")
                    _ = client.Tx(tx => SetMeta<string?>(tx, Meta.DeviceToken, null)).ContinueWith(t => _ = t.Exception, TaskScheduler.Default);
                client.Emit(new SyncErrorEvent(new SyncException(code, message)));
            }
        }

        // --- local writes ------------------------------------------------------------------------

        private SchemaTable Table(string name) =>
            schemaNow.Table(name) ?? throw new LocalWriteException("unknown_table", $"No table {name} on this device");

        /// <summary>Column values of the app (a dictionary, or an object's properties) as wire values of the table's columns.</summary>
        private static WireRow ToWire(SchemaTable t, object values)
        {
            var row = new WireRow();
            foreach (var kv in Pairs(values))
            {
                var column = t.Column(kv.Key) ?? throw new LocalWriteException("unknown_column", $"No column {t.Name}.{kv.Key}");
                row[kv.Key] = Wire.FromApp(column.Type, kv.Value);
            }
            return row;
        }

        /// <summary>A key of the app: its key columns as wire values.</summary>
        private static WireRow KeyToWire(SchemaTable t, object key)
        {
            var pairs = Pairs(key).ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.Ordinal);
            var row = new WireRow();
            foreach (var k in t.PrimaryKey) row[k] = pairs.TryGetValue(k, out var v) ? Wire.FromApp(t.Column(k)!.Type, v) : null;
            return row;
        }

        private static IEnumerable<KeyValuePair<string, object?>> Pairs(object values)
        {
            switch (values)
            {
                case IEnumerable<KeyValuePair<string, object?>> pairs:
                    return pairs;
                case IDictionary dictionary:
                    return dictionary.Cast<DictionaryEntry>().Select(e => new KeyValuePair<string, object?>(Convert.ToString(e.Key)!, e.Value));
                default:
                    return values.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance)
                        .Where(p => p.CanRead && p.GetIndexParameters().Length == 0)
                        .Select(p => new KeyValuePair<string, object?>(p.Name, p.GetValue(values)));
            }
        }

        private static void CheckValues(SchemaTable t, WireRow values, bool keys)
        {
            if (!SyncDirection.AcceptsFromClient(t.Direction)) throw new LocalWriteException("not_writable", $"{t.Name} only comes from the server");
            foreach (var kv in values)
            {
                var column = t.Column(kv.Key) ?? throw new LocalWriteException("unknown_column", $"No column {t.Name}.{kv.Key}");
                if (!keys && t.PrimaryKey.Contains(kv.Key))
                    throw new LocalWriteException("key_change", $"{kv.Key} is part of the key: delete the row and insert it instead");
                if (!SyncDirection.AcceptsFromClient(column.Direction)) throw new LocalWriteException("not_writable", $"{t.Name}.{kv.Key} only comes from the server");
                if (kv.Value == null)
                {
                    if (!column.Nullable || t.PrimaryKey.Contains(kv.Key)) throw new LocalWriteException("invalid_value", $"{t.Name}.{kv.Key} cannot be empty");
                    continue;
                }
                var error = Wire.Check(column.Type, kv.Value);
                if (error != null) throw new LocalWriteException("invalid_value", $"{t.Name}.{kv.Key}: {error}");
            }
        }

        private static bool IsNull(WireRow row, string column) => !row.TryGetValue(column, out var v) || v == null;

        /// <summary>
        /// Inserts a row (a dictionary of column values, or an object with them as properties). In a
        /// table whose key the server assigns, leave the key out: the row gets a temporary (negative)
        /// key and its final one when it is synchronized. Returns the row as stored.
        /// </summary>
        public Task<WireRow> InsertAsync(string table, object values) => Tx(async tx =>
        {
            var t = Table(table);
            var row = ToWire(t, values);
            if (t.ServerAssignedKey && IsNull(row, t.PrimaryKey[0]))
            {
                var next = await GetMeta<long?>(tx, Meta.NextKey).ConfigureAwait(false) ?? -1;
                await SetMeta(tx, Meta.NextKey, next - 1).ConfigureAwait(false);
                row[t.PrimaryKey[0]] = next;
            }
            CheckValues(t, row, keys: true);
            foreach (var k in t.PrimaryKey)
                if (IsNull(row, k)) throw new LocalWriteException("required", $"{t.Name}.{k} is part of the key and needs a value");
            foreach (var c in t.Columns)
                if (c.Required && IsNull(row, c.Name)) throw new LocalWriteException("required", $"{t.Name}.{c.Name} needs a value");
            if (await tx.GetRowAsync(t, Rows.KeyOf(t, row)).ConfigureAwait(false) != null)
                throw new LocalWriteException("row_exists", $"{t.Name} has a row with this key already");
            await tx.PutRowAsync(t, row).ConfigureAwait(false);
            await tx.AddOutboxAsync(t.Name, Rows.RowId(t, row), new InsertChange { Table = t.Name, Row = row, ChangedAt = Wire.Iso(now()) }).ConfigureAwait(false);
            return row;
        });

        /// <summary>Changes columns of a row (not its key, not columns that only come from the server). Returns the row as stored.</summary>
        public Task<WireRow> UpdateAsync(string table, object key, object values) => Tx(async tx =>
        {
            var t = Table(table);
            var changes = ToWire(t, values);
            CheckValues(t, changes, keys: false);
            var current = await tx.GetRowAsync(t, KeyToWire(t, key)).ConfigureAwait(false)
                ?? throw new LocalWriteException("row_missing", $"{t.Name} has no row with this key");
            var id = Rows.RowId(t, current);
            var updated = current.With(changes);
            await tx.PutRowAsync(t, updated).ConfigureAwait(false);
            if (changes.Count == 0) return updated;
            // An insert not sent yet just sends the new values.
            var insert = (await tx.OutboxAsync(new OutboxFilter { Table = t.Name, RowId = id, Unsent = true }).ConfigureAwait(false))
                .FirstOrDefault(e => e.Change is InsertChange);
            if (insert?.Change is InsertChange ins)
            {
                await tx.UpdateOutboxAsync(insert.Seq, id, new InsertChange { Table = ins.Table, Row = ins.Row.With(changes), ChangedAt = ins.ChangedAt }).ConfigureAwait(false);
                return updated;
            }
            // The base is the value this change starts from: the server applies the device's changes in order.
            var @base = new WireRow();
            foreach (var n in changes.Keys) @base[n] = current.TryGetValue(n, out var v) ? v : null;
            await tx.AddOutboxAsync(t.Name, id, new UpdateChange { Table = t.Name, Key = Rows.KeyOf(t, current), Values = changes, Base = @base, ChangedAt = Wire.Iso(now()) })
                .ConfigureAwait(false);
            return updated;
        });

        /// <summary>Deletes a row.</summary>
        public Task DeleteAsync(string table, object key) => Tx(async tx =>
        {
            var t = Table(table);
            if (!SyncDirection.AcceptsFromClient(t.Direction)) throw new LocalWriteException("not_writable", $"{t.Name} only comes from the server");
            var current = await tx.GetRowAsync(t, KeyToWire(t, key)).ConfigureAwait(false)
                ?? throw new LocalWriteException("row_missing", $"{t.Name} has no row with this key");
            var id = Rows.RowId(t, current);
            await tx.DeleteRowAsync(t, current).ConfigureAwait(false);
            // A row the server never got: its changes are dropped instead of sent.
            var unsent = await tx.OutboxAsync(new OutboxFilter { Table = t.Name, RowId = id, Unsent = true }).ConfigureAwait(false);
            if (unsent.Any(e => e.Change is InsertChange))
            {
                await tx.DeleteOutboxAsync(unsent.Select(e => e.Seq).ToList()).ConfigureAwait(false);
                return;
            }
            await tx.AddOutboxAsync(t.Name, id, new DeleteChange { Table = t.Name, Key = Rows.KeyOf(t, current), Base = current, ChangedAt = Wire.Iso(now()) })
                .ConfigureAwait(false);
        });

        /// <summary>A row by its key (a dictionary or an object with the key columns), or null.</summary>
        public Task<WireRow?> GetAsync(string table, object key) => Tx(tx =>
        {
            var t = schemaNow.Table(table);
            return t == null ? Task.FromResult<WireRow?>(null) : tx.GetRowAsync(t, KeyToWire(t, key));
        });

        /// <summary>All rows of a table, in key order.</summary>
        public Task<IReadOnlyList<WireRow>> RowsAsync(string table) => Tx(tx =>
        {
            var t = schemaNow.Table(table);
            return t == null ? Task.FromResult<IReadOnlyList<WireRow>>(new List<WireRow>()) : tx.RowsAsync(t);
        });

        /// <summary>Local changes not sent yet (also those of a batch whose answer has not arrived).</summary>
        public Task<int> PendingChangesAsync() => Tx(tx => tx.OutboxCountAsync());

        // --- sync -----------------------------------------------------------------------------------

        /// <summary>
        /// Sends the local changes and brings the tables up to date. While a run is going on, another
        /// call waits for it and then runs once more (changes made meanwhile are sent too). Fails with
        /// a <see cref="SyncException"/>.
        /// </summary>
        public Task<SyncReport> SyncAsync()
        {
            lock (gate)
            {
                if (running != null) return queued ??= RunAfterAsync(running);
                // On the thread pool: the run clears `running` when it ends, after this assignment.
                running = Task.Run(SyncRunAsync);
                return running;
            }
        }

        private async Task<SyncReport> RunAfterAsync(Task previous)
        {
            try
            {
                await previous.ConfigureAwait(false);
            }
            catch
            {
                // Its callers got the error.
            }
            lock (gate) queued = null;
            return await SyncAsync().ConfigureAwait(false);
        }

        private async Task<SyncReport> SyncRunAsync()
        {
            try
            {
                deviceTokenOfRun = null;
                Emit(new SyncingEvent());
                try
                {
                    var report = await SyncAttemptsAsync().ConfigureAwait(false);
                    await Tx(tx => SetMeta(tx, Meta.LastSync, Wire.Iso(now()))).ConfigureAwait(false);
                    Emit(new SyncedEvent(report));
                    return report;
                }
                catch (Exception err)
                {
                    var error = err as SyncException ?? new SyncException("client_error", err.Message, inner: err);
                    // Signed out: forget the token the run used, not one of a sign-in while the run went on.
                    if (error.SignedOut) await ForgetTokenAsync(deviceTokenOfRun).ConfigureAwait(false);
                    Emit(new SyncErrorEvent(error));
                    throw error;
                }
            }
            finally
            {
                lock (gate) running = null;
            }
        }

        /// <summary>Forgets the device token if it is still <paramref name="token"/> (a sign-in meanwhile keeps its own).</summary>
        private Task ForgetTokenAsync(string? token) => Tx(async tx =>
        {
            if (token != null && await GetMeta<string>(tx, Meta.DeviceToken).ConfigureAwait(false) == token)
                await SetMeta<string?>(tx, Meta.DeviceToken, null).ConfigureAwait(false);
        });

        private async Task<SyncReport> SyncAttemptsAsync()
        {
            var report = new SyncReport();
            var changed = new HashSet<string>(StringComparer.Ordinal);
            for (var attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    var token = await Tx(tx => GetMeta<string>(tx, Meta.DeviceToken)).ConfigureAwait(false);
                    deviceTokenOfRun = token;
                    if (token == null) throw new SyncException("not_signed_in", "Sign in first");
                    var h = await RequestHandshakeAsync(token).ConfigureAwait(false);
                    runToken = h.Token;
                    await PushAllAsync(token, report, changed).ConfigureAwait(false);
                    if (!await ApplyHandshakeAsync(h).ConfigureAwait(false)) continue; // the schema could not be continued: from an empty one
                    report.Profile = h.Profile;
                    report.Reset |= h.Reset;
                    foreach (var table in h.Resnapshot)
                    {
                        await SnapshotAsync(token, table).ConfigureAwait(false);
                        report.Loaded.Add(table);
                        changed.Add(table);
                    }
                    while (true)
                    {
                        var page = await PullPageAsync(token, changed).ConfigureAwait(false);
                        report.Pulled += page.Changes.Count;
                        if (!page.More) break;
                    }
                    if (h.Verify != null && h.Verify.Count > 0) await VerifyAsync(token, h.Verify, changed).ConfigureAwait(false);
                    report.ChangedTables = changed.OrderBy(n => n, StringComparer.Ordinal).ToList();
                    return report;
                }
                catch (HandshakeRequiredException)
                {
                    // Again, from the handshake.
                }
            }
            throw new SyncException("handshake_loop", "The server asked for a new handshake again and again");
        }

        private async Task<JsonElement> CallAsync(string method, string path, object body, string? token)
        {
            TransportResponse res;
            try
            {
                res = await transport.RequestAsync(method, path, Json.Serialize(body), token).ConfigureAwait(false);
            }
            catch (Exception e)
            {
                throw new SyncException("offline", $"The server cannot be reached: {e.Message}", inner: e);
            }
            JsonElement json;
            try
            {
                using var doc = JsonDocument.Parse(string.IsNullOrEmpty(res.Body) ? "null" : res.Body);
                json = doc.RootElement.Clone();
            }
            catch (JsonException)
            {
                var text = res.Body.Length > 200 ? res.Body.Substring(0, 200) : res.Body;
                throw new SyncException("bad_response", $"HTTP {res.Status}: {text}", res.Status);
            }
            if (res.Status >= 200 && res.Status < 300) return json;
            string? Field(string name) =>
                json.ValueKind == JsonValueKind.Object && json.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            var code = Field("error");
            if (res.Status == 409 && code == "handshake_required") throw new HandshakeRequiredException();
            JsonElement? details = json.ValueKind == JsonValueKind.Object && json.TryGetProperty("details", out var d) ? d : (JsonElement?)null;
            throw new SyncException(code ?? "http_error", Field("message") ?? $"HTTP {res.Status}", res.Status, details);
        }

        private async Task<HandshakeResult> RequestHandshakeAsync(string token)
        {
            var state = await Tx(async tx => new
            {
                protocolVersion = ProtocolVersion,
                schema = await GetMeta<SchemaRef>(tx, Meta.Ref).ConfigureAwait(false),
                installationId = await GetMeta<string>(tx, Meta.InstallationId).ConfigureAwait(false),
                cursor = await GetMeta<long?>(tx, Meta.Cursor).ConfigureAwait(false),
                tables = await GetMeta<Dictionary<string, string>>(tx, Meta.Hashes).ConfigureAwait(false) ?? new Dictionary<string, string>(),
            }).ConfigureAwait(false);
            return Json.Required<HandshakeResult>(await CallAsync("POST", "/sync/v1/handshake", state, token).ConfigureAwait(false), "handshake");
        }

        /// <summary>Sends the batch in flight again, then the outbox, batch by batch.</summary>
        private async Task PushAllAsync(string token, SyncReport report, HashSet<string> changed)
        {
            while (true)
            {
                // Moving changes from the outbox to a batch is one local transaction.
                var batch = await Tx<(Sending?, IReadOnlyList<OutboxEntry>)>(async tx =>
                {
                    var sending = await GetMeta<Sending>(tx, Meta.Sending).ConfigureAwait(false);
                    if (sending != null) return (sending, await tx.OutboxAsync(new OutboxFilter { BatchId = sending.BatchId }).ConfigureAwait(false));
                    var schemaRef = await GetMeta<SchemaRef>(tx, Meta.Ref).ConfigureAwait(false);
                    if (schemaRef == null || await tx.OutboxCountAsync().ConfigureAwait(false) == 0) return (null, new List<OutboxEntry>());
                    var next = new Sending { BatchId = Guid.NewGuid().ToString("D"), Schema = schemaRef };
                    if (await tx.AssignBatchAsync(next.BatchId, batchSize).ConfigureAwait(false) == 0) return (null, new List<OutboxEntry>());
                    await SetMeta(tx, Meta.Sending, next).ConfigureAwait(false);
                    return (next, await tx.OutboxAsync(new OutboxFilter { BatchId = next.BatchId }).ConfigureAwait(false));
                }).ConfigureAwait(false);
                var (batchSending, entries) = batch;
                if (batchSending == null) return;
                if (entries.Count == 0)
                {
                    await Tx(tx => SetMeta<Sending?>(tx, Meta.Sending, null)).ConfigureAwait(false);
                    continue;
                }
                var json = await CallAsync("POST", "/sync/v1/push", new
                {
                    token = runToken,
                    batchId = batchSending.BatchId,
                    schema = batchSending.Schema,
                    clientTime = Wire.Iso(now()),
                    changes = entries.Select(e => e.Change).ToList(),
                }, token).ConfigureAwait(false);
                var results = json.ValueKind == JsonValueKind.Object && json.TryGetProperty("results", out var r) && r.ValueKind == JsonValueKind.Array
                    ? r.EnumerateArray().Select(PushChangeResult.Parse).ToList()
                    : null;
                if (results == null || results.Count != entries.Count) throw new SyncException("bad_response", "The push answer does not have one result per change");
                // One local transaction: the results, and the batch is done.
                await Tx(async tx =>
                {
                    await tx.DeleteOutboxAsync(entries.Select(e => e.Seq).ToList()).ConfigureAwait(false);
                    await SetMeta<Sending?>(tx, Meta.Sending, null).ConfigureAwait(false);
                    await StoreResultsAsync(tx, entries, results, report, changed).ConfigureAwait(false);
                }).ConfigureAwait(false);
                report.Pushed += entries.Count;
            }
        }

        private async Task StoreResultsAsync(IStoreTx tx, IReadOnlyList<OutboxEntry> entries, List<PushChangeResult> results, SyncReport report, HashSet<string> changed)
        {
            // The batch was made on the schema the device still has (it pushes before applying ops).
            for (var i = 0; i < results.Count; i++)
            {
                var r = results[i];
                var change = entries[i].Change;
                var t = schemaNow.Table(change.Table);
                var sentKey = change.KeySource();
                // The app changed which rows the table holds, or the server does.
                if (!(change is UpdateChange) || (r.HasRow && r.Row == null)) await ForgetRowStatesAsync(tx, new[] { change.Table }).ConfigureAwait(false);
                if (r.Status != "applied")
                {
                    report.Outcomes.Add(new ChangeOutcome
                    {
                        Table = change.Table,
                        Op = change.Op,
                        Key = t != null ? Rows.KeyOf(t, sentKey) : sentKey,
                        Status = r.Status,
                        Conflicts = r.Conflicts,
                        Reason = r.Reason,
                        Message = r.Message,
                    });
                }
                if (t == null) continue;
                var key = Rows.KeyOf(t, sentKey);
                if (r.Key != null)
                {
                    var final = key.With(r.Key);
                    await MoveKeyAsync(tx, t, key, final).ConfigureAwait(false);
                    key = final;
                }
                if (!r.HasRow) continue;
                changed.Add(t.Name);
                if (r.Row == null) await ForgetAsync(tx, t, key).ConfigureAwait(false);
                else await ReceiveAsync(tx, t, r.Row).ConfigureAwait(false);
            }
        }

        /// <summary>A row got its final key: the row, its unsent changes and the references to it move to it.</summary>
        private async Task MoveKeyAsync(IStoreTx tx, SchemaTable t, WireRow from, WireRow to)
        {
            var fromId = Rows.RowId(t, from);
            var toId = Rows.RowId(t, to);
            if (fromId == toId) return;
            if (await tx.GetRowAsync(t, from).ConfigureAwait(false) != null) await tx.ChangeKeyAsync(t, from, to).ConfigureAwait(false);
            foreach (var e in await tx.OutboxAsync(new OutboxFilter { Table = t.Name, RowId = fromId }).ConfigureAwait(false))
            {
                switch (e.Change)
                {
                    case InsertChange c:
                        await tx.UpdateOutboxAsync(e.Seq, toId, new InsertChange { Table = c.Table, Row = c.Row.With(to), ChangedAt = c.ChangedAt }).ConfigureAwait(false);
                        break;
                    case UpdateChange c:
                        await tx.UpdateOutboxAsync(e.Seq, toId, new UpdateChange { Table = c.Table, Key = new WireRow(to), Values = c.Values, Base = c.Base, ChangedAt = c.ChangedAt }).ConfigureAwait(false);
                        break;
                    case DeleteChange c:
                        await tx.UpdateOutboxAsync(e.Seq, toId, new DeleteChange { Table = c.Table, Key = new WireRow(to), Base = c.Base, ChangedAt = c.ChangedAt }).ConfigureAwait(false);
                        break;
                }
            }
            // References from other tables (single-column keys: the server assigns only those).
            if (t.PrimaryKey.Count != 1) return;
            var oldValue = from[t.PrimaryKey[0]];
            var newValue = to[t.PrimaryKey[0]];
            foreach (var other in schemaNow.Tables)
            {
                foreach (var fk in other.ForeignKeys ?? new List<SchemaForeignKey>())
                {
                    if (fk.RefTable != t.Name || fk.Columns.Count != 1 || fk.RefColumns[0] != t.PrimaryKey[0]) continue;
                    var column = fk.Columns[0];
                    await tx.ReplaceValueAsync(other, column, oldValue, newValue).ConfigureAwait(false);
                    foreach (var e in await tx.OutboxAsync(new OutboxFilter { Table = other.Name }).ConfigureAwait(false))
                    {
                        if (e.Change is InsertChange ins && ins.Row.TryGetValue(column, out var iv) && Wire.Same(iv, oldValue))
                        {
                            var row = new WireRow(ins.Row) { [column] = newValue };
                            await tx.UpdateOutboxAsync(e.Seq, e.RowId, new InsertChange { Table = ins.Table, Row = row, ChangedAt = ins.ChangedAt }).ConfigureAwait(false);
                        }
                        if (e.Change is UpdateChange upd && upd.Values.TryGetValue(column, out var uv) && Wire.Same(uv, oldValue))
                        {
                            var values = new WireRow(upd.Values) { [column] = newValue };
                            await tx.UpdateOutboxAsync(e.Seq, e.RowId, new UpdateChange { Table = upd.Table, Key = upd.Key, Values = values, Base = upd.Base, ChangedAt = upd.ChangedAt })
                                .ConfigureAwait(false);
                        }
                    }
                }
            }
        }

        /// <summary>
        /// Columns of a row with unsent local changes: they keep their local values when the server's
        /// row arrives. AllColumns: an insert or delete is unsent, the row stays as it is.
        /// </summary>
        private static async Task<(bool Any, bool WholeRow, HashSet<string> Columns)> PendingColumnsAsync(IStoreTx tx, SchemaTable t, string id)
        {
            var entries = await tx.OutboxAsync(new OutboxFilter { Table = t.Name, RowId = id }).ConfigureAwait(false);
            var columns = new HashSet<string>(StringComparer.Ordinal);
            if (entries.Count == 0) return (false, false, columns);
            foreach (var e in entries)
            {
                if (!(e.Change is UpdateChange u)) return (true, true, columns);
                foreach (var n in u.Values.Keys) columns.Add(n);
            }
            return (true, false, columns);
        }

        /// <summary>A row as the server has it: stored, except columns with unsent local changes.</summary>
        private static async Task ReceiveAsync(IStoreTx tx, SchemaTable t, WireRow row)
        {
            var pending = await PendingColumnsAsync(tx, t, Rows.RowId(t, row)).ConfigureAwait(false);
            if (pending.WholeRow) return;
            var keep = new WireRow(row);
            foreach (var n in pending.Columns) keep.Remove(n);
            await tx.PutRowAsync(t, keep).ConfigureAwait(false);
        }

        /// <summary>The server says the device must not hold the row (unless it has unsent changes of it).</summary>
        private static async Task ForgetAsync(IStoreTx tx, SchemaTable t, WireRow key)
        {
            if (!(await PendingColumnsAsync(tx, t, Rows.RowId(t, key)).ConfigureAwait(false)).Any) await tx.DeleteRowAsync(t, key).ConfigureAwait(false);
        }

        /// <summary>
        /// The handshake's local transaction: ops, schema, installation, cursor, hashes. False when the
        /// device's schema could not be continued: it is empty now, and the run starts again.
        /// </summary>
        private async Task<bool> ApplyHandshakeAsync(HandshakeResult h)
        {
            try
            {
                await Tx(async tx =>
                {
                    // The app may have written while the outbox was sent: those changes go first.
                    if (await tx.OutboxCountAsync().ConfigureAwait(false) > 0) throw new HandshakeRequiredException();
                    var schema = schemaNow;
                    if (h.Reset)
                    {
                        await tx.DropTablesAsync(schema.Tables).ConfigureAwait(false);
                        schema = new DeviceSchema();
                    }
                    foreach (var op in h.Ops)
                    {
                        var after = SchemaOps.Apply(schema, new[] { op });
                        await tx.ApplyOpAsync(op, schema, after).ConfigureAwait(false);
                        schema = after;
                    }
                    await SetMeta(tx, Meta.Schema, schema).ConfigureAwait(false);
                    await SetMeta(tx, Meta.Ref, h.Profile != null ? new SchemaRef { ProfileId = h.Profile.Id, Version = h.Profile.Version } : null).ConfigureAwait(false);
                    await SetMeta(tx, Meta.InstallationId, h.InstallationId).ConfigureAwait(false);
                    await SetMeta(tx, Meta.Cursor, h.Cursor).ConfigureAwait(false);
                    await SetMeta(tx, Meta.PendingHashes, h.Tables).ConfigureAwait(false);
                    var complete = h.Tables.Where(kv => !h.Resnapshot.Contains(kv.Key)).ToDictionary(kv => kv.Key, kv => kv.Value);
                    await SetMeta(tx, Meta.Hashes, complete).ConfigureAwait(false);
                    await ForgetRowStatesAsync(tx, h.Reset || h.Ops.Count > 0 ? null : h.Resnapshot).ConfigureAwait(false);
                    var changedSchema = Json.Serialize(schema) != Json.Serialize(schemaNow);
                    schemaNow = schema;
                    if (changedSchema) Emit(new SchemaChangedEvent(schema));
                }).ConfigureAwait(false);
                return true;
            }
            catch (HandshakeRequiredException)
            {
                throw;
            }
            catch
            {
                // An op that does not fit: start from an empty schema (the outbox is empty).
                await Tx(ForgetDataAsync).ConfigureAwait(false);
                return false;
            }
        }

        /// <summary>Drops the synchronized tables and forgets the sync state (not the account, not the outbox).</summary>
        private async Task ForgetDataAsync(IStoreTx tx)
        {
            await tx.DropTablesAsync(schemaNow.Tables).ConfigureAwait(false);
            foreach (var key in new[] { Meta.Schema, Meta.Ref, Meta.InstallationId, Meta.Cursor, Meta.Hashes, Meta.PendingHashes, Meta.RowStates })
                await tx.SetMetaAsync(key, null).ConfigureAwait(false);
            schemaNow = new DeviceSchema();
            Emit(new SchemaChangedEvent(schemaNow));
        }

        /// <summary>Loads a table completely, removes the rows it did not get (unless changed locally), then keeps its hash.</summary>
        private async Task SnapshotAsync(string token, string table)
        {
            var t = schemaNow.Table(table) ?? throw new SyncException("bad_response", $"The server lists {table} to load, but the device has no such table");
            var seen = new HashSet<string>(StringComparer.Ordinal);
            string? after = null;
            while (true)
            {
                var page = Json.Required<SnapshotResult>(
                    await CallAsync("POST", "/sync/v1/snapshot", new { token = runToken, table, after, limit = pageSize }, token).ConfigureAwait(false), "snapshot");
                var last = page.Next == null;
                await Tx(async tx =>
                {
                    foreach (var row in page.Rows)
                    {
                        await ReceiveAsync(tx, t, row).ConfigureAwait(false);
                        seen.Add(Rows.RowId(t, row));
                    }
                    if (!last) return;
                    foreach (var key in await tx.KeysAsync(t).ConfigureAwait(false))
                        if (!seen.Contains(Rows.RowId(t, key))) await ForgetAsync(tx, t, key).ConfigureAwait(false);
                    var pending = await GetMeta<Dictionary<string, string>>(tx, Meta.PendingHashes).ConfigureAwait(false) ?? new Dictionary<string, string>();
                    var hashes = await GetMeta<Dictionary<string, string>>(tx, Meta.Hashes).ConfigureAwait(false) ?? new Dictionary<string, string>();
                    if (pending.TryGetValue(table, out var hash))
                    {
                        hashes[table] = hash;
                        await SetMeta(tx, Meta.Hashes, hashes).ConfigureAwait(false);
                    }
                }).ConfigureAwait(false);
                if (last) return;
                after = page.Next;
            }
        }

        /// <summary>One page of changes, stored with its cursor.</summary>
        private async Task<PullResult> PullPageAsync(string token, HashSet<string> changed)
        {
            var cursor = await Tx(tx => GetMeta<long?>(tx, Meta.Cursor)).ConfigureAwait(false);
            var page = Json.Required<PullResult>(
                await CallAsync("POST", "/sync/v1/pull", new { token = runToken, cursor = cursor ?? 0, limit = pageSize }, token).ConfigureAwait(false), "pull");
            await Tx(async tx =>
            {
                var known = await RowStatesAsync(tx).ConfigureAwait(false);
                var stale = new HashSet<string>(StringComparer.Ordinal);
                foreach (var change in page.Changes)
                {
                    var t = schemaNow.Table(change.Table);
                    if (t == null) continue;
                    changed.Add(t.Name);
                    // A row comes or goes: the table's state is no longer known.
                    var source = change.Op == "upsert" ? change.Row : change.Key;
                    if (source != null && known.ContainsKey(t.Name) && !stale.Contains(t.Name))
                    {
                        var held = await tx.GetRowAsync(t, Rows.KeyOf(t, source)).ConfigureAwait(false) != null;
                        if (held != (change.Op == "upsert")) stale.Add(t.Name);
                    }
                    if (change.Op == "upsert" && change.Row != null) await ReceiveAsync(tx, t, change.Row).ConfigureAwait(false);
                    else if (change.Op == "delete" && change.Key != null) await ForgetAsync(tx, t, Rows.KeyOf(t, change.Key)).ConfigureAwait(false);
                }
                await ForgetRowStatesAsync(tx, stale).ConfigureAwait(false);
                await SetMeta(tx, Meta.Cursor, page.Cursor).ConfigureAwait(false);
            }).ConfigureAwait(false);
            return page;
        }

        private static async Task<Dictionary<string, string>> RowStatesAsync(IStoreTx tx) =>
            await GetMeta<Dictionary<string, string>>(tx, Meta.RowStates).ConfigureAwait(false) ?? new Dictionary<string, string>();

        /// <summary>Forgets which rows tables hold (null: all of them), so the next check gets their keys.</summary>
        private static async Task ForgetRowStatesAsync(IStoreTx tx, IEnumerable<string>? tables)
        {
            if (tables == null)
            {
                await tx.SetMetaAsync(Meta.RowStates, null).ConfigureAwait(false);
                return;
            }
            var states = await RowStatesAsync(tx).ConfigureAwait(false);
            if (tables.Count(states.Remove) > 0) await SetMeta(tx, Meta.RowStates, states).ConfigureAwait(false);
        }

        /// <summary>Corrects tables whose rows depend on more than the row itself: pulls do not tell of those.</summary>
        private async Task VerifyAsync(string token, List<string> tables, HashSet<string> changed)
        {
            var states = await Tx(RowStatesAsync).ConfigureAwait(false);
            // null must be sent: the state is not known.
            var body = new { token = runToken, tables = tables.ToDictionary(t => t, t => states.TryGetValue(t, out var s) ? s : null) };
            var res = Json.Required<CheckRowsResult>(await CallAsync("POST", "/sync/v1/check", body, token).ConfigureAwait(false), "check");
            foreach (var table in res.Changed) await CorrectRowsAsync(token, table, changed).ConfigureAwait(false);
        }

        /// <summary>Gets the keys of all rows the table must hold, removes the other rows and loads the missing ones.</summary>
        private async Task CorrectRowsAsync(string token, string table, HashSet<string> changed)
        {
            var t = schemaNow.Table(table) ?? throw new SyncException("bad_response", $"The server lists {table} to check, but the device has no such table");
            var pages = new List<(string? After, List<string> Ids)>();
            string? state = null;
            string? after = null;
            do
            {
                var res = Json.Required<KeysResult>(
                    await CallAsync("POST", "/sync/v1/keys", new { token = runToken, table, after, state, limit = pageSize }, token).ConfigureAwait(false), "keys");
                pages.AddRange(res.Pages.Select(p => (p.After, p.RowIds().ToList())));
                state = res.State;
                after = res.Next;
            }
            while (after != null);
            var wanted = new HashSet<string>(pages.SelectMany(p => p.Ids), StringComparer.Ordinal);

            // Keeps the state if the table holds exactly the wanted rows (unsent changes may prevent it).
            async Task SettleAsync(IStoreTx tx, HashSet<string> held)
            {
                if (!held.SetEquals(wanted)) return;
                var states = await RowStatesAsync(tx).ConfigureAwait(false);
                states[table] = state!;
                await SetMeta(tx, Meta.RowStates, states).ConfigureAwait(false);
            }

            var load = await Tx(async tx =>
            {
                await ForgetRowStatesAsync(tx, new[] { table }).ConfigureAwait(false);
                var held = new HashSet<string>(StringComparer.Ordinal);
                foreach (var key in await tx.KeysAsync(t).ConfigureAwait(false))
                {
                    var id = Rows.RowId(t, key);
                    if (wanted.Contains(id) || (await PendingColumnsAsync(tx, t, id).ConfigureAwait(false)).Any)
                    {
                        held.Add(id);
                        continue;
                    }
                    await tx.DeleteRowAsync(t, key).ConfigureAwait(false);
                    changed.Add(table);
                }
                // Rows deleted here and not sent yet are missing on purpose.
                var deleted = (await tx.OutboxAsync(new OutboxFilter { Table = table }).ConfigureAwait(false)).Where(e => e.Change is DeleteChange).Select(e => e.RowId);
                var here = new HashSet<string>(held.Concat(deleted), StringComparer.Ordinal);
                var missing = pages.Where(p => p.Ids.Any(id => !here.Contains(id))).Select(p => p.After).ToList();
                if (missing.Count == 0) await SettleAsync(tx, held).ConfigureAwait(false);
                return missing;
            }).ConfigureAwait(false);
            if (load.Count == 0) return;
            changed.Add(table);
            for (var i = 0; i < load.Count; i++)
            {
                var last = i == load.Count - 1;
                var page = Json.Required<SnapshotResult>(
                    await CallAsync("POST", "/sync/v1/snapshot", new { token = runToken, table, after = load[i], limit = pageSize }, token).ConfigureAwait(false), "snapshot");
                await Tx(async tx =>
                {
                    foreach (var row in page.Rows) await ReceiveAsync(tx, t, row).ConfigureAwait(false);
                    if (last) await SettleAsync(tx, new HashSet<string>((await tx.KeysAsync(t).ConfigureAwait(false)).Select(k => Rows.RowId(t, k)), StringComparer.Ordinal)).ConfigureAwait(false);
                }).ConfigureAwait(false);
            }
        }
    }
}
