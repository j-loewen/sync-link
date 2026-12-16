using System;
using System.Collections.Generic;
using System.Threading;
using Microsoft.Data.SqlClient;
using SyncLink.Client.Sqlite;
using SyncLink.Client.SqlServer;

namespace SyncLink.Client.Tests
{
    /// <summary>
    /// The stores every store and client test runs with: memory, SQLite in memory, and SQL Server when
    /// TEST_DB=mssql (TEST_DB_HOST, TEST_DB_PORT, TEST_DB_USER, TEST_DB_PASSWORD as for the Node tests).
    /// SQL Server: one database per test run, a schema per store.
    /// </summary>
    internal static class TestStores
    {
        public static IEnumerable<object[]> Names()
        {
            yield return new object[] { "memory" };
            yield return new object[] { "sqlite" };
            if (SqlServer != null) yield return new object[] { "sqlserver" };
        }

        public static IClientStore Make(string name)
        {
            switch (name)
            {
                case "memory":
                    return new MemoryStore();
                case "sqlite":
                    return new SqliteStore("Data Source=:memory:");
                case "sqlserver":
                    return new SqlServerStore(Database.Value, "s" + Interlocked.Increment(ref schemas));
                default:
                    throw new ArgumentException(name);
            }
        }

        private static int schemas;

        /// <summary>The server's connection string (master); null when TEST_DB is not mssql.</summary>
        public static readonly string? SqlServer = MakeServer();

        private static string? MakeServer()
        {
            if (Environment.GetEnvironmentVariable("TEST_DB") != "mssql") return null;
            var host = Environment.GetEnvironmentVariable("TEST_DB_HOST") ?? throw new InvalidOperationException("TEST_DB is mssql: set TEST_DB_HOST");
            var port = Environment.GetEnvironmentVariable("TEST_DB_PORT") ?? "1433";
            var user = Environment.GetEnvironmentVariable("TEST_DB_USER") ?? "sa";
            var password = Environment.GetEnvironmentVariable("TEST_DB_PASSWORD") ?? "Sync-link-dev1";
            return new SqlConnectionStringBuilder
            {
                DataSource = $"{host},{port}",
                UserID = user,
                Password = password,
                InitialCatalog = "master",
                TrustServerCertificate = true,
            }.ConnectionString;
        }

        /// <summary>A database of this test run, dropped when the run ends.</summary>
        private static readonly Lazy<string> Database = new Lazy<string>(() =>
        {
            var name = $"sl_dotnet_{Guid.NewGuid():N}";
            // The test host does not always wait for ProcessExit: earlier runs' databases go here.
            Run(SqlServer!, @"DECLARE @sql nvarchar(max) = N'';
                SELECT @sql += N'ALTER DATABASE ' + QUOTENAME(name) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ' + QUOTENAME(name) + N'; '
                FROM sys.databases WHERE name LIKE N'sl[_]dotnet[_]%' AND create_date < DATEADD(hour, -1, GETDATE());
                EXEC (@sql)");
            Run(SqlServer!, $"CREATE DATABASE [{name}]");
            AppDomain.CurrentDomain.ProcessExit += (_, __) =>
            {
                SqlConnection.ClearAllPools();
                Run(SqlServer!, $"ALTER DATABASE [{name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{name}]");
            };
            return new SqlConnectionStringBuilder(SqlServer) { InitialCatalog = name }.ConnectionString;
        });

        public static void Run(string connectionString, string sql)
        {
            using var c = new SqlConnection(connectionString);
            c.Open();
            using var cmd = c.CreateCommand();
            cmd.CommandText = sql;
            cmd.ExecuteNonQuery();
        }
    }
}
