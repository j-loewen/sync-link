using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;

namespace SyncLink.Client
{
    /// <summary>
    /// A store that keeps everything in memory: for tests, and the reference for writing a store for
    /// another database. A transaction works on a copy that replaces the state when it succeeds.
    /// </summary>
    public sealed class MemoryStore : IClientStore
    {
        private sealed class Entry
        {
            public long Seq;
            public string? BatchId;
            public string Table = "";
            public string RowId = "";
            /// <summary>JSON: entries are copied with the state.</summary>
            public string Change = "";

            public Entry Copy() => (Entry)MemberwiseClone();

            public OutboxEntry ToEntry() => new OutboxEntry { Seq = Seq, BatchId = BatchId, Table = Table, RowId = RowId, Change = PushChange.FromJson(Change) };
        }

        private sealed class State
        {
            public Dictionary<string, string> Meta = new Dictionary<string, string>(StringComparer.Ordinal);
            /// <summary>table → row id → row</summary>
            public Dictionary<string, Dictionary<string, WireRow>> Tables = new Dictionary<string, Dictionary<string, WireRow>>(StringComparer.Ordinal);
            public List<Entry> Outbox = new List<Entry>();
            public long Seq;

            public State Copy() => new State
            {
                Meta = new Dictionary<string, string>(Meta, StringComparer.Ordinal),
                Tables = Tables.ToDictionary(t => t.Key, t => t.Value.ToDictionary(r => r.Key, r => new WireRow(r.Value), StringComparer.Ordinal), StringComparer.Ordinal),
                Outbox = Outbox.Select(e => e.Copy()).ToList(),
                Seq = Seq,
            };
        }

        private State state = new State();

        public async Task<T> TransactionAsync<T>(Func<IStoreTx, Task<T>> fn)
        {
            var work = state.Copy();
            var result = await fn(new Tx(work)).ConfigureAwait(false);
            state = work;
            return result;
        }

        public Task CloseAsync() => Task.CompletedTask;

        private sealed class Tx : IStoreTx
        {
            private readonly State s;

            public Tx(State s) => this.s = s;

            public Task<string?> GetMetaAsync(string key) => Task.FromResult(s.Meta.TryGetValue(key, out var v) ? v : null);

            public Task SetMetaAsync(string key, string? json)
            {
                if (json == null) s.Meta.Remove(key);
                else s.Meta[key] = json;
                return Task.CompletedTask;
            }

            private Dictionary<string, WireRow> RowsOf(string table)
            {
                if (!s.Tables.TryGetValue(table, out var rows)) s.Tables[table] = rows = new Dictionary<string, WireRow>(StringComparer.Ordinal);
                return rows;
            }

            public Task ApplyOpAsync(SchemaOp op, DeviceSchema before, DeviceSchema after)
            {
                switch (op)
                {
                    case CreateTableOp c:
                        s.Tables[c.Table.Name] = new Dictionary<string, WireRow>(StringComparer.Ordinal);
                        break;
                    case DropTableOp d:
                        s.Tables.Remove(d.Table);
                        break;
                    case RenameTableOp r:
                        s.Tables[r.To] = RowsOf(r.Table);
                        s.Tables.Remove(r.Table);
                        break;
                    case AddColumnOp a:
                        foreach (var row in RowsOf(a.Table).Values) row[a.Column.Name] = null;
                        break;
                    case DropColumnOp d:
                        foreach (var row in RowsOf(d.Table).Values) row.Remove(d.Column);
                        break;
                    case RenameColumnOp r:
                        // Row ids are made of key values, not names: they stay.
                        foreach (var row in RowsOf(r.Table).Values)
                        {
                            row[r.To] = row.TryGetValue(r.Column, out var v) ? v : null;
                            row.Remove(r.Column);
                        }
                        break;
                    case AlterTableOp _:
                    case AlterColumnOp _:
                        break;
                    default:
                        throw new InvalidOperationException($"Unknown schema operation {op.Op}");
                }
                return Task.CompletedTask;
            }

            public Task DropTablesAsync(IReadOnlyList<SchemaTable> tables)
            {
                foreach (var t in tables) s.Tables.Remove(t.Name);
                return Task.CompletedTask;
            }

            public Task<WireRow?> GetRowAsync(SchemaTable table, WireRow key) =>
                Task.FromResult(RowsOf(table.Name).TryGetValue(Rows.RowId(table, key), out var row) ? new WireRow(row) : null);

            public Task PutRowAsync(SchemaTable table, WireRow row)
            {
                var rows = RowsOf(table.Name);
                var id = Rows.RowId(table, row);
                if (!rows.TryGetValue(id, out var existing))
                {
                    existing = new WireRow();
                    foreach (var c in table.Columns) existing[c.Name] = null;
                }
                rows[id] = existing.With(row);
                return Task.CompletedTask;
            }

            public Task DeleteRowAsync(SchemaTable table, WireRow key)
            {
                RowsOf(table.Name).Remove(Rows.RowId(table, key));
                return Task.CompletedTask;
            }

            public Task<IReadOnlyList<WireRow>> KeysAsync(SchemaTable table) =>
                Task.FromResult<IReadOnlyList<WireRow>>(RowsOf(table.Name).Values.Select(r => Rows.KeyOf(table, r)).ToList());

            public Task<IReadOnlyList<WireRow>> RowsAsync(SchemaTable table) =>
                Task.FromResult<IReadOnlyList<WireRow>>(RowsOf(table.Name).OrderBy(r => r.Key, Comparer<string>.Create(Rows.CompareIds)).Select(r => new WireRow(r.Value)).ToList());

            public Task ChangeKeyAsync(SchemaTable table, WireRow from, WireRow to)
            {
                var rows = RowsOf(table.Name);
                var id = Rows.RowId(table, from);
                if (rows.TryGetValue(id, out var row))
                {
                    rows.Remove(id);
                    rows[Rows.RowId(table, to)] = row.With(to);
                }
                return Task.CompletedTask;
            }

            public Task ReplaceValueAsync(SchemaTable table, string column, object? from, object? to)
            {
                foreach (var row in RowsOf(table.Name).Values)
                    if (row.TryGetValue(column, out var v) && Wire.Same(v, from)) row[column] = to;
                return Task.CompletedTask;
            }

            public Task AddOutboxAsync(string table, string rowId, PushChange change)
            {
                s.Outbox.Add(new Entry { Seq = ++s.Seq, Table = table, RowId = rowId, Change = change.ToJson() });
                return Task.CompletedTask;
            }

            public Task<IReadOnlyList<OutboxEntry>> OutboxAsync(OutboxFilter filter)
            {
                var found = s.Outbox.Select(e => e.ToEntry()).Where(filter.Matches);
                if (filter.Limit != null) found = found.Take(filter.Limit.Value);
                return Task.FromResult<IReadOnlyList<OutboxEntry>>(found.ToList());
            }

            public Task UpdateOutboxAsync(long seq, string rowId, PushChange change)
            {
                var e = s.Outbox.FirstOrDefault(o => o.Seq == seq);
                if (e != null)
                {
                    e.RowId = rowId;
                    e.Change = change.ToJson();
                }
                return Task.CompletedTask;
            }

            public Task DeleteOutboxAsync(IReadOnlyList<long> seqs)
            {
                var drop = new HashSet<long>(seqs);
                s.Outbox.RemoveAll(e => drop.Contains(e.Seq));
                return Task.CompletedTask;
            }

            public Task<int> AssignBatchAsync(string batchId, int limit)
            {
                var entries = s.Outbox.Where(e => e.BatchId == null).Take(limit).ToList();
                foreach (var e in entries) e.BatchId = batchId;
                return Task.FromResult(entries.Count);
            }

            public Task<int> OutboxCountAsync() => Task.FromResult(s.Outbox.Count);
        }
    }
}
