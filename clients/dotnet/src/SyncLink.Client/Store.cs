using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

namespace SyncLink.Client
{
    /// <summary>
    /// Where a client keeps its data: one implementation per local database. The sync logic lives in
    /// <see cref="SyncClient"/>; a store only reads and writes. Values are wire values
    /// (<see cref="WireRow"/>); a store converts them to and from its database's types.
    /// </summary>
    public interface IClientStore
    {
        /// <summary>
        /// Runs <paramref name="fn"/> in one transaction of the local database: all of its writes are
        /// kept, or none when it throws. The client never runs two at once.
        /// </summary>
        Task<T> TransactionAsync<T>(Func<IStoreTx, Task<T>> fn);

        Task CloseAsync();
    }

    /// <summary>A local change waiting to be sent.</summary>
    public sealed class OutboxEntry
    {
        /// <summary>Increasing: the order the changes were made in.</summary>
        public long Seq { get; set; }
        /// <summary>The batch it is being sent in; null: not sent yet.</summary>
        public string? BatchId { get; set; }
        public string Table { get; set; } = "";
        /// <summary><see cref="Rows.RowId"/> of the row's key.</summary>
        public string RowId { get; set; } = "";
        public PushChange Change { get; set; } = null!;
    }

    /// <summary>Which outbox entries: of one table or row, of one batch, unsent ones; at most Limit.</summary>
    public sealed class OutboxFilter
    {
        public string? Table { get; set; }
        public string? RowId { get; set; }
        public string? BatchId { get; set; }
        public bool Unsent { get; set; }
        public int? Limit { get; set; }

        public bool Matches(OutboxEntry e) =>
            (Table == null || e.Table == Table) && (RowId == null || e.RowId == RowId) && (BatchId == null || e.BatchId == BatchId) && (!Unsent || e.BatchId == null);
    }

    public interface IStoreTx
    {
        /// <summary>A value the client keeps for itself, as JSON; null when there is none.</summary>
        Task<string?> GetMetaAsync(string key);
        /// <summary>null removes it.</summary>
        Task SetMetaAsync(string key, string? json);

        /// <summary>
        /// Changes the database's tables by one schema operation; <paramref name="before"/> and
        /// <paramref name="after"/> are the whole schema around it. Throwing (also for an
        /// <see cref="UnknownSchemaOp"/>) makes the client start again from an empty schema.
        /// </summary>
        Task ApplyOpAsync(SchemaOp op, DeviceSchema before, DeviceSchema after);
        /// <summary>Drops these tables with their rows (missing ones are no error).</summary>
        Task DropTablesAsync(IReadOnlyList<SchemaTable> tables);

        Task<WireRow?> GetRowAsync(SchemaTable table, WireRow key);
        /// <summary>Inserts the row, or sets only the columns it has when its key exists.</summary>
        Task PutRowAsync(SchemaTable table, WireRow row);
        Task DeleteRowAsync(SchemaTable table, WireRow key);
        /// <summary>The keys of all rows.</summary>
        Task<IReadOnlyList<WireRow>> KeysAsync(SchemaTable table);
        /// <summary>All rows, in key order.</summary>
        Task<IReadOnlyList<WireRow>> RowsAsync(SchemaTable table);
        /// <summary>Gives a row another key (<paramref name="to"/> has every key column).</summary>
        Task ChangeKeyAsync(SchemaTable table, WireRow from, WireRow to);
        /// <summary>Sets <paramref name="column"/> to <paramref name="to"/> where it is <paramref name="from"/> (references to a key that changed).</summary>
        Task ReplaceValueAsync(SchemaTable table, string column, object? from, object? to);

        Task AddOutboxAsync(string table, string rowId, PushChange change);
        /// <summary>Entries, oldest first.</summary>
        Task<IReadOnlyList<OutboxEntry>> OutboxAsync(OutboxFilter filter);
        Task UpdateOutboxAsync(long seq, string rowId, PushChange change);
        Task DeleteOutboxAsync(IReadOnlyList<long> seqs);
        /// <summary>Puts the first <paramref name="limit"/> unsent entries into the batch; returns how many.</summary>
        Task<int> AssignBatchAsync(string batchId, int limit);
        Task<int> OutboxCountAsync();
    }

    /// <summary>Keys and row identities.</summary>
    public static class Rows
    {
        /// <summary>The identity of a row: its key values in key order, as JSON.</summary>
        public static string RowId(SchemaTable table, WireRow row) =>
            Json.Serialize(table.PrimaryKey.Select(k => row.TryGetValue(k, out var v) ? Wire.Normalize(v) : null).ToList());

        /// <summary>The key columns of a row.</summary>
        public static WireRow KeyOf(SchemaTable table, WireRow row)
        {
            var key = new WireRow();
            foreach (var k in table.PrimaryKey) key[k] = row.TryGetValue(k, out var v) ? v : null;
            return key;
        }

        /// <summary>Row ids in key order: numbers by value, everything else as text.</summary>
        public static int CompareIds(string a, string b)
        {
            using var x = JsonDocument.Parse(a);
            using var y = JsonDocument.Parse(b);
            var xs = x.RootElement.EnumerateArray().ToList();
            var ys = y.RootElement.EnumerateArray().ToList();
            for (var i = 0; i < xs.Count && i < ys.Count; i++)
            {
                var p = xs[i];
                var q = ys[i];
                if (p.ValueKind == JsonValueKind.Number && q.ValueKind == JsonValueKind.Number)
                {
                    var c = p.GetDouble().CompareTo(q.GetDouble());
                    if (c != 0) return c;
                    continue;
                }
                var ps = p.ValueKind == JsonValueKind.String ? p.GetString() : p.GetRawText();
                var qs = q.ValueKind == JsonValueKind.String ? q.GetString() : q.GetRawText();
                var t = string.CompareOrdinal(ps, qs);
                if (t != 0) return t;
            }
            return xs.Count.CompareTo(ys.Count);
        }
    }
}
