namespace Fume;

// What the tray shows, worked out from a snapshot taken once a second (port of core/traystatus.js).
public sealed class TrayStatus(Func<long> now, Func<string, string> t)
{
    public sealed record Download(long Id, string Name, string Status, long Total, long Done, int? Pct, string AppId, string? Phase);
    public sealed record Upload(string AppId, string Name, string Status, long Total, long Sent, bool Check);
    public sealed record Snapshot(List<Download> Downloads, List<Upload> Uploads, string Connection, long Unread, bool Focused);
    public sealed record Notice(string Text, string Page);
    public sealed record Result(string Color, bool Dot, string Tooltip, List<Notice> Notices);
    public sealed record MenuRow(string Kind, string Name, int? Pct, string? Label);
    sealed record Job(string Key, string Kind, string Name, string Status, bool Check, bool Running, int? Pct, long Id = 0, string AppId = "", string? Phase = null);

    const int TooltipMax = 127, OfflineMs = 10_000, MenuRows = 5;
    static readonly Dictionary<string, string> Labels = new() { ["queued"] = "queued", ["verifying"] = "Verifying", ["checking"] = "Verifying", ["extracting"] = "Unpacking", ["unpacking"] = "Unpacking" };

    Dictionary<string, string>? previous;
    long? offlineSince;
    bool finished;
    readonly HashSet<string> failed = [];

    public (List<MenuRow> Rows, int More) Menu { get; private set; } = ([], 0);

    static int? Percent(long done, long total) => total > 0 ? (int)Math.Min(100, done * 100 / total) : null;

    public static string TextBar(int? pct)
    {
        var filled = ((pct ?? 0) + 5) / 10;
        return new string('█', filled) + new string('░', 10 - filled);
    }

    static string Short(string name, int max) => name.Length > max ? name[..(max - 1)] + "…" : name;

    static List<Job> Jobs(Snapshot s) =>
    [
        .. s.Downloads.Select(d => new Job("d:" + d.Id, "down", d.Name, d.Status, false, d.Status is "downloading" or "verifying" or "extracting", d.Pct ?? Percent(d.Done, d.Total), d.Id, d.AppId, d.Phase)),
        .. s.Uploads.Select(u => new Job("u:" + u.AppId, "up", u.Name, u.Status, u.Check, u.Status is "unpacking" or "uploading" or "retrying" or "finishing", Percent(u.Sent, u.Total))),
    ];

    List<Notice> Events(List<Job> list, bool focused)
    {
        var notices = new List<Notice>();
        foreach (var job in list)
        {
            if (previous == null || previous.GetValueOrDefault(job.Key) == job.Status) continue;
            var error = job.Status == "error";
            var done = job.Kind == "down" ? job.Status == "complete" : job.Status == "done" && !job.Check;
            if (!error && !done) continue;
            if (error) failed.Add(job.Key);
            if (focused) continue;
            if (done) finished = true;
            var what = $"{(job.Kind == "down" ? "download" : "upload")} {(error ? "failed" : "finished")}";
            notices.Add(new Notice($"{job.Name}: {t(what)}", job.Kind == "down" ? "downloads" : "uploads"));
        }
        previous = new();
        foreach (var job in list) previous[job.Key] = job.Status;
        // Installing or verifying again adds a row and leaves the failed one behind.
        bool Superseded(string key)
        {
            var old = list.First(j => j.Key == key);
            return old.Kind == "down" && list.Any(j => j.Kind == "down" && j.AppId == old.AppId && j.Id > old.Id);
        }
        failed.RemoveWhere(key => previous.GetValueOrDefault(key) != "error" || Superseded(key));
        return notices;
    }

    string Tooltip(List<Job> list, bool offline)
    {
        string Build(int max)
        {
            var lines = new List<string>();
            foreach (var (kind, arrow) in new[] { ("down", "↓"), ("up", "↑") })
            {
                var running = list.FirstOrDefault(j => j.Kind == kind && j.Running);
                var queued = list.Count(j => j.Kind == kind && j.Status == "queued");
                var parts = new List<string>();
                if (running != null) parts.Add(Short(running.Name, max) + (running.Pct is { } pct ? $" {pct}%" : ""));
                if (queued > 0) parts.Add($"{queued} {t("queued")}");
                if (parts.Count > 0) lines.Add($"{arrow} {string.Join(" · ", parts)}");
            }
            if (offline) lines.Add(t("No connection to server"));
            else if (failed.Count > 0) lines.Add($"{failed.Count} {t("failed")}");
            return string.Join("\n", lines);
        }
        var max = 40;
        var text = Build(max);
        while (text.Length > TooltipMax && max > 8) text = Build(--max);
        if (text.Length > TooltipMax) text = text[..TooltipMax];
        return text.Length > 0 ? text : "FUME";
    }

    public Result Tick(Snapshot snapshot)
    {
        var list = Jobs(snapshot);
        var notices = Events(list, snapshot.Focused);
        if (snapshot.Focused) finished = false;
        if (snapshot.Connection != "offline") offlineSince = null;
        else offlineSince ??= now();
        var offline = offlineSince is { } since && now() - since >= OfflineMs;

        var waiting = list.Where(j => j.Running || j.Status == "queued").ToList();
        var ordered = waiting.Where(j => j.Running).Concat(waiting.Where(j => !j.Running));
        Menu = (ordered.Take(MenuRows).Select(j => new MenuRow(j.Kind, j.Name, j.Running ? j.Pct : null, (j.Running ? Labels.GetValueOrDefault(j.Phase ?? "") : null) ?? Labels.GetValueOrDefault(j.Status))).ToList(), Math.Max(0, waiting.Count - MenuRows));

        var color = failed.Count > 0 || offline ? "red" : finished ? "flash" : waiting.Count > 0 ? "orange" : "blue";
        return new Result(color, snapshot.Unread > 0, Tooltip(list, offline), notices);
    }

    public void Seen(string what)
    {
        if (what == "window") finished = false;
        var prefix = what == "downloads" ? "d:" : what == "uploads" ? "u:" : null;
        if (prefix != null) failed.RemoveWhere(key => key.StartsWith(prefix));
    }
}
