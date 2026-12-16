using System.Collections.Generic;
using System.Data.Common;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.Data.Sqlite;
using SyncLink.Client.Data;

namespace SyncLink.Client.Sqlite
{
    /// <summary>
    /// A client store in a SQLite file (Microsoft.Data.Sqlite). The synchronized tables are ordinary
    /// tables with their device names: the app reads them with SQL (its own connection to the file,
    /// or <see cref="DbStore.Connection"/> while the client is idle) and writes through the client.
    /// int32, int64 and bool are INTEGER (bool 0/1), float REAL, binary BLOB, everything else TEXT.
    /// </summary>
    public sealed class SqliteStore : DbStore
    {
        /// <param name="connectionString">e.g. "Data Source=sync.db"; "Data Source=:memory:" for tests.</param>
        public SqliteStore(string connectionString) : base(new SqliteConnection(connectionString), ownsConnection: true)
        {
        }

        /// <summary>On a connection of the app's (the store does not close it).</summary>
        public SqliteStore(SqliteConnection connection) : base(connection, ownsConnection: false)
        {
        }

        protected override async Task PrepareConnectionAsync()
        {
            var source = ((SqliteConnection)Connection).DataSource;
            if (string.IsNullOrEmpty(source) || source == ":memory:") return;
            // Readers (the app) don't wait for the client's writes, nor the other way round.
            using var cmd = Connection.CreateCommand();
            cmd.CommandText = "PRAGMA journal_mode = WAL";
            await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
        }

        // BEGIN IMMEDIATE: the write lock at once, not at the first write (no deadlock with another writer).
        protected override DbTransaction BeginTransaction() => ((SqliteConnection)Connection).BeginTransaction(deferred: false);

        protected override string Quote(string name) => "\"" + name.Replace("\"", "\"\"") + "\"";

        protected override string SqlType(LogicalType type, bool key)
        {
            switch (type.Kind)
            {
                case "int32":
                case "int64":
                case "bool":
                    return "INTEGER";
                case "float":
                    return "REAL";
                case "binary":
                    return "BLOB";
                default:
                    return "TEXT";
            }
        }

        protected override IEnumerable<string> SetupSql() => new[]
        {
            "CREATE TABLE IF NOT EXISTS _sl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            @"CREATE TABLE IF NOT EXISTS _sl_outbox (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                batch_id TEXT,
                tbl TEXT NOT NULL,
                row_id TEXT NOT NULL,
                change TEXT NOT NULL
              )",
            "CREATE INDEX IF NOT EXISTS _sl_outbox_row ON _sl_outbox (tbl, row_id)",
            "CREATE INDEX IF NOT EXISTS _sl_outbox_batch ON _sl_outbox (batch_id)",
        };

        protected override string SetMetaSql() =>
            "INSERT INTO _sl_meta (key, value) VALUES (@p0, @p1) ON CONFLICT (key) DO UPDATE SET value = excluded.value";

        protected override string UpsertSql(SchemaTable table, IReadOnlyList<SchemaColumn> columns)
        {
            var names = string.Join(", ", columns.Select(c => Quote(c.Name)));
            var values = string.Join(", ", columns.Select((_, i) => "@p" + i));
            var set = columns.Where(c => !table.PrimaryKey.Contains(c.Name)).Select(c => $"{Quote(c.Name)} = excluded.{Quote(c.Name)}").ToList();
            return $"INSERT INTO {TableName(table.Name)} ({names}) VALUES ({values}) ON CONFLICT ({string.Join(", ", table.PrimaryKey.Select(Quote))}) DO "
                + (set.Count > 0 ? "UPDATE SET " + string.Join(", ", set) : "NOTHING");
        }

        protected override string SelectOutboxSql(string where, int? limit) =>
            $"SELECT seq, batch_id, tbl, row_id, change FROM _sl_outbox{where} ORDER BY seq{(limit != null ? " LIMIT " + limit.Value : "")}";

        protected override string AssignBatchSql() =>
            "UPDATE _sl_outbox SET batch_id = @p0 WHERE seq IN (SELECT seq FROM _sl_outbox WHERE batch_id IS NULL ORDER BY seq LIMIT @p1)";

        protected override string RenameTableSql(string from, string to) => $"ALTER TABLE {Quote(from)} RENAME TO {Quote(to)}";

        protected override string RenameColumnSql(string table, string from, string to) => $"ALTER TABLE {Quote(table)} RENAME COLUMN {Quote(from)} TO {Quote(to)}";

        protected override string AddColumnSql(string table, string definition) => $"ALTER TABLE {Quote(table)} ADD COLUMN {definition}";
    }
}
