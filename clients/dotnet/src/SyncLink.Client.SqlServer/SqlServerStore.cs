using System;
using System.Collections.Generic;
using System.Data.Common;
using System.Linq;
using Microsoft.Data.SqlClient;
using SyncLink.Client.Data;

namespace SyncLink.Client.SqlServer
{
    /// <summary>
    /// A client store in a SQL Server database (2016 or later, LocalDB and Express included), by
    /// connection string. The synchronized tables are ordinary tables in <c>schema</c> (dbo by
    /// default) with their device names; the app reads them with SQL and writes through the client.
    /// Values come back as the server sent them: datetime is kept as text (nvarchar(40), with its
    /// offset), decimal without a precision as nvarchar(100); decimal(p,s) columns give their value
    /// in canonical form ("24.9" for 24.90).
    /// </summary>
    public sealed class SqlServerStore : DbStore
    {
        private readonly string schema;

        /// <param name="connectionString">The local database, e.g. "Server=(localdb)\\MSSQLLocalDB;Database=FieldApp;Integrated Security=true".</param>
        /// <param name="schema">Where the tables go; created if missing.</param>
        public SqlServerStore(string connectionString, string schema = "dbo") : base(new SqlConnection(connectionString), ownsConnection: true)
        {
            this.schema = schema;
        }

        /// <summary>On a connection of the app's (the store does not close it).</summary>
        public SqlServerStore(SqlConnection connection, string schema = "dbo") : base(connection, ownsConnection: false)
        {
            this.schema = schema;
        }

        /// <summary>The schema the tables are in (the app queries them there).</summary>
        public string Schema => schema;

        protected override string Quote(string name) => "[" + name.Replace("]", "]]") + "]";

        protected override string TableName(string name) => Quote(schema) + "." + Quote(name);

        private static string Literal(string text) => "N'" + text.Replace("'", "''") + "'";

        protected override string SqlType(LogicalType type, bool key)
        {
            // Key columns must fit an index (900 bytes): no (max) types there.
            var text = key ? "nvarchar(450)" : "nvarchar(max)";
            switch (type.Kind)
            {
                case "string":
                    return type.MaxLength != null && type.MaxLength <= (key ? 450 : 4000) ? $"nvarchar({type.MaxLength})" : text;
                case "int32":
                    return "int";
                case "int64":
                    return "bigint";
                case "float":
                    return "float";
                case "bool":
                    return "bit";
                case "decimal":
                    return type.Precision != null && type.Precision <= 38 ? $"decimal({type.Precision},{type.Scale ?? 0})" : "nvarchar(100)";
                case "date":
                    return "date";
                case "datetime":
                    // As sent (with or without offset): the client compares it with the server's value.
                    return "nvarchar(40)";
                case "time":
                    // As sent: MySQL's TIME also holds durations, which the type time does not.
                    return "nvarchar(20)";
                case "guid":
                    return "uniqueidentifier";
                case "binary":
                    return key ? "varbinary(900)" : "varbinary(max)";
                default:
                    return text;
            }
        }

        protected override IEnumerable<string> SetupSql()
        {
            var meta = TableName("_sl_meta");
            var outbox = TableName("_sl_outbox");
            return new[]
            {
                $"IF SCHEMA_ID({Literal(schema)}) IS NULL EXEC({Literal("CREATE SCHEMA " + Quote(schema))})",
                $"IF OBJECT_ID({Literal(meta)}, N'U') IS NULL CREATE TABLE {meta} ([key] nvarchar(200) NOT NULL PRIMARY KEY, [value] nvarchar(max) NOT NULL)",
                $@"IF OBJECT_ID({Literal(outbox)}, N'U') IS NULL
                   BEGIN
                     CREATE TABLE {outbox} (
                       seq bigint IDENTITY(1,1) NOT NULL PRIMARY KEY,
                       batch_id nvarchar(100) NULL,
                       tbl nvarchar(128) NOT NULL,
                       row_id nvarchar(450) NOT NULL,
                       change nvarchar(max) NOT NULL
                     );
                     CREATE INDEX [_sl_outbox_row] ON {outbox} (tbl, row_id);
                     CREATE INDEX [_sl_outbox_batch] ON {outbox} (batch_id);
                   END",
            };
        }

        protected override string SetMetaSql()
        {
            var meta = TableName("_sl_meta");
            return $"UPDATE {meta} SET [value] = @p1 WHERE [key] = @p0; IF @@ROWCOUNT = 0 INSERT INTO {meta} ([key], [value]) VALUES (@p0, @p1)";
        }

        protected override string UpsertSql(SchemaTable table, IReadOnlyList<SchemaColumn> columns)
        {
            var t = TableName(table.Name);
            var param = columns.Select((c, i) => (c.Name, P: "@p" + i)).ToList();
            var where = string.Join(" AND ", param.Where(p => table.PrimaryKey.Contains(p.Name)).Select(p => $"{Quote(p.Name)} = {p.P}"));
            var insert = $"INSERT INTO {t} ({string.Join(", ", param.Select(p => Quote(p.Name)))}) VALUES ({string.Join(", ", param.Select(p => p.P))})";
            var set = param.Where(p => !table.PrimaryKey.Contains(p.Name)).Select(p => $"{Quote(p.Name)} = {p.P}").ToList();
            if (set.Count == 0) return $"IF NOT EXISTS (SELECT 1 FROM {t} WHERE {where}) {insert}";
            return $"UPDATE {t} SET {string.Join(", ", set)} WHERE {where}; IF @@ROWCOUNT = 0 {insert}";
        }

        protected override string SelectOutboxSql(string where, int? limit) =>
            $"SELECT {(limit != null ? $"TOP ({limit.Value}) " : "")}seq, batch_id, tbl, row_id, change FROM {TableName("_sl_outbox")}{where} ORDER BY seq";

        protected override string AssignBatchSql()
        {
            var outbox = TableName("_sl_outbox");
            return $"UPDATE {outbox} SET batch_id = @p0 WHERE seq IN (SELECT TOP (@p1) seq FROM {outbox} WHERE batch_id IS NULL ORDER BY seq)";
        }

        protected override string RenameTableSql(string from, string to) => $"EXEC sp_rename {Literal(TableName(from))}, {Literal(to)}";

        protected override string RenameColumnSql(string table, string from, string to) =>
            $"EXEC sp_rename {Literal(TableName(table) + "." + Quote(from))}, {Literal(to)}, N'COLUMN'";

        protected override object? ToDb(LogicalType? type, object? value)
        {
            if (type != null && value is string s)
            {
                if (type.Kind == "guid" && Guid.TryParse(s, out var g)) return g;
                // SQL Server converts the text exactly (also beyond .NET's decimal).
                if (type.Kind == "decimal") return s;
            }
            return base.ToDb(type, value);
        }

        protected override object? ReadValue(DbDataReader reader, int ordinal, SchemaColumn column)
        {
            if (reader.IsDBNull(ordinal)) return null;
            // decimal(38, x) can be larger than .NET's decimal: as text, in the canonical form (24.90 is "24.9"),
            // whatever the column's scale; the server compares decimals by value.
            if (reader.GetFieldType(ordinal) == typeof(decimal)) return Wire.CanonicalDecimal(((SqlDataReader)reader).GetSqlDecimal(ordinal).ToString());
            return reader.GetValue(ordinal);
        }
    }
}
