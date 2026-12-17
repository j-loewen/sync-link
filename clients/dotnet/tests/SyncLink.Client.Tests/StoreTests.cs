using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using SyncLink.Client.Data;
using Xunit;

namespace SyncLink.Client.Tests
{
    /// <summary>Every store keeps every logical type exactly and applies schema operations with the rows kept.</summary>
    public class StoreTests
    {
        public static IEnumerable<object[]> Stores() => TestStores.Names();

        private static SchemaColumn Col(string name, string kind, int? maxLength = null, int? precision = null, int? scale = null, bool nullable = true) =>
            new SchemaColumn { Name = name, Type = new LogicalType { Kind = kind, MaxLength = maxLength, Precision = precision, Scale = scale }, Nullable = nullable };

        private static SchemaTable Items() => new SchemaTable
        {
            Name = "items",
            PrimaryKey = { "id" },
            Columns =
            {
                Col("id", "int64", nullable: false),
                Col("label", "string", maxLength: 20),
                Col("active", "bool"),
                Col("price", "decimal", precision: 10, scale: 2),
                Col("weight", "float"),
                Col("picture", "binary"),
                Col("seen", "datetime"),
                Col("due", "date"),
                Col("opens", "time"),
                Col("ref", "guid"),
                Col("big", "decimal"),
            },
        };

        /// <summary>Applies ops one by one, like the client does.</summary>
        private static Task<DeviceSchema> Migrate(IClientStore store, DeviceSchema schema, params SchemaOp[] ops) => store.TransactionAsync(async tx =>
        {
            var s = schema;
            foreach (var op in ops)
            {
                var after = SchemaOps.Apply(s, new[] { op });
                await tx.ApplyOpAsync(op, s, after);
                s = after;
            }
            return s;
        });

        private static WireRow Row(params (string, object?)[] values)
        {
            var row = new WireRow();
            foreach (var (k, v) in values) row[k] = v;
            return row;
        }

        [Theory]
        [MemberData(nameof(Stores))]
        public async Task KeepsEveryLogicalTypeExactly(string store)
        {
            var s = TestStores.Make(store);
            var items = Items();
            await Migrate(s, new DeviceSchema(), new CreateTableOp { Table = items });
            var big = Row(("id", "9007199254740993"), ("label", "Größe 😀"), ("active", true), ("price", "24.95"), ("weight", 1.5), ("picture", "AAEC/w=="),
                ("seen", "2026-12-15T10:00:00.123+01:00"), ("due", "2026-12-20"), ("opens", "08:30:00.25"), ("ref", "6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11"), ("big", "123456789012345678901234567890.123456789"));
            var small = Row(("id", 2L), ("label", null), ("active", false), ("price", null), ("weight", null), ("picture", null), ("seen", null), ("due", null), ("opens", null), ("ref", null), ("big", null));
            await s.TransactionAsync(async tx =>
            {
                await tx.PutRowAsync(items, big);
                await tx.PutRowAsync(items, small);
                return true;
            });
            var rows = await s.TransactionAsync(tx => tx.RowsAsync(items));
            Assert.Equal(new[] { Json.Serialize(small), Json.Serialize(big) }, rows.Select(Json.Serialize));
            Assert.Equal(Json.Serialize(big), Json.Serialize(await s.TransactionAsync(tx => tx.GetRowAsync(items, Row(("id", "9007199254740993"))))));
            // Only the columns sent change.
            await s.TransactionAsync(async tx =>
            {
                await tx.PutRowAsync(items, Row(("id", 2L), ("label", "Two")));
                return true;
            });
            var two = await s.TransactionAsync(tx => tx.GetRowAsync(items, Row(("id", 2L))));
            Assert.Equal("Two", two!["label"]);
            Assert.Equal(false, two["active"]);
            await s.CloseAsync();
        }

        [Theory]
        [MemberData(nameof(Stores))]
        public async Task RollsBackWhenTheTransactionFails(string store)
        {
            var s = TestStores.Make(store);
            var items = Items();
            await Migrate(s, new DeviceSchema(), new CreateTableOp { Table = items });
            await Assert.ThrowsAsync<InvalidOperationException>(() => s.TransactionAsync<bool>(async tx =>
            {
                await tx.PutRowAsync(items, Row(("id", 1L)));
                await tx.SetMetaAsync("cursor", "5");
                throw new InvalidOperationException("stop");
            }));
            Assert.Empty(await s.TransactionAsync(tx => tx.RowsAsync(items)));
            Assert.Null(await s.TransactionAsync(tx => tx.GetMetaAsync("cursor")));
            await s.CloseAsync();
        }

        [Theory]
        [MemberData(nameof(Stores))]
        public async Task RenamesAddsDropsAndChangesColumnsWithTheRowsKept(string store)
        {
            var s = TestStores.Make(store);
            var items = Items();
            var schema = await Migrate(s, new DeviceSchema(), new CreateTableOp { Table = items });
            await s.TransactionAsync(async tx =>
            {
                await tx.PutRowAsync(items, Row(("id", 1L), ("label", "One"), ("weight", 2.5)));
                return true;
            });
            schema = await Migrate(s, schema,
                new RenameTableOp { Table = "items", To = "goods" },
                new RenameColumnOp { Table = "goods", Column = "label", To = "title" },
                new DropColumnOp { Table = "goods", Column = "picture" },
                new AddColumnOp { Table = "goods", Column = Col("note", "text") },
                new AlterColumnOp { Table = "goods", Column = Col("weight", "string", maxLength: 10) });
            var goods = schema.Table("goods")!;
            var row = await s.TransactionAsync(tx => tx.GetRowAsync(goods, Row(("id", 1L))));
            Assert.Equal(1L, row!["id"]);
            Assert.Equal("One", row["title"]);
            // A type change reloads the table; until then the value is kept (in a database as its new type).
            Assert.Equal("2.5", Convert.ToString(row["weight"], System.Globalization.CultureInfo.InvariantCulture));
            Assert.Null(row["note"]);
            Assert.False(row.ContainsKey("picture"));
            if (s is DbStore db)
            {
                // Ordinary tables for the app.
                using var cmd = db.Connection.CreateCommand();
                cmd.CommandText = db is SqlServer.SqlServerStore ss ? $"SELECT title FROM [{ss.Schema}].goods WHERE id = 1" : "SELECT title FROM goods WHERE id = 1";
                Assert.Equal("One", await cmd.ExecuteScalarAsync());
            }
            await s.CloseAsync();
        }

        public static IEnumerable<object[]> DbStores() => TestStores.Names().Where(n => (string)n[0] != "memory");

        [Theory]
        [MemberData(nameof(DbStores))]
        public async Task LetsTheAppUseTheConnectionBetweenSyncSteps(string store)
        {
            var s = (DbStore)TestStores.Make(store);
            var entered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var step = s.TransactionAsync(async tx =>
            {
                entered.SetResult(true);
                await release.Task;
                return true;
            });
            await entered.Task;
            var app = s.UseConnectionAsync(c => Task.FromResult(c.State));
            await Task.Delay(100);
            Assert.False(app.IsCompleted);
            release.SetResult(true);
            await step;
            Assert.Equal(System.Data.ConnectionState.Open, await app);
            await s.CloseAsync();
        }

        [Theory]
        [MemberData(nameof(Stores))]
        public async Task MovesKeysAndReferencesAndKeepsItsOutboxInOrder(string store)
        {
            var s = TestStores.Make(store);
            var items = Items();
            await Migrate(s, new DeviceSchema(), new CreateTableOp { Table = items });
            await s.TransactionAsync(async tx =>
            {
                await tx.PutRowAsync(items, Row(("id", -1L), ("label", "a")));
                await tx.PutRowAsync(items, Row(("id", 5L), ("label", "b"), ("weight", -1L)));
                await tx.ChangeKeyAsync(items, Row(("id", -1L)), Row(("id", 7L)));
                await tx.ReplaceValueAsync(items, "weight", -1L, 7L);
                await tx.AddOutboxAsync("items", "[7]", new InsertChange { Table = "items", Row = Row(("id", 7L)), ChangedAt = "2026-12-15T10:00:00.000Z" });
                await tx.AddOutboxAsync("items", "[5]", new DeleteChange { Table = "items", Key = Row(("id", 5L)), ChangedAt = "2026-12-15T10:00:01.000Z" });
                await tx.AddOutboxAsync("items", "[9]", new DeleteChange { Table = "items", Key = Row(("id", 9L)), ChangedAt = "2026-12-15T10:00:02.000Z" });
                Assert.Equal(1, await tx.AssignBatchAsync("b1", 1));
                return true;
            });
            await s.TransactionAsync(async tx =>
            {
                var keys = (await tx.KeysAsync(items)).Select(k => k["id"]).OrderBy(x => x).ToList();
                Assert.Equal(new object[] { 5L, 7L }, keys);
                Assert.Equal(7L, (await tx.GetRowAsync(items, Row(("id", 5L))))!["weight"]);
                Assert.Equal(new[] { "[5]", "[9]" }, (await tx.OutboxAsync(new OutboxFilter { Unsent = true })).Select(e => e.RowId));
                Assert.Equal(new[] { "insert" }, (await tx.OutboxAsync(new OutboxFilter { BatchId = "b1" })).Select(e => e.Change.Op));
                Assert.Equal(new[] { "[5]" }, (await tx.OutboxAsync(new OutboxFilter { Unsent = true, Limit = 1 })).Select(e => e.RowId));
                Assert.Equal(3, await tx.OutboxCountAsync());
                var unsent = await tx.OutboxAsync(new OutboxFilter { Unsent = true });
                await tx.DeleteOutboxAsync(unsent.Select(e => e.Seq).ToList());
                Assert.Equal(1, await tx.OutboxCountAsync());
                var first = (await tx.OutboxAsync(new OutboxFilter()))[0];
                await tx.UpdateOutboxAsync(first.Seq, "[8]", new InsertChange { Table = "items", Row = Row(("id", 8L)), ChangedAt = "2026-12-15T10:00:00.000Z" });
                var moved = (await tx.OutboxAsync(new OutboxFilter { RowId = "[8]" })).Single();
                Assert.Equal(8L, ((InsertChange)moved.Change).Row["id"]);
                return true;
            });
            await s.CloseAsync();
        }
    }
}
