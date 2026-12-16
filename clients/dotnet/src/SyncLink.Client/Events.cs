using System.Collections.Generic;

namespace SyncLink.Client
{
    /// <summary>A pushed change the server did not apply as sent.</summary>
    public sealed class ChangeOutcome
    {
        public string Table { get; set; } = "";
        /// <summary>insert, update or delete.</summary>
        public string Op { get; set; } = "";
        public WireRow Key { get; set; } = new WireRow();
        /// <summary>conflict or rejected.</summary>
        public string Status { get; set; } = "";
        public List<PushConflict>? Conflicts { get; set; }
        /// <summary>Why it was rejected: outside_filter, not_writable, row_deleted, invalid_value, key_change, unknown_table, db_error.</summary>
        public string? Reason { get; set; }
        public string? Message { get; set; }
    }

    public sealed class SyncReport
    {
        /// <summary>The profile version the device has now; null: the user has no profile.</summary>
        public ProfileInfo? Profile { get; set; }
        /// <summary>The device dropped its tables and built them again (another profile, ...).</summary>
        public bool Reset { get; set; }
        /// <summary>Changes sent.</summary>
        public int Pushed { get; set; }
        /// <summary>Conflicts and refused changes of those sent.</summary>
        public List<ChangeOutcome> Outcomes { get; } = new List<ChangeOutcome>();
        /// <summary>Tables loaded completely.</summary>
        public List<string> Loaded { get; } = new List<string>();
        /// <summary>Changes received by pull.</summary>
        public int Pulled { get; set; }
        /// <summary>Tables whose rows changed (loaded, pulled or by pushed results).</summary>
        public List<string> ChangedTables { get; set; } = new List<string>();
    }

    /// <summary>What <see cref="SyncClient.Subscribe"/> reports. Raised on the thread that did the work.</summary>
    public abstract class ClientEvent
    {
    }

    /// <summary>A sync run starts.</summary>
    public sealed class SyncingEvent : ClientEvent
    {
    }

    public sealed class SyncedEvent : ClientEvent
    {
        public SyncedEvent(SyncReport report) => Report = report;

        public SyncReport Report { get; }
    }

    /// <summary>A sync run failed, or the live connection ended for good.</summary>
    public sealed class SyncErrorEvent : ClientEvent
    {
        public SyncErrorEvent(SyncException error) => Error = error;

        public SyncException Error { get; }
    }

    /// <summary>The device's tables changed: refresh views.</summary>
    public sealed class SchemaChangedEvent : ClientEvent
    {
        public SchemaChangedEvent(DeviceSchema schema) => Schema = schema;

        public DeviceSchema Schema { get; }
    }

    public sealed class LiveStateEvent : ClientEvent
    {
        public LiveStateEvent(LiveState state) => State = state;

        public LiveState State { get; }
    }
}
