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
