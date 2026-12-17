using System;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SyncLink.Client
{
    /// <summary>JSON as the protocol has it: camelCase names, missing instead of null for optional fields.</summary>
    public static class Json
    {
        public static readonly JsonSerializerOptions Options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        };

        public static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Options);

        public static T? Deserialize<T>(string json) => JsonSerializer.Deserialize<T>(json, Options);

        public static T? Deserialize<T>(JsonElement json) => json.Deserialize<T>(Options);

        /// <summary>A required value of an answer; a missing one is a bad response.</summary>
        internal static T Required<T>(JsonElement json, string what) where T : class
        {
            T? value;
            try
            {
                value = json.Deserialize<T>(Options);
            }
            catch (JsonException e)
            {
                throw new SyncException("bad_response", $"The server's {what} answer cannot be read: {e.Message}");
            }
            return value ?? throw new SyncException("bad_response", $"The server's {what} answer is empty");
        }

        /// <summary>Reads one wire value (string, number, true/false, null).</summary>
        internal static object? ReadValue(ref Utf8JsonReader reader)
        {
            switch (reader.TokenType)
            {
                case JsonTokenType.Null:
                    return null;
                case JsonTokenType.True:
                    return true;
                case JsonTokenType.False:
                    return false;
                case JsonTokenType.String:
                    return reader.GetString();
                case JsonTokenType.Number:
                    if (reader.TryGetInt64(out var l)) return Wire.Normalize(l);
                    return Wire.Normalize(reader.GetDouble());
                default:
                    throw new JsonException($"A wire value must be a string, a number, true, false or null, not {reader.TokenType}");
            }
        }

        /// <summary>One wire value of an answer.</summary>
        internal static object? ToValue(JsonElement e)
        {
            switch (e.ValueKind)
            {
                case JsonValueKind.Null:
                    return null;
                case JsonValueKind.True:
                    return true;
                case JsonValueKind.False:
                    return false;
                case JsonValueKind.String:
                    return e.GetString();
                case JsonValueKind.Number:
                    return e.TryGetInt64(out var l) ? Wire.Normalize(l) : Wire.Normalize(e.GetDouble());
                default:
                    throw new SyncException("bad_response", $"A key value must be a string, a number, true, false or null, not {e.ValueKind}");
            }
        }

        internal static void WriteValue(Utf8JsonWriter writer, object? value)
        {
            switch (Wire.Normalize(value))
            {
                case null:
                    writer.WriteNullValue();
                    break;
                case string s:
                    writer.WriteStringValue(s);
                    break;
                case bool b:
                    writer.WriteBooleanValue(b);
                    break;
                case long l:
                    writer.WriteNumberValue(l);
                    break;
                case double d:
                    writer.WriteNumberValue(d);
                    break;
                default:
                    throw new InvalidOperationException("unreachable");
            }
        }
    }

    /// <summary>
    /// A row or a key by device column names, with wire values (docs/protocol.md, "Values"):
    /// <c>string</c>, <c>long</c>, <c>double</c>, <c>bool</c> or <c>null</c>. decimal, big int64,
    /// date, datetime, guid are strings; binary is base64. <see cref="Get{T}"/> reads them as .NET types.
    /// </summary>
    [JsonConverter(typeof(WireRowConverter))]
    public sealed class WireRow : System.Collections.Generic.Dictionary<string, object?>
    {
        public WireRow() : base(StringComparer.Ordinal) { }

        public WireRow(System.Collections.Generic.IDictionary<string, object?> values) : base(StringComparer.Ordinal)
        {
            foreach (var kv in values) this[kv.Key] = Wire.Normalize(kv.Value);
        }

        /// <summary>A copy with the values of <paramref name="other"/> set over these.</summary>
        public WireRow With(WireRow? other)
        {
            var copy = new WireRow(this);
            if (other != null) foreach (var kv in other) copy[kv.Key] = kv.Value;
            return copy;
        }

        /// <summary>
        /// A value as a .NET type: string, long, int, double, decimal, bool, Guid, DateTime,
        /// DateTimeOffset, TimeSpan, byte[] (from base64), or a nullable of them. Missing or null: default.
        /// </summary>
        public T? Get<T>(string column) => TryGetValue(column, out var v) ? Wire.ToType<T>(v) : default;

        public override string ToString() => Json.Serialize(this);
    }

    internal sealed class WireRowConverter : JsonConverter<WireRow>
    {
        public override WireRow Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            if (reader.TokenType != JsonTokenType.StartObject) throw new JsonException("A row must be an object");
            var row = new WireRow();
            while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)
            {
                var name = reader.GetString()!;
                reader.Read();
                row[name] = Json.ReadValue(ref reader);
            }
            return row;
        }

        public override void Write(Utf8JsonWriter writer, WireRow value, JsonSerializerOptions options)
        {
            writer.WriteStartObject();
            foreach (var kv in value)
            {
                writer.WritePropertyName(kv.Key);
                Json.WriteValue(writer, kv.Value);
            }
            writer.WriteEndObject();
        }
    }
}
