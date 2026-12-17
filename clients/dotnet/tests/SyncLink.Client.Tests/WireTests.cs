using System;
using Xunit;

namespace SyncLink.Client.Tests
{
    public class WireTests
    {
        private static LogicalType T(string kind, int? maxLength = null, int? precision = null, int? scale = null) =>
            new LogicalType { Kind = kind, MaxLength = maxLength, Precision = precision, Scale = scale };

        [Fact]
        public void NormalizesNumbers()
        {
            Assert.Equal(5L, Wire.Normalize(5));
            Assert.Equal(2L, Wire.Normalize(2.0));
            Assert.Equal(1.5, Wire.Normalize(1.5));
            Assert.Equal(1.1, Wire.Normalize(1.1f));
            Assert.Equal("9007199254740993", Wire.Normalize(9007199254740993L));
            Assert.Equal("24.90", Wire.Normalize(24.90m));
        }

        [Fact]
        public void TakesTheAppsValuesForEachType()
        {
            var id = Guid.Parse("6F1C2A7E-3B0D-4C47-9A51-0D6F7B2E9C11");
            Assert.Equal("6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11", Wire.FromApp(T("guid"), id));
            Assert.Equal("2026-12-20", Wire.FromApp(T("date"), new DateTime(2026, 12, 20, 15, 0, 0)));
            Assert.Equal("2026-12-20T15:30:00Z", Wire.FromApp(T("datetime"), new DateTime(2026, 12, 20, 15, 30, 0, DateTimeKind.Utc)));
            Assert.Equal("2026-12-20T15:30:00.25", Wire.FromApp(T("datetime"), new DateTime(2026, 12, 20, 15, 30, 0, 250, DateTimeKind.Unspecified)));
            Assert.Equal("2026-12-20T15:30:00+01:00", Wire.FromApp(T("datetime"), new DateTimeOffset(2026, 12, 20, 15, 30, 0, TimeSpan.FromHours(1))));
            Assert.Equal("08:30:00", Wire.FromApp(T("time"), new TimeSpan(8, 30, 0)));
            Assert.Equal("08:30:00.25", Wire.FromApp(T("time"), new TimeSpan(0, 8, 30, 0, 250)));
            Assert.Equal("15:30:00", Wire.FromApp(T("time"), new DateTime(2026, 12, 20, 15, 30, 0)));
#if NET6_0_OR_GREATER
            Assert.Equal("08:30:00", Wire.FromApp(T("time"), new TimeOnly(8, 30)));
#endif
            // A duration is no time of day.
            Assert.NotNull(Wire.Check(T("time"), Wire.FromApp(T("time"), TimeSpan.FromHours(26))));
            Assert.Equal("24.90", Wire.FromApp(T("decimal", precision: 10, scale: 2), 24.90m));
            Assert.Equal("12", Wire.FromApp(T("decimal"), 12));
            Assert.Equal(7L, Wire.FromApp(T("int32"), 7m));
            Assert.Equal("AAEC/w==", Wire.FromApp(T("binary"), new byte[] { 0, 1, 2, 255 }));
            Assert.Equal("9223372036854775807", Wire.FromApp(T("int64"), long.MaxValue));
            Assert.Null(Wire.Check(T("int64"), Wire.FromApp(T("int64"), long.MaxValue)));
            // A value that does not fit is refused by the check, not changed.
            Assert.NotNull(Wire.Check(T("int32"), Wire.FromApp(T("int32"), new DateTime(2026, 1, 1))));
        }

        [Fact]
        public void ReadsDatabaseValuesAsTheServerSendsThem()
        {
            Assert.Equal("2026-12-15T10:00:00", Wire.FromDb(T("datetime"), "2026-12-15 10:00:00"));
            Assert.Equal(true, Wire.FromDb(T("bool"), 1L));
            Assert.Equal(false, Wire.FromDb(T("bool"), "n"));
            Assert.Equal("9007199254740993", Wire.FromDb(T("int64"), 9007199254740993L));
            Assert.Equal(42L, Wire.FromDb(T("int32"), "42"));
            Assert.Equal("2.5", Wire.FromDb(T("text"), 2.5));
            Assert.Equal("6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11", Wire.FromDb(T("guid"), Guid.Parse("6F1C2A7E-3B0D-4C47-9A51-0D6F7B2E9C11")));
            Assert.Equal("2026-12-20", Wire.FromDb(T("date"), new DateTime(2026, 12, 20)));
            Assert.Equal("08:30:00", Wire.FromDb(T("time"), "08:30:00.0000000"));
            Assert.Equal("08:30:00.5", Wire.FromDb(T("time"), new TimeSpan(0, 8, 30, 0, 500)));
            Assert.Equal("-26:00:00", Wire.FromDb(T("time"), TimeSpan.FromHours(-26)));
        }

        [Fact]
        public void GivesRowValuesAsNetTypes()
        {
            var row = new WireRow { ["id"] = "6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11", ["price"] = "24.90", ["n"] = 5L, ["on"] = "2026-12-20", ["pic"] = "AAEC/w==", ["opens"] = "08:30:00.5", ["lasts"] = "-26:00:00" };
            Assert.Equal(new TimeSpan(0, 8, 30, 0, 500), row.Get<TimeSpan>("opens"));
            Assert.Equal(TimeSpan.FromHours(-26), row.Get<TimeSpan?>("lasts"));
#if NET6_0_OR_GREATER
            Assert.Equal(new TimeOnly(8, 30, 0, 500), row.Get<TimeOnly>("opens"));
#endif
            Assert.Equal(Guid.Parse("6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11"), row.Get<Guid>("id"));
            Assert.Equal(24.90m, row.Get<decimal>("price"));
            Assert.Equal(5, row.Get<int>("n"));
            Assert.Equal(5.0, row.Get<double?>("n"));
            Assert.Equal(new DateTime(2026, 12, 20), row.Get<DateTime>("on"));
            Assert.Equal(new byte[] { 0, 1, 2, 255 }, row.Get<byte[]>("pic"));
            Assert.Null(row.Get<string>("missing"));
        }

        [Fact]
        public void WritesTimesLikeJavaScript() =>
            Assert.Equal("2026-12-16T10:00:00.120Z", Wire.Iso(new DateTimeOffset(2026, 12, 16, 11, 0, 0, 120, TimeSpan.FromHours(1))));
    }
}
