using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using Xunit;

namespace SyncLink.Client.Tests
{
    /// <summary>The conformance cases of packages/protocol/fixtures, shared with the TypeScript client.</summary>
    public class FixtureTests
    {
        private static JsonElement Load(string name)
        {
            var file = Path.Combine(AppContext.BaseDirectory, "fixtures", name);
            using var doc = JsonDocument.Parse(File.ReadAllText(file));
            return doc.RootElement.Clone();
        }

        public static IEnumerable<object[]> SchemaCases() =>
            Load("schema-ops.json").GetProperty("cases").EnumerateArray().Select(c => new object[] { c.GetProperty("name").GetString()! });

        private static string Normalized(DeviceSchema s) =>
            Json.Serialize(s.Tables.OrderBy(t => t.Name, StringComparer.Ordinal).Select(t =>
            {
                var c = t.Clone();
                c.Columns = c.Columns.OrderBy(x => x.Name, StringComparer.Ordinal).ToList();
                return c;
            }).ToList());

        [Theory]
        [MemberData(nameof(SchemaCases))]
        public void SchemaOpsFixture(string name)
        {
            var c = Load("schema-ops.json").GetProperty("cases").EnumerateArray().First(x => x.GetProperty("name").GetString() == name);
            var from = Json.Deserialize<DeviceSchema>(c.GetProperty("from"))!;
            var to = Json.Deserialize<DeviceSchema>(c.GetProperty("to"))!;
            var ops = Json.Deserialize<List<SchemaOp>>(c.GetProperty("ops"))!;
            Assert.DoesNotContain(ops, op => op is UnknownSchemaOp);
            Assert.Equal(Normalized(to), Normalized(Client.SchemaOps.Apply(from, ops)));
        }

        [Fact]
        public void HasSchemaCases() => Assert.True(SchemaCases().Count() > 5);

        public static IEnumerable<object[]> ValueCases() =>
            Load("wire-values.json").GetProperty("cases").EnumerateArray().Select((c, i) => new object[] { i, Json.Deserialize<LogicalType>(c.GetProperty("type"))!.ToString() });

        [Theory]
        [MemberData(nameof(ValueCases))]
        public void WireValues(int index, string type)
        {
            var c = Load("wire-values.json").GetProperty("cases")[index];
            var t = Json.Deserialize<LogicalType>(c.GetProperty("type"))!;
            Assert.Equal(type, t.ToString());
            foreach (var v in c.GetProperty("valid").EnumerateArray())
                Assert.True(Wire.Check(t, Value(v)) == null, $"{type}: {v.GetRawText()} fits, but: {Wire.Check(t, Value(v))}");
            foreach (var v in c.GetProperty("invalid").EnumerateArray())
                Assert.True(Wire.Check(t, Value(v)) != null, $"{type}: {v.GetRawText()} does not fit");
            Assert.Null(Wire.Check(t, null));
        }

        private static object? Value(JsonElement e) => Json.Deserialize<WireRow>(JsonDocument.Parse("{\"v\":" + e.GetRawText() + "}").RootElement)!["v"];

        [Fact]
        public void KeepsOperationsItDoesNotKnow()
        {
            var ops = Json.Deserialize<List<SchemaOp>>("[{\"op\":\"addIndex\",\"table\":\"t\"},{\"op\":\"dropTable\",\"table\":\"t\"}]")!;
            Assert.IsType<UnknownSchemaOp>(ops[0]);
            Assert.Equal("addIndex", ops[0].Op);
            Assert.Throws<InvalidOperationException>(() => SchemaOpsApply(ops));
            Assert.Equal("{\"op\":\"dropTable\",\"table\":\"t\"}", Json.Serialize(ops[1]));
        }

        private static DeviceSchema SchemaOpsApply(IEnumerable<SchemaOp> ops) =>
            Client.SchemaOps.Apply(new DeviceSchema { Tables = { new SchemaTable { Name = "t", PrimaryKey = { "id" } } } }, ops);
    }
}
