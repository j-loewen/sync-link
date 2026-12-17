using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using SyncLink.Client.Data;
using Xunit;

namespace SyncLink.Client.Tests
{
    /// <summary>
    /// The .NET client against the real server (node apps/server/dist), over a network that can
    /// fail: the same cases as apps/server/test/client-e2e.test.ts, with every store.
    /// </summary>
    public class EndToEndTests
    {
        public static IEnumerable<object[]> Stores() => TestStores.Names();

        private sealed class Device
        {
            public ServerWorld World = null!;
            public SyncClient Client = null!;
            public FlakyTransport Net = null!;
            public IClientStore Store = null!;

            public async Task DisposeAsync()
            {
                if (Client != null) await Client.CloseAsync();
                World?.Dispose();
            }
        }

        private static async Task<Device> DeviceAsync(string store, int pageSize = 500, int batchSize = 100)
        {
            var d = new Device { World = await ServerWorld.StartAsync() };
            try
            {
                d.Net = new FlakyTransport(d.World.SyncUrl);
                d.Store = TestStores.Make(store);
                d.Client = await SyncClient.OpenAsync(new SyncClientOptions
                {
                    Store = d.Store,
                    Transport = d.Net,
                    DeviceName = "Test tablet",
                    Platform = "test",
                    PageSize = pageSize,
                    BatchSize = batchSize,
                });
                await d.Client.LoginAsync("anna", "password123");
                return d;
            }
            catch
            {
                await d.DisposeAsync();
                throw;
            }
        }

        private static async Task Run(string store, Func<Device, Task> test, int pageSize = 500, int batchSize = 100)
        {
            var d = await DeviceAsync(store, pageSize, batchSize);
            try
            {
                await test(d);
            }
            catch (Exception e)
            {
                throw new Exception(e.Message + "\n--- server log ---\n" + d.World.ServerLog, e);
            }
            finally
            {
                await d.DisposeAsync();
            }
        }

        /// <summary>A table as the app names it in SQL.</summary>
        private static string Name(IClientStore store, string table) => store is SqlServer.SqlServerStore s ? $"[{s.Schema}].[{table}]" : table;

        /// <summary>A query of the app on the store's connection.</summary>
        private static Task<object?> SqlAsync(IClientStore store, string sql) => ((DbStore)store).UseConnectionAsync<object?>(async c =>
        {
            using var cmd = c.CreateCommand();
            cmd.CommandText = sql;
            return await cmd.ExecuteScalarAsync();
        });

        [Theory]
        [MemberData(nameof(Stores))]
        public Task LoadsItsTablesAndFollowsTheDatabase(string store) => Run(store, async d =>
        {
            var report = await d.Client.SyncAsync();
            Assert.Equal(new[] { "regions", "customers", "work_orders", "products" }, report.Loaded);
            Assert.Equal(new[] { "regions", "customers", "work_orders", "products", "work_order_lines" }, d.Client.Schema.Tables.Select(t => t.Name));
            var fk = d.Client.Schema.Table("work_orders")!.ForeignKeys!.Single();
            Assert.Equal(("customer_id", "customers", "id"), (fk.Columns.Single(), fk.RefTable, fk.RefColumns.Single()));
            await d.World.ExpectInSyncAsync(d.Client);
            if (d.Store is DbStore)
            {
                // Ordinary tables the app can read with SQL.
                Assert.Equal("Bakery Miller", await SqlAsync(d.Store, $"SELECT name FROM {Name(d.Store, "customers")} WHERE id = 1"));
                Assert.Equal(2L, Convert.ToInt64(await SqlAsync(d.Store, $"SELECT count(*) FROM {Name(d.Store, "customers")}")));
            }

            // Another application writes; a customer moves to another region (leaves the device's rows).
            d.World.Exec(@"UPDATE customers SET email = 'new@bakery.example' WHERE id = 1;
                INSERT INTO customers (name, region_id) VALUES ('Corner Shop', 1);
                UPDATE customers SET region_id = 2 WHERE id = 2;
                UPDATE products SET price = '19.99', stock = 3 WHERE sku = 'FLT-100';");
            var next = await d.Client.SyncAsync();
            Assert.Empty(next.Loaded);
            Assert.True(next.Pulled > 0);
            Assert.Contains("customers", next.ChangedTables);
            await d.World.ExpectInSyncAsync(d.Client);
            Assert.Null(await d.Client.GetAsync("customers", new { id = 2 }));
            var filter = await d.Client.GetAsync("products", new { sku = "FLT-100" });
            Assert.Equal(19.99m, filter!.Get<decimal>("price"));
            Assert.Equal(3, filter.Get<int>("stock"));
        }, pageSize: 2);

        [Theory]
        [MemberData(nameof(Stores))]
        public Task SendsOfflineEditsAndRowsAndReferencesGetTheirFinalKeys(string store) => Run(store, async d =>
        {
            await d.Client.SyncAsync();
            var customer = await d.Client.InsertAsync("customers", new { name = "Fresh", region_id = 1, email = "f@example.com", phone = "555" });
            Assert.Equal(-1L, customer["id"]);
            var id = Guid.Parse("11111111-2222-4333-8444-555555555555");
            // .NET values: Guid, DateTime, decimal.
            await d.Client.InsertAsync("work_orders", new { id, customer_id = -1, technician_id = (int?)null, scheduled_on = new DateTime(2026, 12, 20), status = "open", note = "New", updated_at = new DateTime(2026, 12, 15, 8, 0, 0) });
            await d.Client.InsertAsync("work_order_lines", new { work_order_id = id, line_no = 1, sku = "FLT-100", quantity = 2, unit_price = 12.5m });
            await d.Client.UpdateAsync("customers", new { id = 1 }, new { name = "Bakery M." });
            await d.Client.DeleteAsync("work_orders", new { id = ServerWorld.Oven });
            Assert.Equal(5, await d.Client.PendingChangesAsync());

            // The connection breaks after the first batch: the customer has its key, the order refers to it.
            d.Net.Fail("/sync/v1/push", afterServer: false, skip: 1);
            var err = await Assert.ThrowsAsync<SyncException>(() => d.Client.SyncAsync());
            Assert.Equal("offline", err.Code);
            Assert.True(err.Temporary);
            Assert.Null(await d.Client.GetAsync("customers", new { id = -1 }));
            Assert.Equal("555", (await d.Client.GetAsync("customers", new { id = 4 }))!["phone"]);
            Assert.Equal(4L, (await d.Client.GetAsync("work_orders", new { id }))!["customer_id"]);
            Assert.Equal(4, await d.Client.PendingChangesAsync());

            var report = await d.Client.SyncAsync();
            Assert.Equal(4, report.Pushed);
            Assert.Empty(report.Outcomes);
            Assert.Equal(0, await d.Client.PendingChangesAsync());
            Assert.Equal("Fresh", d.World.Scalar("SELECT name FROM customers WHERE id = 4"));
            Assert.Equal(4L, d.World.Scalar("SELECT customer_id FROM work_orders WHERE id = @p0", id.ToString()));
            Assert.Equal("2026-12-20", d.World.Scalar("SELECT scheduled_on FROM work_orders WHERE id = @p0", id.ToString()));
            Assert.Equal(2.0, d.World.Scalar("SELECT quantity FROM work_order_lines WHERE work_order_id = @p0", id.ToString()));
            Assert.Equal(0L, d.World.Scalar("SELECT count(*) FROM work_orders WHERE id = @p0", ServerWorld.Oven));
            await d.World.ExpectInSyncAsync(d.Client);

            // The next temporary key is new: the server remembers -1.
            Assert.Equal(-2L, (await d.Client.InsertAsync("customers", new Dictionary<string, object?> { ["name"] = "Second", ["region_id"] = 1 }))["id"]);
            await d.Client.SyncAsync();
            Assert.Equal(5L, d.World.Scalar("SELECT id FROM customers WHERE name = 'Second'"));
        }, batchSize: 1);

        [Theory]
        [MemberData(nameof(Stores))]
        public Task AppliesABatchOnceWhenItsResponseIsLostAndContinuesInterruptedLoads(string store) => Run(store, async d =>
        {
            d.Net.Fail("/sync/v1/snapshot", afterServer: true, skip: 2);
            await Assert.ThrowsAsync<SyncException>(() => d.Client.SyncAsync());
            await d.Client.SyncAsync();
            await d.World.ExpectInSyncAsync(d.Client);

            await d.Client.InsertAsync("customers", new { name = "Once", region_id = 1 });
            await d.Client.UpdateAsync("customers", new { id = 1 }, new { email = "twice@example.com" });
            d.Net.Fail("/sync/v1/push", afterServer: true);
            Assert.Equal("offline", (await Assert.ThrowsAsync<SyncException>(() => d.Client.SyncAsync())).Code);
            Assert.Equal(1L, d.World.Scalar("SELECT count(*) FROM customers WHERE name = 'Once'"));
            Assert.Equal(2, await d.Client.PendingChangesAsync());

            d.World.Exec("UPDATE regions SET name = 'North' WHERE id = 1; UPDATE customers SET phone = '1' WHERE id = 1;");
            d.Net.Fail("/sync/v1/pull", afterServer: true);
            Assert.Equal("offline", (await Assert.ThrowsAsync<SyncException>(() => d.Client.SyncAsync())).Code);
            Assert.Equal(0, await d.Client.PendingChangesAsync());
            await d.Client.SyncAsync();
            Assert.Equal(1L, d.World.Scalar("SELECT count(*) FROM customers WHERE name = 'Once'"));
            await d.World.ExpectInSyncAsync(d.Client);
        }, pageSize: 1);

        private static string Order(int n) => $"d00d0000-0000-4000-8000-{n:D12}";

        [Theory]
        [MemberData(nameof(Stores))]
        public Task FollowsFiltersThatDependOnOtherTablesThroughInterruptions(string store) => Run(store, async d =>
        {
            for (var i = 0; i < 6; i++) d.World.Exec($"INSERT INTO work_orders (id, customer_id, status) VALUES ('{Order(i)}', 3, 'open')");
            await d.Client.SyncAsync();
            await d.World.ExpectInSyncAsync(d.Client);
            int KeyRequests() => d.Net.Calls.Count(c => c == "/sync/v1/keys");
            var before = KeyRequests();
            Assert.Empty((await d.Client.SyncAsync()).ChangedTables);
            Assert.Equal(before, KeyRequests());

            // The orders stay as they are, their customers change region.
            d.World.Exec("UPDATE customers SET region_id = 2 WHERE id = 1; UPDATE customers SET region_id = 1 WHERE id = 3;");
            foreach (var (path, afterServer, skip) in new[] { ("check", true, 0), ("keys", false, 0), ("keys", true, 0), ("snapshot", true, 0), ("snapshot", false, 1) })
            {
                d.Net.Fail("/sync/v1/" + path, afterServer, skip);
                Assert.Equal("offline", (await Assert.ThrowsAsync<SyncException>(() => d.Client.SyncAsync())).Code);
            }
            var report = await d.Client.SyncAsync();
            Assert.Empty(report.Loaded);
            Assert.Equal(new[] { "work_orders" }, report.ChangedTables);
            Assert.Equal(7, (await d.Client.RowsAsync("work_orders")).Count);
            await d.World.ExpectInSyncAsync(d.Client);
            var after = KeyRequests();
            await d.Client.SyncAsync();
            Assert.Equal(after, KeyRequests());
        }, pageSize: 2);

        [Theory]
        [MemberData(nameof(Stores))]
        public Task KeepsWhatTheAppChangesWhileItsRowsAreChecked(string store) => Run(store, async d =>
        {
            d.World.Exec($"INSERT INTO work_orders (id, customer_id, status) VALUES ('{Order(1)}', 1, 'open'), ('{Order(2)}', 2, 'open')");
            await d.Client.SyncAsync();
            var added = "11111111-2222-4333-8444-555555555555";
            d.World.Exec("UPDATE customers SET region_id = 2 WHERE id = 1");
            d.Net.Before("/sync/v1/keys", async () =>
            {
                await d.Client.UpdateAsync("work_orders", new { id = Order(1) }, new { status = "done" });
                await d.Client.DeleteAsync("work_orders", new { id = Order(2) });
                await d.Client.InsertAsync("work_orders", new { id = added, customer_id = 2, status = "new", updated_at = new DateTime(2026, 12, 15, 8, 0, 0) });
            });
            await d.Client.SyncAsync();
            Assert.Equal(new[] { added + " new", Order(1) + " done" }, (await d.Client.RowsAsync("work_orders")).Select(r => $"{r["id"]} {r["status"]}").OrderBy(s => s, StringComparer.Ordinal));
            Assert.Equal(3, await d.Client.PendingChangesAsync());

            await d.Client.SyncAsync();
            Assert.Equal(0, await d.Client.PendingChangesAsync());
            Assert.Equal(added, Assert.Single(await d.Client.RowsAsync("work_orders"))["id"]);
            Assert.Equal(0L, d.World.Scalar($"SELECT count(*) FROM work_orders WHERE id = '{Order(2)}'"));
            await d.World.ExpectInSyncAsync(d.Client);
        });

        [Theory]
        [MemberData(nameof(Stores))]
        public Task SettlesConflictsByPolicyAndHoldsTheServerRow(string store) => Run(store, async d =>
        {
            await d.Client.SyncAsync();
            d.World.Exec("UPDATE customers SET email = 'server@example.com' WHERE id = 1");
            await d.Client.UpdateAsync("customers", new { id = 1 }, new { email = "device@example.com", name = "Bakery Device" });
            // Leaves the device's rows (region 1).
            await d.Client.UpdateAsync("customers", new { id = 2 }, new { region_id = 2 });
            var report = await d.Client.SyncAsync();
            var outcome = Assert.Single(report.Outcomes);
            Assert.Equal(("customers", "update", "conflict", 1L), (outcome.Table, outcome.Op, outcome.Status, outcome.Key["id"]));
            var conflict = Assert.Single(outcome.Conflicts!);
            Assert.Equal(("email", "server"), (conflict.Column, conflict.Winner));
            var row = await d.Client.GetAsync("customers", new { id = 1 });
            Assert.Equal(("server@example.com", "Bakery Device"), (row!["email"], row["name"]));
            Assert.Null(await d.Client.GetAsync("customers", new { id = 2 }));
            await d.World.ExpectInSyncAsync(d.Client);
        });

        [Theory]
        [MemberData(nameof(Stores))]
        public Task RefusesLocalChangesTheDeviceMayNotMake(string store) => Run(store, async d =>
        {
            await d.Client.SyncAsync();
            async Task Refused(string code, Func<Task> write) => Assert.Equal(code, (await Assert.ThrowsAsync<LocalWriteException>(write)).Code);
            await Refused("not_writable", () => d.Client.InsertAsync("regions", new { id = 9, name = "X" }));
            await Refused("key_change", () => d.Client.UpdateAsync("customers", new { id = 1 }, new { id = 7 }));
            await Refused("unknown_column", () => d.Client.UpdateAsync("customers", new { id = 1 }, new { nope = 1 }));
            await Refused("invalid_value", () => d.Client.UpdateAsync("customers", new { id = 1 }, new { region_id = "north" }));
            await Refused("row_missing", () => d.Client.UpdateAsync("customers", new { id = 99 }, new { name = "x" }));
            await Refused("required", () => d.Client.InsertAsync("customers", new { email = "no name" }));
            await Refused("unknown_table", () => d.Client.InsertAsync("nope", new { }));
            Assert.Equal(0, await d.Client.PendingChangesAsync());
        });

        [Theory]
        [MemberData(nameof(Stores))]
        public Task MovesToANewProfileVersionWithRenames(string store) => Run(store, async d =>
        {
            await d.Client.SyncAsync();
            await d.Client.UpdateAsync("work_orders", new { id = ServerWorld.Oven }, new { note = "Check the fan" });
            Assert.Equal(2, await d.World.PublishAsync(ServerWorld.Regions, ServerWorld.Customers, ServerWorld.WorkOrders("orders", "remarks"), ServerWorld.Products, ServerWorld.Lines));

            var schemas = new List<DeviceSchema>();
            using (d.Client.Subscribe(e =>
            {
                if (e is SchemaChangedEvent s) schemas.Add(s.Schema);
            }))
            {
                var report = await d.Client.SyncAsync();
                Assert.Equal(2, report.Profile!.Version);
            }
            Assert.NotEmpty(schemas);
            Assert.Equal("Check the fan", d.World.Scalar("SELECT notes FROM work_orders WHERE id = @p0", ServerWorld.Oven));
            Assert.Equal("Check the fan", (await d.Client.GetAsync("orders", new { id = ServerWorld.Oven }))!["remarks"]);
            Assert.NotNull(d.Client.Schema.Table("work_order_lines"));
            if (d.Store is DbStore)
            {
                var sql = $"SELECT count(*) FROM {Name(d.Store, "orders")} WHERE remarks = 'Check the fan'";
                Assert.Equal(1L, Convert.ToInt64(await SqlAsync(d.Store, sql)));
            }
            await d.World.ExpectInSyncAsync(d.Client);
        });

        [Theory]
        [MemberData(nameof(Stores))]
        public Task KeepsUnsentChangesWhenItsTokenIsRevoked(string store) => Run(store, async d =>
        {
            await d.Client.SyncAsync();
            await d.Client.UpdateAsync("customers", new { id = 1 }, new { name = "Later" });
            var account = await d.Client.AccountAsync();
            Assert.Equal(("anna", "Anna Berg"), (account!.User.Username, account.User.DisplayName));
            Assert.Equal(204, (await d.World.AdminAsync("DELETE", "/api/devices/" + account.Device.Id)).Status);

            var err = await Assert.ThrowsAsync<SyncException>(() => d.Client.SyncAsync());
            Assert.Equal("invalid_token", err.Code);
            Assert.True(err.SignedOut);
            Assert.Null(await d.Client.AccountAsync());
            Assert.Equal(1, await d.Client.PendingChangesAsync());

            await d.Client.LoginAsync("anna", "password123");
            await d.Client.SyncAsync();
            Assert.Equal("Later", d.World.Scalar("SELECT name FROM customers WHERE id = 1"));
        });

        [Theory]
        [MemberData(nameof(Stores))]
        public Task StaysSignedInWhenASyncWithTheOldTokenFails(string store) => Run(store, async d =>
        {
            await d.Client.SyncAsync();
            var old = (await d.Client.AccountAsync())!.Device.Id;
            // While a sync runs: the admin revokes the device, and the user signs in again.
            d.Net.Before("/sync/v1/pull", async () =>
            {
                Assert.Equal(204, (await d.World.AdminAsync("DELETE", "/api/devices/" + old)).Status);
                await d.Client.LoginAsync("anna", "password123");
            });
            var err = await Assert.ThrowsAsync<SyncException>(() => d.Client.SyncAsync());
            Assert.Equal("invalid_token", err.Code);
            Assert.NotNull(await d.Client.AccountAsync());
            await d.Client.SyncAsync();
            await d.World.ExpectInSyncAsync(d.Client);
        });

        [Theory]
        [MemberData(nameof(Stores))]
        public Task RunsOneSyncAtATime(string store) => Run(store, async d =>
        {
            var all = await Task.WhenAll(d.Client.SyncAsync(), d.Client.SyncAsync(), d.Client.SyncAsync());
            Assert.Equal(4, all[0].Loaded.Count);
            Assert.Same(all[1], all[2]);
            Assert.Equal(2, d.Net.Calls.Count(p => p == "/sync/v1/handshake"));
        });

        // --- live notifications --------------------------------------------------------------------

        private static async Task WaitFor(Func<Task<bool>> check, int ms = 10000)
        {
            var until = DateTime.UtcNow.AddMilliseconds(ms);
            while (!await check())
            {
                if (DateTime.UtcNow > until) throw new TimeoutException("timed out waiting");
                await Task.Delay(20);
            }
        }

        private static Task WaitFor(Func<bool> check, int ms = 10000) => WaitFor(() => Task.FromResult(check()), ms);

        private sealed class Recorder
        {
            private readonly List<ClientEvent> events = new List<ClientEvent>();

            public void Add(ClientEvent e)
            {
                lock (events) events.Add(e);
            }

            public List<ClientEvent> All
            {
                get
                {
                    lock (events) return events.ToList();
                }
            }

            public void Clear()
            {
                lock (events) events.Clear();
            }

            public List<LiveState> States => All.OfType<LiveStateEvent>().Select(e => e.State).ToList();
            public List<string> Errors => All.OfType<SyncErrorEvent>().Select(e => e.Error.Code).ToList();
            public bool Synced => All.OfType<SyncedEvent>().Any();
        }

        [Fact]
        public Task SyncsWhenTheServerAnnouncesChangesReconnectsAndStopsWhenBlocked() => Run("sqlite", async d =>
        {
            var events = new Recorder();
            using var _ = d.Client.Subscribe(events.Add);
            var deviceId = (await d.Client.AccountAsync())!.Device.Id;
            var attempts = 0;
            var open = LiveSockets.Connect(d.World.SyncUrl);
            d.Client.StartLive(ct =>
            {
                if (++attempts == 1) throw new System.Net.WebSockets.WebSocketException("connection refused");
                return open(ct);
            }, new LiveOptions { MinDelay = TimeSpan.FromMilliseconds(20), Ping = TimeSpan.FromSeconds(1) });
            await WaitFor(() => events.Synced);
            Assert.Equal(new[] { LiveState.Connecting, LiveState.Offline, LiveState.Connecting, LiveState.Online }, events.States.Take(4));
            Assert.Equal(5, d.Client.Schema.Tables.Count);

            // Another application writes: the server's poller tells the device, which syncs.
            d.World.Exec("UPDATE customers SET email = 'live@example.com' WHERE id = 1");
            await WaitFor(async () => (string?)(await d.Client.GetAsync("customers", new { id = 1 }))?["email"] == "live@example.com");

            Assert.Equal(200, (await d.World.AdminAsync("PATCH", "/api/devices/" + deviceId, new { blocked = true })).Status);
            await WaitFor(() => events.Errors.Contains("device_blocked"));
            await WaitFor(() => events.States.LastOrDefault() == LiveState.Stopped);
        });

        [Fact]
        public Task StopsWhenTheTokenIsRevokedAndStartsAgainAfterSigningIn() => Run("memory", async d =>
        {
            var events = new Recorder();
            using var _ = d.Client.Subscribe(events.Add);
            var deviceId = (await d.Client.AccountAsync())!.Device.Id;
            d.Client.StartLive(d.World.SyncUrl, new LiveOptions { MinDelay = TimeSpan.FromMilliseconds(20) });
            await WaitFor(() => events.States.Contains(LiveState.Online));
            Assert.Equal(204, (await d.World.AdminAsync("DELETE", "/api/devices/" + deviceId)).Status);
            await WaitFor(() => events.Errors.Contains("invalid_token"));
            await WaitFor(async () => await d.Client.AccountAsync() == null);
            await WaitFor(() => events.States.LastOrDefault() == LiveState.Stopped);

            events.Clear();
            await d.Client.LoginAsync("anna", "password123");
            await WaitFor(() => events.States.Contains(LiveState.Online) && events.Synced);
            d.Client.StopLive();
        });
    }
}
