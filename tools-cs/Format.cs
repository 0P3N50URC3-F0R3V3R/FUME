namespace Fume;

public static class Format
{
    // As the tools write sizes, so the window and the report agree.
    public static string Bytes(long size)
    {
        if (size < 1024) return $"{size} B";
        string[] units = ["KB", "MB", "GB", "TB"];
        var n = (double)size;
        var i = -1;
        do { n /= 1024; i++; } while (n >= 1024 && i < units.Length - 1);
        return $"{n:0.0} {units[i]}";
    }

    public static string Duration(TimeSpan span)
    {
        var seconds = (long)Math.Ceiling(span.TotalSeconds);
        var h = seconds / 3600;
        var m = seconds % 3600 / 60;
        var s = seconds % 60;
        return h > 0 ? $"{h}:{m:00}:{s:00}" : $"{m}:{s:00}";
    }
}
