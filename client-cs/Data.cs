using System.Text;
using Microsoft.Data.Sqlite;

using System.Text.Json;

namespace Fume;

public static class J
{
    public static JsonElement? Get(JsonElement? obj, string name)
    {
        if (obj is { ValueKind: JsonValueKind.Object } o && o.TryGetProperty(name, out var v)) return v;
        return null;
    }
    public static string? AsString(JsonElement? e) => e is { ValueKind: JsonValueKind.String } v ? v.GetString() : null;
}

public sealed class Row : Dictionary<string, object?>
{
    object? At(string k) => TryGetValue(k, out var v) ? v : null;
    public string S(string k) => At(k) as string ?? "";
    public string? SN(string k) => At(k) as string;
    public long L(string k) => At(k) is long l ? l : 0;
    public long? LN(string k) => At(k) as long?;
}

public sealed class Db : IDisposable
{
    readonly SqliteConnection c;
    public readonly object Gate = new();

    public Db(string file, bool mustExist = false)
    {
        var cs = new SqliteConnectionStringBuilder
        {
            DataSource = file,
            Mode = mustExist ? SqliteOpenMode.ReadWrite : SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
        }.ToString();
        c = new SqliteConnection(cs);
        c.Open();
    }

    SqliteCommand Cmd(string sql, object?[] p)
    {
        var cmd = c.CreateCommand();
        var sb = new StringBuilder();
        int n = 0;
        foreach (var ch in sql)
        {
            if (ch == '?') { sb.Append("@p").Append(n++); } else sb.Append(ch);
        }
        cmd.CommandText = sb.ToString();
        for (int i = 0; i < p.Length; i++) cmd.Parameters.AddWithValue("@p" + i, p[i] ?? DBNull.Value);
        return cmd;
    }

    public void Exec(string sql)
    {
        lock (Gate) { using var cmd = c.CreateCommand(); cmd.CommandText = sql; cmd.ExecuteNonQuery(); }
    }

    public List<Row> All(string sql, params object?[] p)
    {
        lock (Gate)
        {
            using var cmd = Cmd(sql, p);
            using var r = cmd.ExecuteReader();
            var list = new List<Row>();
            while (r.Read())
            {
                var row = new Row();
                for (int i = 0; i < r.FieldCount; i++) row[r.GetName(i)] = r.IsDBNull(i) ? null : r.GetValue(i);
                list.Add(row);
            }
            return list;
        }
    }

    public Row? One(string sql, params object?[] p) => All(sql, p).FirstOrDefault();
    public bool Any(string sql, params object?[] p) => One(sql, p) != null;
    public long Count(string sql, params object?[] p) => One(sql, p)?.Values.FirstOrDefault() is long l ? l : 0;

    public long Run(string sql, params object?[] p)
    {
        lock (Gate)
        {
            using (var cmd = Cmd(sql, p)) cmd.ExecuteNonQuery();
            using var q = c.CreateCommand();
            q.CommandText = "SELECT last_insert_rowid()";
            return (long)q.ExecuteScalar()!;
        }
    }

    public int Changes(string sql, params object?[] p)
    {
        lock (Gate) { using var cmd = Cmd(sql, p); return cmd.ExecuteNonQuery(); }
    }

    public void Tx(Action a)
    {
        lock (Gate)
        {
            using var t = c.BeginTransaction();
            try { a(); t.Commit(); } catch { t.Rollback(); throw; }
        }
    }

    public long UserVersion() => Convert.ToInt64(Scalar("PRAGMA user_version"));
    public void SetUserVersion(long v) => Exec($"PRAGMA user_version = {v}");
    public object? Scalar(string sql)
    {
        lock (Gate) { using var cmd = c.CreateCommand(); cmd.CommandText = sql; return cmd.ExecuteScalar(); }
    }

    public void Dispose()
    {
        try { Exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { }
        c.Dispose();
        SqliteConnection.ClearAllPools();
    }
}
