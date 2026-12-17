using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SyncLink.Client
{
    // The device protocol's data (packages/protocol, docs/protocol.md). It may only grow: unknown
    // fields are ignored, unknown schema operations are kept as UnknownSchemaOp.

    /// <summary>Directions of tables and columns.</summary>
    public static class SyncDirection
    {
        public const string ServerToClient = "serverToClient";
        public const string ClientToServer = "clientToServer";
        public const string TwoWay = "twoWay";

        /// <summary>Changes of the device are taken (not serverToClient).</summary>
        public static bool AcceptsFromClient(string direction) => direction != ServerToClient;
    }

    /// <summary>
    /// A database-neutral column type: string (with maxLength), text, int32, int64, float, decimal
    /// (precision, scale), bool, date, datetime, guid, binary.
    /// </summary>
    public sealed class LogicalType
    {
        public string Kind { get; set; } = "text";
        public int? MaxLength { get; set; }
        public int? Precision { get; set; }
        public int? Scale { get; set; }

        public LogicalType Clone() => new LogicalType { Kind = Kind, MaxLength = MaxLength, Precision = Precision, Scale = Scale };

        public override string ToString() =>
            Kind == "string" ? $"string({MaxLength})" : Kind == "decimal" && Precision != null ? $"decimal({Precision}{(Scale != null ? "," + Scale : "")})" : Kind;
    }

    public sealed class SchemaColumn
    {
        public string Name { get; set; } = "";
        public LogicalType Type { get; set; } = new LogicalType();
        /// <summary>The server's database allows NULL here.</summary>
        public bool Nullable { get; set; }
        /// <summary>A row inserted on the device must have a value here.</summary>
        public bool Required { get; set; }
        public string Direction { get; set; } = SyncDirection.TwoWay;

        public SchemaColumn Clone() => new SchemaColumn { Name = Name, Type = Type.Clone(), Nullable = Nullable, Required = Required, Direction = Direction };
    }

    public sealed class SchemaForeignKey
    {
        public List<string> Columns { get; set; } = new List<string>();
        public string RefTable { get; set; } = "";
        public List<string> RefColumns { get; set; } = new List<string>();

        public SchemaForeignKey Clone() => new SchemaForeignKey { Columns = Columns.ToList(), RefTable = RefTable, RefColumns = RefColumns.ToList() };
    }

    public sealed class SchemaTable
    {
        public string Name { get; set; } = "";
        public string Direction { get; set; } = SyncDirection.TwoWay;
        public List<string> PrimaryKey { get; set; } = new List<string>();
        /// <summary>The server assigns the key: rows inserted on the device get a temporary one.</summary>
        public bool ServerAssignedKey { get; set; }
        public List<SchemaColumn> Columns { get; set; } = new List<SchemaColumn>();
        /// <summary>References to other device tables; null: none.</summary>
        public List<SchemaForeignKey>? ForeignKeys { get; set; }

        public SchemaColumn? Column(string name) => Columns.FirstOrDefault(c => c.Name == name);

        public SchemaTable Clone() => new SchemaTable
        {
            Name = Name,
            Direction = Direction,
            PrimaryKey = PrimaryKey.ToList(),
            ServerAssignedKey = ServerAssignedKey,
            Columns = Columns.Select(c => c.Clone()).ToList(),
            ForeignKeys = ForeignKeys?.Select(f => f.Clone()).ToList(),
        };
    }

    /// <summary>The synchronized tables of a device.</summary>
    public sealed class DeviceSchema
    {
        public List<SchemaTable> Tables { get; set; } = new List<SchemaTable>();

        public SchemaTable? Table(string name) => Tables.FirstOrDefault(t => t.Name == name);

        public DeviceSchema Clone() => new DeviceSchema { Tables = Tables.Select(t => t.Clone()).ToList() };
    }

    // --- schema operations ----------------------------------------------------------------------

    /// <summary>One change of the device's tables (docs/protocol.md, "Operations").</summary>
    [JsonConverter(typeof(SchemaOpConverter))]
    public abstract class SchemaOp
    {
        [JsonPropertyOrder(-1)]
        public abstract string Op { get; }
    }

    public sealed class CreateTableOp : SchemaOp
    {
        public override string Op => "createTable";
        public SchemaTable Table { get; set; } = new SchemaTable();
    }

    public sealed class DropTableOp : SchemaOp
    {
        public override string Op => "dropTable";
        public string Table { get; set; } = "";
    }

    public sealed class RenameTableOp : SchemaOp
    {
        public override string Op => "renameTable";
        public string Table { get; set; } = "";
        public string To { get; set; } = "";
    }

    /// <summary>New table settings; <see cref="ForeignKeys"/> null: unchanged.</summary>
    public sealed class AlterTableOp : SchemaOp
    {
        public override string Op => "alterTable";
        public string Table { get; set; } = "";
        public string Direction { get; set; } = SyncDirection.TwoWay;
        public bool ServerAssignedKey { get; set; }
        public List<SchemaForeignKey>? ForeignKeys { get; set; }
    }

    public sealed class AddColumnOp : SchemaOp
    {
        public override string Op => "addColumn";
        public string Table { get; set; } = "";
        public SchemaColumn Column { get; set; } = new SchemaColumn();
    }

    public sealed class DropColumnOp : SchemaOp
    {
        public override string Op => "dropColumn";
        public string Table { get; set; } = "";
        public string Column { get; set; } = "";
    }

    public sealed class RenameColumnOp : SchemaOp
    {
        public override string Op => "renameColumn";
        public string Table { get; set; } = "";
        public string Column { get; set; } = "";
        public string To { get; set; } = "";
    }

    /// <summary>The column's new definition; its name is unchanged.</summary>
    public sealed class AlterColumnOp : SchemaOp
    {
        public override string Op => "alterColumn";
        public string Table { get; set; } = "";
        public SchemaColumn Column { get; set; } = new SchemaColumn();
    }

    /// <summary>An operation newer than this library: applying it fails, and the device loads everything again.</summary>
    public sealed class UnknownSchemaOp : SchemaOp
    {
        private readonly string op;

        public UnknownSchemaOp(string op, JsonElement raw)
        {
            this.op = op;
            Raw = raw;
        }

        public override string Op => op;

        [JsonIgnore]
        public JsonElement Raw { get; }
    }

    internal sealed class SchemaOpConverter : JsonConverter<SchemaOp>
    {
        public override bool CanConvert(Type typeToConvert) => typeToConvert == typeof(SchemaOp);

        public override SchemaOp Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            using var doc = JsonDocument.ParseValue(ref reader);
            var root = doc.RootElement;
            var op = root.TryGetProperty("op", out var o) && o.ValueKind == JsonValueKind.String ? o.GetString()! : "";
            switch (op)
            {
                case "createTable":
                    return root.Deserialize<CreateTableOp>(options)!;
                case "dropTable":
                    return root.Deserialize<DropTableOp>(options)!;
                case "renameTable":
                    return root.Deserialize<RenameTableOp>(options)!;
                case "alterTable":
                    return root.Deserialize<AlterTableOp>(options)!;
                case "addColumn":
                    return root.Deserialize<AddColumnOp>(options)!;
                case "dropColumn":
                    return root.Deserialize<DropColumnOp>(options)!;
                case "renameColumn":
                    return root.Deserialize<RenameColumnOp>(options)!;
                case "alterColumn":
                    return root.Deserialize<AlterColumnOp>(options)!;
                default:
                    return new UnknownSchemaOp(op, root.Clone());
            }
        }

        public override void Write(Utf8JsonWriter writer, SchemaOp value, JsonSerializerOptions options)
        {
            if (value is UnknownSchemaOp unknown) unknown.Raw.WriteTo(writer);
            else JsonSerializer.Serialize(writer, value, value.GetType(), options);
        }
    }

    // --- local changes ---------------------------------------------------------------------------

    /// <summary>A local change in the outbox, as it is pushed (docs/protocol.md, "Sending changes").</summary>
    [JsonConverter(typeof(PushChangeConverter))]
    public abstract class PushChange
    {
        [JsonPropertyOrder(-1)]
        public abstract string Op { get; }
        [JsonPropertyOrder(-1)]
        public string Table { get; set; } = "";
        /// <summary>When the change was made (the device's clock, ISO 8601).</summary>
        public string ChangedAt { get; set; } = "";

        /// <summary>The row it changes: the key columns are in it.</summary>
        public abstract WireRow KeySource();

        public string ToJson() => Json.Serialize(this);

        public static PushChange FromJson(string json) => Json.Deserialize<PushChange>(json) ?? throw new JsonException("No change");
    }

    /// <summary>A new row: every column the device has, the key included.</summary>
    public sealed class InsertChange : PushChange
    {
        public override string Op => "insert";
        public WireRow Row { get; set; } = new WireRow();
        public override WireRow KeySource() => Row;
    }

    /// <summary>Changed columns; <see cref="Base"/>: each one's value before this change.</summary>
    public sealed class UpdateChange : PushChange
    {
        public override string Op => "update";
        public WireRow Key { get; set; } = new WireRow();
        public WireRow Values { get; set; } = new WireRow();
        public WireRow Base { get; set; } = new WireRow();
        public override WireRow KeySource() => Key;
    }

    /// <summary><see cref="Base"/>: the row as the device had it.</summary>
    public sealed class DeleteChange : PushChange
    {
        public override string Op => "delete";
        public WireRow Key { get; set; } = new WireRow();
        public WireRow Base { get; set; } = new WireRow();
        public override WireRow KeySource() => Key;
    }

    internal sealed class PushChangeConverter : JsonConverter<PushChange>
    {
        public override bool CanConvert(Type typeToConvert) => typeToConvert == typeof(PushChange);

        public override PushChange Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            using var doc = JsonDocument.ParseValue(ref reader);
            var root = doc.RootElement;
            var op = root.TryGetProperty("op", out var o) ? o.GetString() : null;
            switch (op)
            {
                case "insert":
                    return root.Deserialize<InsertChange>(options)!;
                case "update":
                    return root.Deserialize<UpdateChange>(options)!;
                case "delete":
                    return root.Deserialize<DeleteChange>(options)!;
                default:
                    throw new JsonException($"Unknown change {op}");
            }
        }

        public override void Write(Utf8JsonWriter writer, PushChange value, JsonSerializerOptions options) =>
            JsonSerializer.Serialize(writer, value, value.GetType(), options);
    }

    // --- requests and answers ------------------------------------------------------------------

    /// <summary>The published profile version a device has.</summary>
    public sealed class SchemaRef
    {
        public string ProfileId { get; set; } = "";
        public int Version { get; set; }
    }

    public sealed class ProfileInfo
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public int Version { get; set; }
    }

    public sealed class DeviceUser
    {
        public string Id { get; set; } = "";
        public string Username { get; set; } = "";
        public string DisplayName { get; set; } = "";
    }

    public sealed class DeviceInfo
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
    }

    /// <summary>The signed-in user and this device.</summary>
    public sealed class SignedIn
    {
        public DeviceUser User { get; set; } = new DeviceUser();
        public DeviceInfo Device { get; set; } = new DeviceInfo();
    }

    internal sealed class LoginResult
    {
        public string Token { get; set; } = "";
        public DeviceInfo Device { get; set; } = new DeviceInfo();
        public DeviceUser User { get; set; } = new DeviceUser();
    }

    internal sealed class HandshakeResult
    {
        public string ServerTime { get; set; } = "";
        public ProfileInfo? Profile { get; set; }
        public bool Reset { get; set; }
        public List<SchemaOp> Ops { get; set; } = new List<SchemaOp>();
        public List<string> Resnapshot { get; set; } = new List<string>();
        public Dictionary<string, string> Tables { get; set; } = new Dictionary<string, string>();
        /// <summary>Tables whose rows depend on more than the row itself; missing from older servers.</summary>
        public List<string>? Verify { get; set; }
        public string? InstallationId { get; set; }
        public long Cursor { get; set; }
        public string Token { get; set; } = "";
    }

    internal sealed class SnapshotResult
    {
        public List<WireRow> Rows { get; set; } = new List<WireRow>();
        public string? Next { get; set; }
    }

    internal sealed class CheckRowsResult
    {
        public List<string> Changed { get; set; } = new List<string>();
    }

    internal sealed class KeysPage
    {
        public string? After { get; set; }
        public List<List<JsonElement>> Keys { get; set; } = new List<List<JsonElement>>();

        /// <summary>The keys as <see cref="Rows.RowId"/> has them.</summary>
        public IEnumerable<string> RowIds() => Keys.Select(k => Json.Serialize(k.Select(Json.ToValue).ToList()));
    }

    internal sealed class KeysResult
    {
        public List<KeysPage> Pages { get; set; } = new List<KeysPage>();
        public string? Next { get; set; }
        public string State { get; set; } = "";
    }

    internal sealed class WireChange
    {
        public string Table { get; set; } = "";
        /// <summary>upsert or delete.</summary>
        public string Op { get; set; } = "";
        public WireRow? Row { get; set; }
        public WireRow? Key { get; set; }
    }

    internal sealed class PullResult
    {
        public List<WireChange> Changes { get; set; } = new List<WireChange>();
        public long Cursor { get; set; }
        public bool More { get; set; }
    }

    /// <summary>A column both sides changed.</summary>
    public sealed class PushConflict
    {
        /// <summary>Device column name; null: a delete of a row the server changed meanwhile.</summary>
        public string? Column { get; set; }
        /// <summary>server, device or manual (the admin decides; the server's value until then).</summary>
        public string Winner { get; set; } = "";
    }

    internal sealed class PushChangeResult
    {
        public string Status { get; set; } = "";
        public string? Reason { get; set; }
        public string? Message { get; set; }
        public WireRow? Key { get; set; }
        public List<PushConflict>? Conflicts { get; set; }
        /// <summary>The answer has a row (null in <see cref="Row"/>: the device must not hold it).</summary>
        public bool HasRow { get; set; }
        public WireRow? Row { get; set; }

        public static PushChangeResult Parse(JsonElement e)
        {
            string? Text(string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            var r = new PushChangeResult { Status = Text("status") ?? "", Reason = Text("reason"), Message = Text("message") };
            if (e.TryGetProperty("key", out var key) && key.ValueKind == JsonValueKind.Object) r.Key = Json.Deserialize<WireRow>(key);
            if (e.TryGetProperty("conflicts", out var c) && c.ValueKind == JsonValueKind.Array) r.Conflicts = Json.Deserialize<List<PushConflict>>(c);
            if (e.TryGetProperty("row", out var row))
            {
                r.HasRow = true;
                r.Row = row.ValueKind == JsonValueKind.Object ? Json.Deserialize<WireRow>(row) : null;
            }
            return r;
        }
    }
}
