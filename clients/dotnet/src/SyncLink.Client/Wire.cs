using System;
using System.Globalization;
using System.Text.RegularExpressions;

namespace SyncLink.Client
{
    /// <summary>
    /// Values on the wire, by logical type (docs/protocol.md, "Values"): string, text, date, datetime, time
    /// are strings; int32 and float numbers; int64 a number while it is a safe integer (±2^53), else a
    /// decimal string; decimal a string (exact); bool true/false; guid a lower-case string; binary base64.
    /// In .NET a wire value is a string, long, double, bool or null.
    /// </summary>
    public static class Wire
    {
        /// <summary>2^53 - 1: larger integers are not exact as JSON numbers in JavaScript.</summary>
        public const long MaxSafeInteger = 9007199254740991;

        private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;

        /// <summary>
        /// The canonical form of an untyped value: integers as long (as text beyond ±2^53), whole
        /// doubles as long, decimal as text.
        /// </summary>
        public static object? Normalize(object? value)
        {
            switch (value)
            {
                case null:
                case DBNull _:
                    return null;
                case string _:
                case bool _:
                    return value;
                case long l:
                    return Safe(l);
                case int i:
                    return (long)i;
                case short s:
                    return (long)s;
                case byte b:
                    return (long)b;
                case sbyte sb:
                    return (long)sb;
                case ushort us:
                    return (long)us;
                case uint ui:
                    return (long)ui;
                case ulong ul:
                    return ul <= long.MaxValue ? Safe((long)ul) : ul.ToString(Invariant);
                case double d:
                    return Number(d);
                case float f:
                    // 1.1f is 1.100000023841858 as a double; its shortest text is what was meant.
                    return Number(double.Parse(f.ToString("R", Invariant), Invariant));
                case decimal m:
                    return m.ToString(Invariant);
                default:
                    throw new ArgumentException($"Not a wire value: {value.GetType().Name}");
            }
        }

        private static object Safe(long l) => l >= -MaxSafeInteger && l <= MaxSafeInteger ? l : (object)l.ToString(Invariant);

        private static object Number(double d)
        {
            if (double.IsNaN(d) || double.IsInfinity(d)) return d.ToString(Invariant);
            if (Math.Floor(d) == d && Math.Abs(d) <= MaxSafeInteger) return (long)d;
            return d;
        }

        /// <summary>
        /// A value of the app as the wire value of a column: Guid, DateTime, DateTimeOffset, DateOnly,
        /// TimeSpan, TimeOnly, decimal, byte[] and all number types become what the column's type sends. Strings stay as
        /// they are. A value that does not fit is left for <see cref="Check"/> to refuse.
        /// </summary>
        public static object? FromApp(LogicalType type, object? value)
        {
            switch (value)
            {
                case null:
                case DBNull _:
                    return null;
                case string _:
                case bool _:
                    return value;
                case Guid g:
                    return g.ToString("D");
                case byte[] bytes:
                    return Convert.ToBase64String(bytes);
                case TimeSpan ts:
                    return FormatTime(ts);
                case DateTimeOffset dto:
                    if (type.Kind == "time") return FormatTime(dto.TimeOfDay);
                    return type.Kind == "date" ? dto.ToString("yyyy'-'MM'-'dd", Invariant) : FormatDateTime(dto.DateTime, dto.Offset);
                case DateTime dt:
                    if (type.Kind == "time") return FormatTime(dt.TimeOfDay);
                    if (type.Kind == "date") return dt.ToString("yyyy'-'MM'-'dd", Invariant);
                    return FormatDateTime(dt, dt.Kind == DateTimeKind.Utc ? TimeSpan.Zero : dt.Kind == DateTimeKind.Local ? TimeZoneInfo.Local.GetUtcOffset(dt) : (TimeSpan?)null);
#if NET6_0_OR_GREATER
                case DateOnly d:
                    return d.ToString("yyyy'-'MM'-'dd", Invariant);
                case TimeOnly t:
                    return FormatTime(t.ToTimeSpan());
#endif
                case decimal m:
                    if (type.Kind == "float") return Number((double)m);
                    if ((type.Kind == "int32" || type.Kind == "int64") && m == decimal.Truncate(m) && m >= long.MinValue && m <= long.MaxValue) return Safe((long)m);
                    return m.ToString(Invariant);
                case double d when type.Kind == "decimal":
                    return d.ToString("R", Invariant);
                case float f when type.Kind == "decimal":
                    return f.ToString("R", Invariant);
                case Enum e:
                    return Safe(Convert.ToInt64(e, Invariant));
            }
            if (type.Kind == "decimal" && value is IFormattable number && IsInteger(value)) return number.ToString(null, Invariant);
            if (IsInteger(value) || value is double || value is float) return Normalize(value);
            return value is IFormattable f2 ? f2.ToString(null, Invariant) : value.ToString();
        }

        private static bool IsInteger(object value) =>
            value is long || value is int || value is short || value is byte || value is sbyte || value is ushort || value is uint || value is ulong;

        /// <summary>"2026-12-16T10:00:00", with fractions only when there are, and the offset when known.</summary>
        internal static string FormatDateTime(DateTime dt, TimeSpan? offset)
        {
            var s = dt.ToString("yyyy'-'MM'-'dd'T'HH':'mm':'ss", Invariant);
            var fraction = dt.Ticks % TimeSpan.TicksPerSecond;
            if (fraction != 0) s += "." + fraction.ToString("D7", Invariant).TrimEnd('0');
            if (offset == null) return s;
            if (offset.Value == TimeSpan.Zero) return s + "Z";
            var o = offset.Value;
            return s + (o < TimeSpan.Zero ? "-" : "+") + Math.Abs(o.Hours).ToString("D2", Invariant) + ":" + Math.Abs(o.Minutes).ToString("D2", Invariant);
        }

        /// <summary>"08:30:00", with fractions only when there are (durations of a day and more: "26:00:00").</summary>
        internal static string FormatTime(TimeSpan t)
        {
            var ticks = Math.Abs(t.Ticks);
            var s = (t.Ticks < 0 ? "-" : "") + (ticks / TimeSpan.TicksPerHour).ToString("D2", Invariant)
                + ":" + (ticks / TimeSpan.TicksPerMinute % 60).ToString("D2", Invariant) + ":" + (ticks / TimeSpan.TicksPerSecond % 60).ToString("D2", Invariant);
            var fraction = ticks % TimeSpan.TicksPerSecond;
            return fraction == 0 ? s : s + "." + fraction.ToString("D7", Invariant).TrimEnd('0');
        }

        private static TimeSpan ParseTime(string s)
        {
            var m = TimeText.Match(s);
            if (!m.Success) throw new FormatException($"Not a time: {s}");
            long Part(int i) => m.Groups[i].Success ? long.Parse(m.Groups[i].Value, Invariant) : 0;
            var fraction = m.Groups[5].Success ? long.Parse(m.Groups[5].Value.PadRight(7, '0').Substring(0, 7), Invariant) : 0;
            var ticks = Part(2) * TimeSpan.TicksPerHour + Part(3) * TimeSpan.TicksPerMinute + Part(4) * TimeSpan.TicksPerSecond + fraction;
            return new TimeSpan(m.Groups[1].Length > 0 ? -ticks : ticks);
        }

        /// <summary>A moment as JavaScript's toISOString writes it (the protocol's changedAt and clientTime).</summary>
        public static string Iso(DateTimeOffset moment) =>
            moment.UtcDateTime.ToString("yyyy'-'MM'-'dd'T'HH':'mm':'ss'.'fff'Z'", Invariant);

        private static readonly Regex DateTimeWithSpace = new Regex(@"^(\d{4}-\d\d-\d\d) (\d\d:)", RegexOptions.CultureInvariant);
        private static readonly Regex TimeText = new Regex(@"^(-?)(\d{1,4}):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?$", RegexOptions.CultureInvariant);
        private static readonly Regex TimeZeros = new Regex(@"^(-?\d+:\d\d:\d\d)(?:\.0+|(\.\d*[1-9])0+)$", RegexOptions.CultureInvariant);
        private static readonly Regex Digits = new Regex(@"^-?\d+$", RegexOptions.CultureInvariant);

        /// <summary>
        /// A value read from a local database as the wire value of its column (stores use it). It
        /// takes what ADO.NET readers return: numbers, strings, byte[], DateTime, TimeSpan, Guid, bool.
        /// </summary>
        public static object? FromDb(LogicalType type, object? value)
        {
            switch (value)
            {
                case null:
                case DBNull _:
                    return null;
                case byte[] bytes:
                    return Convert.ToBase64String(bytes);
                case Guid g:
                    return g.ToString("D");
                case TimeSpan ts:
                    return FormatTime(ts);
                case DateTime dt:
                    return type.Kind == "date" ? dt.ToString("yyyy'-'MM'-'dd", Invariant) : FormatDateTime(dt, dt.Kind == DateTimeKind.Utc ? TimeSpan.Zero : (TimeSpan?)null);
                case DateTimeOffset dto:
                    return type.Kind == "date" ? dto.ToString("yyyy'-'MM'-'dd", Invariant) : FormatDateTime(dto.DateTime, dto.Offset);
            }
            switch (type.Kind)
            {
                case "int32":
                case "int64":
                    if (value is string si) return IntegerText(si);
                    if (value is decimal mi) return mi == decimal.Truncate(mi) ? Safe((long)mi) : Normalize(mi);
                    return value is bool bi ? (bi ? 1L : 0L) : Normalize(value);
                case "float":
                    if (value is string sf) return NumberText(sf);
                    if (value is decimal mf) return Number((double)mf);
                    return value is bool bf ? (bf ? 1L : 0L) : Normalize(value);
                case "decimal":
                    switch (value)
                    {
                        case string sd:
                            return sd;
                        case double d:
                            return d.ToString("R", Invariant);
                        case float f:
                            return f.ToString("R", Invariant);
                        case IFormattable n:
                            return n.ToString(null, Invariant);
                        default:
                            return value.ToString();
                    }
                case "bool":
                    return ToBool(value);
                case "guid":
                    return Text(value).ToLowerInvariant();
                case "datetime":
                    return DateTimeWithSpace.Replace(Text(value), "$1T$2");
                case "time":
                    return TimeZeros.Replace(Text(value), "$1$2");
                default:
                    return value is bool b ? b : (object)Text(value);
            }
        }

        private static string Text(object value)
        {
            switch (value)
            {
                case double d:
                    return d.ToString("R", Invariant);
                case float f:
                    return f.ToString("R", Invariant);
                case IFormattable n:
                    return n.ToString(null, Invariant);
                default:
                    return value.ToString() ?? "";
            }
        }

        private static object IntegerText(string s) =>
            Digits.IsMatch(s) && long.TryParse(s, NumberStyles.AllowLeadingSign, Invariant, out var l) ? Safe(l) : s;

        private static object NumberText(string s) =>
            s.Trim().Length > 0 && double.TryParse(s, NumberStyles.Float, Invariant, out var d) && !double.IsInfinity(d) ? Number(d) : s;

        private static object ToBool(object value)
        {
            switch (value)
            {
                case bool b:
                    return b;
                case string _:
                    break;
                case IConvertible n:
                    try
                    {
                        return Convert.ToDouble(n, Invariant) != 0;
                    }
                    catch (FormatException)
                    {
                        break;
                    }
            }
            var s = Text(value).Trim().ToLowerInvariant();
            if (s == "1" || s == "true" || s == "t" || s == "yes" || s == "y") return true;
            if (s == "0" || s == "false" || s == "f" || s == "no" || s == "n") return false;
            return Text(value);
        }

        /// <summary>A wire value as a .NET type (<see cref="WireRow.Get{T}"/>).</summary>
        public static T? ToType<T>(object? value)
        {
            if (value == null) return default;
            var type = Nullable.GetUnderlyingType(typeof(T)) ?? typeof(T);
            if (type.IsInstanceOfType(value) && type != typeof(object)) return (T)value;
            object result;
            if (type == typeof(object)) result = value;
            else if (type == typeof(string)) result = Text(value);
            else if (type == typeof(Guid)) result = Guid.Parse(Text(value));
            else if (type == typeof(byte[])) result = Convert.FromBase64String(Text(value));
            else if (type == typeof(TimeSpan)) result = ParseTime(Text(value));
            else if (type == typeof(DateTimeOffset)) result = DateTimeOffset.Parse(Text(value), Invariant, DateTimeStyles.AssumeUniversal);
            else if (type == typeof(DateTime)) result = DateTime.Parse(Text(value), Invariant, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);
#if NET6_0_OR_GREATER
            else if (type == typeof(DateOnly)) result = DateOnly.ParseExact(Text(value), "yyyy-MM-dd", Invariant);
            else if (type == typeof(TimeOnly)) result = TimeOnly.FromTimeSpan(ParseTime(Text(value)));
#endif
            else if (type == typeof(decimal)) result = value is string ds ? decimal.Parse(ds, NumberStyles.Float, Invariant) : Convert.ToDecimal(value, Invariant);
            else if (type == typeof(bool)) result = value is bool bv ? bv : Convert.ToDouble(value, Invariant) != 0;
            else result = value is string s ? Convert.ChangeType(decimal.Parse(s, NumberStyles.Float, Invariant), type, Invariant) : Convert.ChangeType(value, type, Invariant);
            return (T)result;
        }

        // --- checks -------------------------------------------------------------------------

        private static readonly Regex GuidPattern = new Regex(@"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", RegexOptions.CultureInvariant);
        private static readonly Regex DatePattern = new Regex(@"^(\d{4})-(\d\d)-(\d\d)$", RegexOptions.CultureInvariant);
        private static readonly Regex DateTimePattern = new Regex(@"^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(:(\d\d)(\.\d{1,9})?)?(Z|[+-]\d\d:?\d\d)?$", RegexOptions.CultureInvariant);
        private static readonly Regex TimePattern = new Regex(@"^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?$", RegexOptions.CultureInvariant);
        private static readonly Regex Base64Pattern = new Regex(@"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$", RegexOptions.CultureInvariant);
        private static readonly Regex DecimalPattern = new Regex(@"^([+-]?)(\d*)(?:\.(\d*))?$", RegexOptions.CultureInvariant);

        /// <summary>
        /// Why a wire value does not fit its column's type; null when it fits (or is null). Clients refuse
        /// such local writes before storing them (packages/protocol/fixtures/wire-values.json).
        /// </summary>
        public static string? Check(LogicalType type, object? value)
        {
            if (value == null) return null;
            string Expected(string what) => $"expected {what}, got {Json.Serialize(value)}";
            switch (type.Kind)
            {
                case "string":
                    if (!(value is string str)) return Expected("a string");
                    return type.MaxLength != null && CodePoints(str) > type.MaxLength ? $"longer than {type.MaxLength} characters" : null;
                case "text":
                    return value is string ? null : Expected("a string");
                case "int32":
                    return value is long i && i >= int.MinValue && i <= int.MaxValue ? null : Expected("a 32-bit integer");
                case "int64":
                    if (value is long l) return l >= -MaxSafeInteger && l <= MaxSafeInteger ? null : Expected("an integer (a string of digits beyond ±2^53)");
                    if (value is double) return Expected("an integer (a string of digits beyond ±2^53)");
                    return value is string ls && Digits.IsMatch(ls) && long.TryParse(ls, NumberStyles.AllowLeadingSign, Invariant, out _) ? null : Expected("a 64-bit integer");
                case "float":
                    return value is long || (value is double d && !double.IsNaN(d) && !double.IsInfinity(d)) ? null : Expected("a number");
                case "decimal":
                {
                    var text = value is long dl ? dl.ToString(Invariant) : value is double dd ? dd.ToString("R", Invariant) : value as string;
                    var c = text == null ? null : CanonicalDecimal(text);
                    if (c == null) return Expected("a decimal number");
                    var parts = c.TrimStart('-').Split('.');
                    var integer = parts[0];
                    var fraction = parts.Length > 1 ? parts[1] : "";
                    if (type.Scale != null && fraction.Length > type.Scale) return $"more than {type.Scale} decimal places";
                    if (type.Precision != null && (integer == "0" ? 0 : integer.Length) > type.Precision - (type.Scale ?? 0))
                        return $"too large for decimal({type.Precision},{type.Scale ?? 0})";
                    return null;
                }
                case "bool":
                    return value is bool ? null : Expected("true or false");
                case "guid":
                    return value is string g && GuidPattern.IsMatch(g) ? null : Expected("a guid");
                case "date":
                {
                    var m = value is string ds ? DatePattern.Match(ds) : null;
                    if (m == null || !m.Success) return Expected("a date (YYYY-MM-DD)");
                    return ValidDate(m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value) ? null : Expected("a valid date");
                }
                case "datetime":
                {
                    var m = value is string ts ? DateTimePattern.Match(ts) : null;
                    var ok = m != null && m.Success && ValidDate(m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value)
                        && int.Parse(m.Groups[4].Value, Invariant) <= 23 && int.Parse(m.Groups[5].Value, Invariant) <= 59
                        && (!m.Groups[7].Success || int.Parse(m.Groups[7].Value, Invariant) <= 59);
                    return ok ? null : Expected("a date and time (ISO 8601)");
                }
                case "time":
                    return value is string tod && TimePattern.IsMatch(tod) ? null : Expected("a time of day (HH:MM:SS)");
                case "binary":
                    return value is string b && Base64Pattern.IsMatch(b) ? null : Expected("base64");
                default:
                    // A type newer than this library: the server checks it.
                    return null;
            }
        }

        private static bool ValidDate(string year, string month, string day)
        {
            var y = int.Parse(year, Invariant);
            var mo = int.Parse(month, Invariant);
            var d = int.Parse(day, Invariant);
            return y >= 1 && mo >= 1 && mo <= 12 && d >= 1 && d <= DateTime.DaysInMonth(y, mo);
        }

        /// <summary>Characters as JavaScript counts them in [...text]: code points.</summary>
        private static int CodePoints(string s)
        {
            var n = 0;
            for (var i = 0; i < s.Length; i++, n++)
                if (char.IsHighSurrogate(s[i]) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) i++;
            return n;
        }

        /// <summary>"0024.500" → "24.5", "-0.0" → "0"; null when it is not a plain decimal number.</summary>
        public static string? CanonicalDecimal(string text)
        {
            var t = text.Trim();
            if (t.IndexOf('e') >= 0 || t.IndexOf('E') >= 0)
            {
                if (!double.TryParse(t, NumberStyles.Float, Invariant, out var d) || double.IsInfinity(d) || double.IsNaN(d)) return null;
                return CanonicalDecimal(d.ToString("F20", Invariant));
            }
            var m = DecimalPattern.Match(t);
            if (!m.Success || (m.Groups[2].Value.Length == 0 && m.Groups[3].Value.Length == 0)) return null;
            var integer = m.Groups[2].Value.TrimStart('0');
            if (integer.Length == 0) integer = "0";
            var fraction = m.Groups[3].Value.TrimEnd('0');
            var abs = fraction.Length > 0 ? integer + "." + fraction : integer;
            return m.Groups[1].Value == "-" && abs != "0" ? "-" + abs : abs;
        }

        /// <summary>Whether two wire values are the same (numbers by value).</summary>
        public static bool Same(object? a, object? b)
        {
            a = Normalize(a);
            b = Normalize(b);
            if (a == null || b == null) return a == null && b == null;
            if (a is long la && b is double db) return la == db;
            if (a is double da && b is long lb) return da == lb;
            return a.Equals(b);
        }
    }
}
