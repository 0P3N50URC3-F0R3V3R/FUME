using System.Net;
using System.Text;

namespace Fume;

public static class H
{
    public static string E(object? s) => s == null ? "" : WebUtility.HtmlEncode(Convert.ToString(s, System.Globalization.CultureInfo.InvariantCulture)).Replace("'", "&#039;");
    public static string Attr(bool on, string text) => on ? text : "";
}

public static class Log
{
    static readonly object gate = new();
    public static string Dir = "";
    // fume.log -> fume_<timestamp>.log at each start; with the current one at most maxFiles remain.
    public static void Rotate(int maxFiles)
    {
        try
        {
            var old = Directory.GetFiles(Dir, "fume_*.log").Where(f => System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(f), @"^fume_[\d-]+\.log$")).Order(StringComparer.OrdinalIgnoreCase).ToList();
            var current = Path.Combine(Dir, "fume.log");
            if (File.Exists(current))
            {
                var rotated = Path.Combine(Dir, $"fume_{DateTime.UtcNow:yyyy-MM-dd-HH-mm-ss}.log");
                File.Move(current, rotated, true);
                old.Add(rotated);
            }
            foreach (var f in old.Take(Math.Max(0, old.Count - (maxFiles - 1)))) File.Delete(f);
        }
        catch { }
    }
    static void Write(string level, string msg)
    {
        try
        {
            lock (gate)
            {
                Directory.CreateDirectory(Dir);
                File.AppendAllText(Path.Combine(Dir, "fume.log"), $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {level}: {msg}\n");
            }
        }
        catch { }
    }
    public static void Info(string m) => Write("INFO", m);
    public static void Warn(string m) => Write("WARN", m);
    public static void Error(string m) => Write("ERROR", m);
    public static void Debug(string m) => Write("DEBUG", m);
}

public static class Util
{
    public static long Now() => DateTimeOffset.UtcNow.ToUnixTimeSeconds();
}
