using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Data.Sqlite;
using Xunit;

namespace SyncLink.Client.Tests
{
    /// <summary>
    /// The real server (apps/server/dist, built by <c>npm run build</c>) on free ports with a fresh
    /// SQLite sample database (samples/sample.sql), tracking, a published profile "Field service"
    /// and the user anna (region 1). The same world as the server's own client tests (sync-world.ts).
    /// </summary>
    internal sealed class ServerWorld : IDisposable
    {
        public const string Oven = "6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11";

        private readonly Process server;
        private readonly StringBuilder log = new StringBuilder();
        private readonly HttpClient http = new HttpClient(new HttpClientHandler { UseCookies = false }) { Timeout = TimeSpan.FromSeconds(30) };
        private readonly string dir;
        private readonly string adminUrl;
        private string cookie = "";

        public string SyncUrl { get; }
        public string DbFile { get; }
        public string ProfileId { get; private set; } = "";

        private ServerWorld(string dir, string dbFile, int adminPort, int syncPort, Process server)
        {
            this.dir = dir;
            DbFile = dbFile;
            adminUrl = $"http://127.0.0.1:{adminPort}";
            SyncUrl = $"http://127.0.0.1:{syncPort}";
            this.server = server;
        }

        private static readonly Lazy<string> Root = new Lazy<string>(() =>
        {
            for (var d = new DirectoryInfo(AppContext.BaseDirectory); d != null; d = d.Parent)
                if (File.Exists(Path.Combine(d.FullName, "samples", "sample.sql")) && Directory.Exists(Path.Combine(d.FullName, "apps", "server"))) return d.FullName;
            throw new InvalidOperationException("The sync-link repository is not above " + AppContext.BaseDirectory);
        });

        public static async Task<ServerWorld> StartAsync()
        {
            var root = Root.Value;
            var index = Path.Combine(root, "apps", "server", "dist", "index.js");
            if (!File.Exists(index)) throw new InvalidOperationException($"{index} is missing: run `npm run build` first (npm run test:dotnet does)");

            var dir = Path.Combine(Path.GetTempPath(), "sl-dotnet-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            var dbFile = Path.Combine(dir, "sample.db");
            using (var c = new SqliteConnection($"Data Source={dbFile};Pooling=False"))
            {
                c.Open();
                using var cmd = c.CreateCommand();
                cmd.CommandText = File.ReadAllText(Path.Combine(root, "samples", "sample.sql"));
                cmd.ExecuteNonQuery();
            }

            var adminPort = FreePort();
            var syncPort = FreePort();
            var start = new ProcessStartInfo("node", $"\"{index}\"")
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                WorkingDirectory = dir,
            };
            start.Environment["DB_TYPE"] = "sqlite";
            start.Environment["DB_FILE"] = dbFile;
            start.Environment["DATA_DIR"] = Path.Combine(dir, "data");
            start.Environment["ADMIN_PORT"] = adminPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
            start.Environment["SYNC_PORT"] = syncPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
            start.Environment["LIVE_POLL_SECONDS"] = "0.1";
            var process = Process.Start(start) ?? throw new InvalidOperationException("node did not start");
            var world = new ServerWorld(dir, dbFile, adminPort, syncPort, process);
            process.OutputDataReceived += (_, e) => world.Log(e.Data);
            process.ErrorDataReceived += (_, e) => world.Log(e.Data);
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            try
            {
                await world.WaitUntilUpAsync().ConfigureAwait(false);
                await world.SetUpAsync().ConfigureAwait(false);
                return world;
            }
            catch
            {
                world.Dispose();
                throw;
            }
        }

        private void Log(string? line)
        {
            if (line == null) return;
            lock (log) log.AppendLine(line);
        }

        public string ServerLog
        {
            get
            {
                lock (log) return log.ToString();
            }
        }

        private static int FreePort()
        {
            var l = new TcpListener(IPAddress.Loopback, 0);
            l.Start();
            var port = ((IPEndPoint)l.LocalEndpoint).Port;
            l.Stop();
            return port;
        }

        private async Task WaitUntilUpAsync()
        {
            var until = DateTime.UtcNow.AddSeconds(30);
            while (true)
            {
                if (server.HasExited) throw new InvalidOperationException("The server stopped:\n" + ServerLog);
                try
                {
                    using var res = await http.GetAsync(adminUrl + "/api/health").ConfigureAwait(false);
                    using var sync = await http.GetAsync(SyncUrl + "/sync/health").ConfigureAwait(false);
                    if (res.IsSuccessStatusCode && sync.IsSuccessStatusCode) return;
                }
                catch (HttpRequestException)
                {
                }
                if (DateTime.UtcNow > until) throw new TimeoutException("The server did not start:\n" + ServerLog);
                await Task.Delay(100).ConfigureAwait(false);
            }
        }

        // --- the admin API ----------------------------------------------------------------------------

        public async Task<(int Status, JsonElement Body)> AdminAsync(string method, string path, object? body = null)
        {
            using var req = new HttpRequestMessage(new HttpMethod(method), adminUrl + path);
            req.Headers.Add("x-sync-link-client", "1");
            if (cookie != "") req.Headers.Add("cookie", cookie);
            if (body != null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
            using var res = await http.SendAsync(req).ConfigureAwait(false);
            if (res.Headers.TryGetValues("set-cookie", out var set)) cookie = set.First().Split(';')[0];
            var text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
            using var doc = JsonDocument.Parse(text == "" ? "null" : text);
            return ((int)res.StatusCode, doc.RootElement.Clone());
        }

        private async Task<JsonElement> OkAsync(string method, string path, object? body = null)
        {
            var (status, json) = await AdminAsync(method, path, body).ConfigureAwait(false);
            if (status >= 300) throw new InvalidOperationException($"{method} {path}: {status} {json.GetRawText()}");
            return json;
        }

        public static Dictionary<string, object?> Col(string name, string? clientName = null, string mode = "inherit") => new Dictionary<string, object?>
        {
            ["name"] = name,
            ["clientName"] = clientName ?? name,
            ["mode"] = mode,
            ["conflictPolicy"] = null,
        };

        public static Dictionary<string, object?> Table(string name, IEnumerable<Dictionary<string, object?>> columns, string direction = "twoWay", string filter = "", string? clientName = null, string policy = "serverWins") =>
            new Dictionary<string, object?>
            {
                ["schema"] = null,
                ["name"] = name,
                ["clientName"] = clientName ?? name,
                ["direction"] = direction,
                ["conflictPolicy"] = policy,
                ["filter"] = filter,
                ["columns"] = columns.ToList(),
                ["insertDefaults"] = new Dictionary<string, object?>(),
            };

        public static readonly Dictionary<string, object?> Regions = Table("regions", new[] { Col("id"), Col("name") }, "serverToClient");
        public static readonly Dictionary<string, object?> Customers = Table("customers",
            new[] { Col("id"), Col("name"), Col("region_id"), Col("email"), Col("phone", mode: "clientOwned"), Col("created_at") }, filter: "region_id = {{user.region_id}}");
        public static Dictionary<string, object?> WorkOrders(string clientName = "work_orders", string notes = "note") => Table("work_orders",
            new[] { Col("id"), Col("customer_id"), Col("technician_id"), Col("scheduled_on"), Col("status"), Col("notes", notes), Col("updated_at") },
            filter: "customer_id IN (SELECT id FROM customers WHERE region_id = {{user.region_id}})", clientName: clientName);
        public static readonly Dictionary<string, object?> Products = Table("products", new[] { Col("sku"), Col("name"), Col("price"), Col("stock"), Col("picture") }, "serverToClient");
        public static readonly Dictionary<string, object?> Lines = Table("work_order_lines",
            new[] { Col("work_order_id"), Col("line_no"), Col("sku"), Col("quantity"), Col("unit_price") }, "clientToServer");

        private async Task SetUpAsync()
        {
            await OkAsync("POST", "/api/auth/setup", new { username = "admin", password = "password123" }).ConfigureAwait(false);
            await OkAsync("PUT", "/api/variables", new[] { new { name = "region_id", type = "number" } }).ConfigureAwait(false);
            var tracked = new[] { "regions", "customers", "work_orders", "products" }.Select(n => new { schema = (string?)null, name = n }).ToList();
            await OkAsync("POST", "/api/tracking/install", new { tables = tracked }).ConfigureAwait(false);
            ProfileId = (await OkAsync("POST", "/api/profiles", new { name = "Field service" }).ConfigureAwait(false)).GetProperty("id").GetString()!;
            await PublishAsync(Regions, Customers, WorkOrders(), Products, Lines).ConfigureAwait(false);
            await OkAsync("POST", "/api/users", new { username = "anna", displayName = "Anna Berg", password = "password123", variables = new { region_id = 1 }, profileId = ProfileId }).ConfigureAwait(false);
        }

        /// <summary>Publishes a new version of the profile with these tables; returns its version.</summary>
        public async Task<int> PublishAsync(params Dictionary<string, object?>[] tables)
        {
            await OkAsync("PUT", $"/api/profiles/{ProfileId}", new { name = "Field service", description = "", tables }).ConfigureAwait(false);
            return (await OkAsync("POST", $"/api/profiles/{ProfileId}/publish", new { }).ConfigureAwait(false)).GetProperty("version").GetInt32();
        }

        // --- the database as another application uses it ----------------------------------------------

        private SqliteConnection Other()
        {
            var c = new SqliteConnection($"Data Source={DbFile};Pooling=False");
            c.Open();
            return c;
        }

        public void Exec(string sql)
        {
            using var c = Other();
            using var cmd = c.CreateCommand();
            cmd.CommandText = sql;
            cmd.ExecuteNonQuery();
        }

        public object? Scalar(string sql, params object[] args)
        {
            using var c = Other();
            using var cmd = c.CreateCommand();
            cmd.CommandText = sql;
            for (var i = 0; i < args.Length; i++) cmd.Parameters.AddWithValue("@p" + i, args[i]);
            var v = cmd.ExecuteScalar();
            return v is DBNull ? null : v;
        }

        /// <summary>The source table and column of a table and column as the device names them.</summary>
        private static string Source(string name) => name == "orders" ? "work_orders" : name;
        private static string SourceColumn(string name) => name == "note" || name == "remarks" ? "notes" : name;

        private static string Filter(string table) =>
            table == "customers" ? " WHERE region_id = 1"
            : table == "work_orders" ? " WHERE customer_id IN (SELECT id FROM customers WHERE region_id = 1)"
            : "";

        /// <summary>The client holds exactly the rows (and values) the database has for anna.</summary>
        public async Task ExpectInSyncAsync(SyncClient client)
        {
            foreach (var t in client.Schema.Tables.Where(t => t.Direction != SyncDirection.ClientToServer))
            {
                var columns = t.Columns.Where(c => t.PrimaryKey.Contains(c.Name) || c.Direction != SyncDirection.ClientToServer).ToList();
                var expected = new List<WireRow>();
                using (var c = Other())
                using (var cmd = c.CreateCommand())
                {
                    var source = Source(t.Name);
                    cmd.CommandText = $"SELECT {string.Join(", ", columns.Select(x => "\"" + SourceColumn(x.Name) + "\""))} FROM \"{source}\"{Filter(source)}";
                    using var r = cmd.ExecuteReader();
                    while (r.Read())
                    {
                        var row = new WireRow();
                        for (var i = 0; i < columns.Count; i++) row[columns[i].Name] = Wire.FromDb(columns[i].Type, r.IsDBNull(i) ? null : r.GetValue(i));
                        expected.Add(row);
                    }
                }
                var actual = (await client.RowsAsync(t.Name).ConfigureAwait(false)).Select(r =>
                {
                    var row = new WireRow();
                    foreach (var col in columns) row[col.Name] = r.TryGetValue(col.Name, out var v) ? v : null;
                    return row;
                }).ToList();
                Assert.Equal(Sorted(t, expected), Sorted(t, actual));
            }
        }

        private static string Sorted(SchemaTable t, List<WireRow> rows)
        {
            rows.Sort((a, b) => Rows.CompareIds(Rows.RowId(t, a), Rows.RowId(t, b)));
            return t.Name + ": " + Json.Serialize(rows);
        }

        public void Dispose()
        {
            http.Dispose();
            try
            {
                if (!server.HasExited)
                {
                    server.Kill();
                    server.WaitForExit(10000);
                }
            }
            catch (InvalidOperationException)
            {
            }
            server.Dispose();
            for (var attempt = 0; attempt < 20 && Directory.Exists(dir); attempt++)
            {
                try
                {
                    Directory.Delete(dir, recursive: true);
                }
                catch (IOException)
                {
                    Thread.Sleep(100);
                }
                catch (UnauthorizedAccessException)
                {
                    Thread.Sleep(100);
                }
            }
        }
    }

    /// <summary>The sync port over HTTP; <see cref="Fail"/> loses a request before or after the server handled it.</summary>
    internal sealed class FlakyTransport : ISyncTransport
    {
        private readonly ISyncTransport inner;
        private readonly List<(string Path, bool AfterServer, int Skip)> failures = new List<(string, bool, int)>();
        private readonly List<(string Path, Func<Task> Run)> hooks = new List<(string, Func<Task>)>();
        private readonly List<string> calls = new List<string>();

        public FlakyTransport(string syncUrl) => inner = new HttpTransport(syncUrl);

        public IReadOnlyList<string> Calls
        {
            get
            {
                lock (calls) return calls.ToList();
            }
        }

        /// <summary>The <paramref name="skip"/>+1th request to <paramref name="path"/> from now is lost.</summary>
        public void Fail(string path, bool afterServer, int skip = 0)
        {
            lock (failures) failures.Add((path, afterServer, skip));
        }

        /// <summary>Runs <paramref name="run"/> before the next request to <paramref name="path"/> is sent.</summary>
        public void Before(string path, Func<Task> run)
        {
            lock (hooks) hooks.Add((path, run));
        }

        public async Task<TransportResponse> RequestAsync(string method, string path, string? jsonBody, string? token, CancellationToken cancellationToken = default)
        {
            lock (calls) calls.Add(path);
            Func<Task>? hook = null;
            lock (hooks)
            {
                var h = hooks.FindIndex(x => x.Path == path);
                if (h >= 0)
                {
                    hook = hooks[h].Run;
                    hooks.RemoveAt(h);
                }
            }
            if (hook != null) await hook().ConfigureAwait(false);
            bool? lost = null;
            lock (failures)
            {
                var i = failures.FindIndex(f => f.Path == path);
                if (i >= 0)
                {
                    var f = failures[i];
                    if (f.Skip == 0)
                    {
                        failures.RemoveAt(i);
                        lost = f.AfterServer;
                    }
                    else
                    {
                        failures[i] = (f.Path, f.AfterServer, f.Skip - 1);
                    }
                }
            }
            if (lost == false) throw new HttpRequestException("connection reset");
            var res = await inner.RequestAsync(method, path, jsonBody, token, cancellationToken).ConfigureAwait(false);
            if (lost == true) throw new HttpRequestException("connection reset");
            return res;
        }
    }
}
