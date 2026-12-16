using System;
using System.Collections.Generic;
using System.Linq;

namespace SyncLink.Client
{
    /// <summary>
    /// Applies schema operations to a description of the device's tables: what a store does to its
    /// real tables, as a pure function (packages/core applySchemaOps; checked against
    /// packages/protocol/fixtures/schema-ops.json). Throws when an operation does not fit: the client
    /// then starts again from an empty schema.
    /// </summary>
    public static class SchemaOps
    {
        public static DeviceSchema Apply(DeviceSchema schema, IEnumerable<SchemaOp> ops)
        {
            var tables = schema.Tables.Select(t => t.Clone()).ToList();
            int Index(string name)
            {
                var i = tables.FindIndex(t => t.Name == name);
                if (i == -1) throw new InvalidOperationException($"No table {name}");
                return i;
            }
            bool Taken(string name, string? except = null) =>
                tables.Any(t => string.Equals(t.Name, name, StringComparison.OrdinalIgnoreCase) && t.Name != except);

            foreach (var op in ops)
            {
                switch (op)
                {
                    case CreateTableOp c:
                        if (Taken(c.Table.Name)) throw new InvalidOperationException($"Table {c.Table.Name} exists already");
                        tables.Add(c.Table.Clone());
                        break;
                    case DropTableOp d:
                        tables.RemoveAt(Index(d.Table));
                        break;
                    case RenameTableOp r:
                        if (Taken(r.To, r.Table)) throw new InvalidOperationException($"Table {r.To} exists already");
                        tables[Index(r.Table)].Name = r.To;
                        break;
                    case AlterTableOp a:
                    {
                        var t = tables[Index(a.Table)];
                        t.Direction = a.Direction;
                        t.ServerAssignedKey = a.ServerAssignedKey;
                        if (a.ForeignKeys != null) t.ForeignKeys = a.ForeignKeys.Count > 0 ? a.ForeignKeys.Select(f => f.Clone()).ToList() : null;
                        break;
                    }
                    case AddColumnOp a:
                    {
                        var t = tables[Index(a.Table)];
                        if (ColumnTaken(t, a.Column.Name)) throw new InvalidOperationException($"Column {a.Table}.{a.Column.Name} exists already");
                        t.Columns.Add(a.Column.Clone());
                        break;
                    }
                    case DropColumnOp d:
                    {
                        var t = tables[Index(d.Table)];
                        if (t.PrimaryKey.Contains(d.Column)) throw new InvalidOperationException($"Column {d.Table}.{d.Column} is part of the primary key");
                        t.Columns.RemoveAt(ColumnIndex(t, d.Column));
                        break;
                    }
                    case RenameColumnOp r:
                    {
                        var t = tables[Index(r.Table)];
                        if (ColumnTaken(t, r.To, r.Column)) throw new InvalidOperationException($"Column {r.Table}.{r.To} exists already");
                        t.Columns[ColumnIndex(t, r.Column)].Name = r.To;
                        t.PrimaryKey = t.PrimaryKey.Select(n => n == r.Column ? r.To : n).ToList();
                        break;
                    }
                    case AlterColumnOp a:
                    {
                        var t = tables[Index(a.Table)];
                        t.Columns[ColumnIndex(t, a.Column.Name)] = a.Column.Clone();
                        break;
                    }
                    default:
                        throw new InvalidOperationException($"Unknown schema operation {op.Op}");
                }
            }
            return new DeviceSchema { Tables = tables };
        }

        private static int ColumnIndex(SchemaTable t, string name)
        {
            var i = t.Columns.FindIndex(c => c.Name == name);
            if (i == -1) throw new InvalidOperationException($"No column {t.Name}.{name}");
            return i;
        }

        private static bool ColumnTaken(SchemaTable t, string name, string? except = null) =>
            t.Columns.Any(c => string.Equals(c.Name, name, StringComparison.OrdinalIgnoreCase) && c.Name != except);
    }
}
