using System;
using System.Collections.Generic;
using System.Data;
using System.Data.Common;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace SyncLink.Client.Data
{
    /// <summary>
    /// A store in a relational database through ADO.NET: the synchronized tables are ordinary tables
    /// with their device names, so the app reads them with SQL; it writes through the client, which
    /// keeps the outbox. sync-link's own tables are <c>_sl_meta</c> and <c>_sl_outbox</c>. A subclass
    /// gives the database's SQL: quoting, types, upsert, renames.
    /// </summary>
    public abstract class DbStore : IClientStore
    {
        private readonly SemaphoreSlim gate = new SemaphoreSlim(1, 1);
        private readonly bool ownsConnection;
        private bool ready;

        protected DbStore(DbConnection connection, bool ownsConnection)
        {
            Connection = connection;
            this.ownsConnection = ownsConnection;
        }

        /// <summary>
        /// The store's connection. Use it through <see cref="UseConnectionAsync{T}"/>, or directly only
        /// while the client does nothing; or open a connection of your own to the same database.
        /// </summary>
        public DbConnection Connection { get; }

        /// <summary>
        /// Runs <paramref name="fn"/> with the store's open connection when no sync step runs (it waits for
        /// one), and none starts meanwhile: the app's queries, and writes to tables of its own.
        /// </summary>
        public async Task<T> UseConnectionAsync<T>(Func<DbConnection, Task<T>> fn)
        {
            await gate.WaitAsync().ConfigureAwait(false);
            try
            {
                await ReadyAsync().ConfigureAwait(false);
                return await fn(Connection).ConfigureAwait(false);
            }
            finally
            {
                gate.Release();
            }
        }

        private async Task ReadyAsync()
        {
            if (Connection.State != ConnectionState.Open) await Connection.OpenAsync().ConfigureAwait(false);
            if (ready) return;
            await PrepareConnectionAsync().ConfigureAwait(false);
            using (var setup = Connection.BeginTransaction())
            {
                foreach (var sql in SetupSql()) await ExecAsync(setup, sql).ConfigureAwait(false);
                setup.Commit();
            }
            ready = true;
        }

        public async Task<T> TransactionAsync<T>(Func<IStoreTx, Task<T>> fn)
        {
            await gate.WaitAsync().ConfigureAwait(false);
            try
            {
                await ReadyAsync().ConfigureAwait(false);
                using var tx = BeginTransaction();
                T result;
                try
                {
                    result = await fn(new Tx(this, tx)).ConfigureAwait(false);
                }
                catch
                {
                    try
                    {
                        tx.Rollback();
                    }
                    catch
                    {
                        // Ended with the error already (a doomed transaction).
                    }
                    throw;
                }
                tx.Commit();
                return result;
            }
            finally
            {
                gate.Release();
            }
        }

        public async Task CloseAsync()
        {
            await gate.WaitAsync().ConfigureAwait(false);
            try
            {
                if (ownsConnection) Connection.Dispose();
            }
            finally
            {
                gate.Release();
            }
        }

        // --- the database's SQL ----------------------------------------------------------------

        /// <summary>Settings of a new connection (journal mode, ...), before the setup.</summary>
        protected virtual Task PrepareConnectionAsync() => Task.CompletedTask;

        protected virtual DbTransaction BeginTransaction() => Connection.BeginTransaction();

        /// <summary>A quoted identifier.</summary>
        protected abstract string Quote(string name);

        /// <summary>A table's name in SQL (with its schema, if any).</summary>
        protected virtual string TableName(string name) => Quote(name);

        /// <summary>The column type a logical type is stored in; <paramref name="key"/>: in the primary key.</summary>
        protected abstract string SqlType(LogicalType type, bool key);

        /// <summary>Creates _sl_meta (key, value) and _sl_outbox (seq, batch_id, tbl, row_id, change) if missing.</summary>
        protected abstract IEnumerable<string> SetupSql();

        /// <summary>Sets _sl_meta's @key to @value.</summary>
        protected abstract string SetMetaSql();

        /// <summary>
        /// Inserts a row, or sets its non-key columns when the key exists. Parameter @p{i} is the
        /// value of <paramref name="columns"/>[i].
        /// </summary>
        protected abstract string UpsertSql(SchemaTable table, IReadOnlyList<SchemaColumn> columns);

        /// <summary>SELECT seq, batch_id, tbl, row_id, change FROM _sl_outbox [WHERE ...] ORDER BY seq, at most <paramref name="limit"/>.</summary>
        protected abstract string SelectOutboxSql(string where, int? limit);

        /// <summary>Puts the first @limit unsent entries (by seq) into batch @batch.</summary>
        protected abstract string AssignBatchSql();

        protected abstract string RenameTableSql(string from, string to);

        protected abstract string RenameColumnSql(string table, string from, string to);

        protected virtual string AddColumnSql(string table, string definition) => $"ALTER TABLE {TableName(table)} ADD {definition}";

        /// <summary>A wire value as a parameter value.</summary>
        protected virtual object? ToDb(LogicalType? type, object? value)
        {
            // A NULL without a type is text to some databases (SQL Server will not put it into varbinary).
            if (value == null) return type?.Kind == "binary" ? NullBinary : null;
            if (type == null) return value;
            switch (type.Kind)
            {
                case "int64":
                    return value is string s && Digits.IsMatch(s) ? long.Parse(s, System.Globalization.CultureInfo.InvariantCulture) : value;
                case "binary":
                    return value is string b ? Convert.FromBase64String(b) : value;
                default:
                    return value;
            }
        }

        /// <summary>A column's value as the reader has it; <see cref="Wire.FromDb"/> makes it a wire value.</summary>
        protected virtual object? ReadValue(DbDataReader reader, int ordinal, SchemaColumn column) => reader.IsDBNull(ordinal) ? null : reader.GetValue(ordinal);

        /// <summary>A table is created again with the rows copied when a column's storage type changes.</summary>
        protected virtual bool NeedsRebuild(SchemaTable table, SchemaColumn before, SchemaColumn after)
        {
            var key = table.PrimaryKey.Contains(after.Name);
            return SqlType(before.Type, key) != SqlType(after.Type, key);
        }

        /// <summary>A NULL parameter of a binary column.</summary>
        protected static readonly object NullBinary = new TypedNull(System.Data.DbType.Binary);

        private sealed class TypedNull
        {
            public TypedNull(System.Data.DbType type) => Type = type;

            public System.Data.DbType Type { get; }
        }

        private static readonly Regex Digits = new Regex(@"^-?\d+$", RegexOptions.CultureInvariant);

        // --- helpers --------------------------------------------------------------------------------

        protected string ColumnDefinition(SchemaTable t, SchemaColumn c)
        {
            var key = t.PrimaryKey.Contains(c.Name);
            // Every column but the key allows NULL: the client checks `required`.
            return $"{Quote(c.Name)} {SqlType(c.Type, key)}{(key ? " NOT NULL" : " NULL")}";
        }

        protected string CreateTableSql(SchemaTable t, string? name = null) =>
            $"CREATE TABLE {TableName(name ?? t.Name)} ({string.Join(", ", t.Columns.Select(c => ColumnDefinition(t, c)))}, PRIMARY KEY ({string.Join(", ", t.PrimaryKey.Select(Quote))}))";

        private DbCommand Command(DbTransaction tx, string sql, IReadOnlyList<object?> args)
        {
            var cmd = Connection.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = sql;
            for (var i = 0; i < args.Count; i++)
            {
                var p = cmd.CreateParameter();
                p.ParameterName = "@p" + i;
                if (args[i] is TypedNull n)
                {
                    p.DbType = n.Type;
                    p.Value = DBNull.Value;
                }
                else
                {
                    p.Value = args[i] ?? DBNull.Value;
                }
                cmd.Parameters.Add(p);
            }
            return cmd;
        }

        protected async Task<int> ExecAsync(DbTransaction tx, string sql, params object?[] args)
        {
            using var cmd = Command(tx, sql, args);
            return await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
        }

        protected async Task<List<T>> QueryAsync<T>(DbTransaction tx, string sql, IReadOnlyList<object?> args, Func<DbDataReader, T> map)
        {
            using var cmd = Command(tx, sql, args);
            using var reader = await cmd.ExecuteReaderAsync().ConfigureAwait(false);
            var list = new List<T>();
            while (await reader.ReadAsync().ConfigureAwait(false)) list.Add(map(reader));
            return list;
        }

        private sealed class Tx : IStoreTx
        {
            private readonly DbStore db;
            private readonly DbTransaction tx;

            public Tx(DbStore db, DbTransaction tx)
            {
                this.db = db;
                this.tx = tx;
            }

            private string T(string name) => db.TableName(name);
            private string Q(string name) => db.Quote(name);

            public async Task<string?> GetMetaAsync(string key)
            {
                var rows = await db.QueryAsync(tx, $"SELECT {Q("value")} FROM {T("_sl_meta")} WHERE {Q("key")} = @p0", new object?[] { key }, r => r.GetString(0)).ConfigureAwait(false);
                return rows.Count > 0 ? rows[0] : null;
            }

            public Task SetMetaAsync(string key, string? json) =>
                json == null ? db.ExecAsync(tx, $"DELETE FROM {T("_sl_meta")} WHERE {Q("key")} = @p0", key) : db.ExecAsync(tx, db.SetMetaSql(), key, json);

            public async Task ApplyOpAsync(SchemaOp op, DeviceSchema before, DeviceSchema after)
            {
                switch (op)
                {
                    case CreateTableOp c:
                        await db.ExecAsync(tx, db.CreateTableSql(c.Table)).ConfigureAwait(false);
                        break;
                    case DropTableOp d:
                        await db.ExecAsync(tx, $"DROP TABLE IF EXISTS {T(d.Table)}").ConfigureAwait(false);
                        break;
                    case RenameTableOp r:
                        await db.ExecAsync(tx, db.RenameTableSql(r.Table, r.To)).ConfigureAwait(false);
                        break;
                    case AddColumnOp a:
                        await db.ExecAsync(tx, db.AddColumnSql(a.Table, db.ColumnDefinition(after.Table(a.Table)!, a.Column))).ConfigureAwait(false);
                        break;
                    case DropColumnOp d:
                        await db.ExecAsync(tx, $"ALTER TABLE {T(d.Table)} DROP COLUMN {Q(d.Column)}").ConfigureAwait(false);
                        break;
                    case RenameColumnOp r:
                        await db.ExecAsync(tx, db.RenameColumnSql(r.Table, r.Column, r.To)).ConfigureAwait(false);
                        break;
                    case AlterColumnOp a:
                    {
                        var old = before.Table(a.Table)?.Column(a.Column.Name);
                        var table = after.Table(a.Table)!;
                        // Nullability and direction are the client's business; only another storage type needs a new table.
                        if (old != null && db.NeedsRebuild(table, old, a.Column)) await RebuildAsync(table).ConfigureAwait(false);
                        break;
                    }
                    case AlterTableOp _:
                        break;
                    default:
                        throw new InvalidOperationException($"Unknown schema operation {op.Op}");
                }
            }

            /// <summary>A new table with the rows copied (the database converts them; one that cannot makes the client load the table again).</summary>
            private async Task RebuildAsync(SchemaTable t)
            {
                const string temp = "_sl_rebuild";
                var columns = string.Join(", ", t.Columns.Select(c => Q(c.Name)));
                await db.ExecAsync(tx, $"DROP TABLE IF EXISTS {T(temp)}").ConfigureAwait(false);
                await db.ExecAsync(tx, db.CreateTableSql(t, temp)).ConfigureAwait(false);
                await db.ExecAsync(tx, $"INSERT INTO {T(temp)} ({columns}) SELECT {columns} FROM {T(t.Name)}").ConfigureAwait(false);
                await db.ExecAsync(tx, $"DROP TABLE {T(t.Name)}").ConfigureAwait(false);
                await db.ExecAsync(tx, db.RenameTableSql(temp, t.Name)).ConfigureAwait(false);
            }

            public async Task DropTablesAsync(IReadOnlyList<SchemaTable> tables)
            {
                foreach (var t in tables) await db.ExecAsync(tx, $"DROP TABLE IF EXISTS {T(t.Name)}").ConfigureAwait(false);
            }

            private (string Sql, object?[] Args) Where(SchemaTable t, WireRow key, int first = 0)
            {
                var sql = string.Join(" AND ", t.PrimaryKey.Select((k, i) => $"{Q(k)} = @p{first + i}"));
                var args = t.PrimaryKey.Select(k => db.ToDb(t.Column(k)?.Type, key.TryGetValue(k, out var v) ? v : null)).ToArray();
                return (sql, args);
            }

            private WireRow Read(SchemaTable t, DbDataReader r, IReadOnlyList<SchemaColumn> columns)
            {
                var row = new WireRow();
                for (var i = 0; i < columns.Count; i++) row[columns[i].Name] = Wire.FromDb(columns[i].Type, db.ReadValue(r, i, columns[i]));
                return row;
            }

            private string Select(IEnumerable<SchemaColumn> columns) => string.Join(", ", columns.Select(c => Q(c.Name)));

            public async Task<WireRow?> GetRowAsync(SchemaTable table, WireRow key)
            {
                var w = Where(table, key);
                var rows = await db.QueryAsync(tx, $"SELECT {Select(table.Columns)} FROM {T(table.Name)} WHERE {w.Sql}", w.Args, r => Read(table, r, table.Columns)).ConfigureAwait(false);
                return rows.Count > 0 ? rows[0] : null;
            }

            public Task PutRowAsync(SchemaTable table, WireRow row)
            {
                var columns = table.Columns.Where(c => row.ContainsKey(c.Name)).ToList();
                var args = columns.Select(c => db.ToDb(c.Type, row[c.Name])).ToArray();
                return db.ExecAsync(tx, db.UpsertSql(table, columns), args);
            }

            public Task DeleteRowAsync(SchemaTable table, WireRow key)
            {
                var w = Where(table, key);
                return db.ExecAsync(tx, $"DELETE FROM {T(table.Name)} WHERE {w.Sql}", w.Args);
            }

            public async Task<IReadOnlyList<WireRow>> KeysAsync(SchemaTable table)
            {
                var columns = table.PrimaryKey.Select(k => table.Column(k)!).ToList();
                return await db.QueryAsync(tx, $"SELECT {Select(columns)} FROM {T(table.Name)}", Array.Empty<object?>(), r => Read(table, r, columns)).ConfigureAwait(false);
            }

            public async Task<IReadOnlyList<WireRow>> RowsAsync(SchemaTable table) =>
                await db.QueryAsync(tx, $"SELECT {Select(table.Columns)} FROM {T(table.Name)} ORDER BY {string.Join(", ", table.PrimaryKey.Select(Q))}", Array.Empty<object?>(),
                    r => Read(table, r, table.Columns)).ConfigureAwait(false);

            public Task ChangeKeyAsync(SchemaTable table, WireRow from, WireRow to)
            {
                var set = string.Join(", ", table.PrimaryKey.Select((k, i) => $"{Q(k)} = @p{i}"));
                var setArgs = table.PrimaryKey.Select(k => db.ToDb(table.Column(k)?.Type, to.TryGetValue(k, out var v) ? v : null));
                var w = Where(table, from, table.PrimaryKey.Count);
                return db.ExecAsync(tx, $"UPDATE {T(table.Name)} SET {set} WHERE {w.Sql}", setArgs.Concat(w.Args).ToArray());
            }

            public Task ReplaceValueAsync(SchemaTable table, string column, object? from, object? to)
            {
                var type = table.Column(column)?.Type;
                return db.ExecAsync(tx, $"UPDATE {T(table.Name)} SET {Q(column)} = @p0 WHERE {Q(column)} = @p1", db.ToDb(type, to), db.ToDb(type, from));
            }

            public Task AddOutboxAsync(string table, string rowId, PushChange change) =>
                db.ExecAsync(tx, $"INSERT INTO {T("_sl_outbox")} (tbl, row_id, change) VALUES (@p0, @p1, @p2)", table, rowId, change.ToJson());

            public async Task<IReadOnlyList<OutboxEntry>> OutboxAsync(OutboxFilter f)
            {
                var where = new List<string>();
                var args = new List<object?>();
                void Add(string column, string? value)
                {
                    if (value == null) return;
                    where.Add($"{column} = @p{args.Count}");
                    args.Add(value);
                }
                Add("tbl", f.Table);
                Add("row_id", f.RowId);
                Add("batch_id", f.BatchId);
                if (f.Unsent) where.Add("batch_id IS NULL");
                var sql = db.SelectOutboxSql(where.Count > 0 ? " WHERE " + string.Join(" AND ", where) : "", f.Limit);
                return await db.QueryAsync(tx, sql, args, r => new OutboxEntry
                {
                    Seq = Convert.ToInt64(r.GetValue(0), System.Globalization.CultureInfo.InvariantCulture),
                    BatchId = r.IsDBNull(1) ? null : r.GetString(1),
                    Table = r.GetString(2),
                    RowId = r.GetString(3),
                    Change = PushChange.FromJson(r.GetString(4)),
                }).ConfigureAwait(false);
            }

            public Task UpdateOutboxAsync(long seq, string rowId, PushChange change) =>
                db.ExecAsync(tx, $"UPDATE {T("_sl_outbox")} SET row_id = @p0, change = @p1 WHERE seq = @p2", rowId, change.ToJson(), seq);

            public async Task DeleteOutboxAsync(IReadOnlyList<long> seqs)
            {
                // A few hundred per statement.
                for (var i = 0; i < seqs.Count; i += 500)
                {
                    var part = seqs.Skip(i).Take(500).Cast<object?>().ToArray();
                    var list = string.Join(", ", part.Select((_, j) => "@p" + j));
                    await db.ExecAsync(tx, $"DELETE FROM {T("_sl_outbox")} WHERE seq IN ({list})", part).ConfigureAwait(false);
                }
            }

            public Task<int> AssignBatchAsync(string batchId, int limit) => db.ExecAsync(tx, db.AssignBatchSql(), batchId, limit);

            public async Task<int> OutboxCountAsync()
            {
                var n = await db.QueryAsync(tx, $"SELECT COUNT(*) FROM {T("_sl_outbox")}", Array.Empty<object?>(), r => Convert.ToInt32(r.GetValue(0), System.Globalization.CultureInfo.InvariantCulture))
                    .ConfigureAwait(false);
                return n[0];
            }
        }
    }
}
