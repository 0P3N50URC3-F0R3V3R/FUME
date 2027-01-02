namespace Fume;

public enum Phase { NotChecked, Checking, Checked, Cancelled }

public sealed class BoardRow
{
    static readonly HashSet<string> ChunkCodes = ["chunk-missing", "chunk-size", "chunk-corrupt"];

    internal BoardRow(string appid, string name, string kind, bool active, long size, bool stray)
    {
        Appid = appid;
        Name = name;
        Kind = kind;
        Active = active;
        Size = size;
        Stray = stray;
    }

    public string Appid { get; }
    public string Name { get; internal set; }
    public string Kind { get; internal set; }
    public bool Active { get; internal set; }
    public long Size { get; internal set; }
    public bool Stray { get; }
    public string? Folder { get; internal set; }
    public string Location { get; internal set; } = DepotLocation.Main;
    public Phase Phase { get; internal set; }
    internal List<FindingMsg> Findings { get; } = [];

    public IReadOnlyList<FindingMsg> Found => Findings;
    public bool Repairable => !Stray && Findings.Any(f => f.Fix is not ("none" or "prune"));

    public string Status => Phase switch
    {
        Phase.NotChecked => "not checked",
        Phase.Checking => "checking",
        Phase.Cancelled => "cancelled",
        _ => Verdict(),
    };

    string Verdict()
    {
        if (Findings.Any(f => f.Code == "storage-unavailable")) return "unavailable";
        var bad = Findings.Where(f => ChunkCodes.Contains(f.Code)).Select(f => f.Hash ?? f.Path ?? f.Detail).Distinct().Count();
        if (bad > 0) return $"{bad} {(bad == 1 ? "chunk" : "chunks")} bad - {(Active ? "repair hides it" : "hidden")}";
        return Findings.Count > 0 ? "needs attention" : "OK";
    }
}

// What the Verify tab shows: one row per game of the list plus one per folder no game owns, and the state of a run in progress.
// Fed only with what the tool says, it holds no depot logic.
public sealed class ScanBoard
{
    readonly List<BoardRow> rows = [];
    readonly Dictionary<string, BoardRow> byAppid = new(StringComparer.Ordinal);
    readonly HashSet<BoardRow> finished = [];
    HashSet<string>? scope;
    bool ended;

    public IReadOnlyList<BoardRow> Rows => rows;
    public BoardRow? Current { get; private set; }
    public int Index { get; private set; }
    public int Count { get; private set; }
    public long DepotDone { get; private set; }
    public long DepotTotal { get; private set; }

    public event Action? Reset;
    public event Action<BoardRow>? Changed;
    public event Action<BoardRow>? Added;

    public BoardRow? Row(string appid) => byAppid.GetValueOrDefault(appid);

    // Every depot counts the same, whatever its size: depot lines, not database rows, since a folder with no row is one too.
    public double Fraction
    {
        get
        {
            if (ended) return 1;
            if (Index == 0 || Count == 0) return 0;
            return Math.Min(1, (Index - 1 + (DepotTotal > 0 ? (double)DepotDone / DepotTotal : 0)) / Count);
        }
    }

    public void SetGames(IReadOnlyList<Game> games)
    {
        var known = rows.Where(r => !r.Stray).ToDictionary(r => r.Appid, StringComparer.Ordinal);
        var strays = rows.Where(r => r.Stray && !games.Any(g => g.Appid == r.Appid)).ToList();
        rows.Clear();
        byAppid.Clear();
        foreach (var g in games)
        {
            if (!known.TryGetValue(g.Appid, out var row)) row = new BoardRow(g.Appid, g.Name, g.Kind, g.Active, g.Size, false);
            row.Name = g.Name;
            row.Kind = g.Kind;
            row.Active = g.Active;
            row.Size = g.Size;
            row.Folder = g.Folder;
            row.Location = g.Location;
            rows.Add(row);
            byAppid[row.Appid] = row;
        }
        foreach (var s in strays)
        {
            rows.Add(s);
            byAppid[s.Appid] = s;
        }
        Reset?.Invoke();
    }

    // apps are the games the run is about, null for all of them; a scan of all forgets the folders of the last one.
    public void Begin(IEnumerable<string>? apps = null)
    {
        scope = apps is null ? null : new HashSet<string>(apps, StringComparer.Ordinal);
        finished.Clear();
        Current = null;
        Index = Count = 0;
        DepotDone = DepotTotal = 0;
        ended = false;
        if (apps is null && rows.RemoveAll(r => r.Stray) > 0)
        {
            byAppid.Clear();
            foreach (var r in rows) byAppid[r.Appid] = r;
            Reset?.Invoke();
        }
    }

    public void Apply(Message message)
    {
        switch (message)
        {
            case Start start:
                Count = start.Total;
                break;
            case Depot depot:
                Finish();
                Index = depot.I;
                Count = depot.N;
                DepotDone = DepotTotal = 0;
                var existing = Row(depot.Appid);
                var row = existing ?? Stray(depot.Appid, depot.Name);
                row.Findings.Clear();
                row.Phase = Phase.Checking;
                Current = row;
                if (existing is null) Added?.Invoke(row);
                else Changed?.Invoke(row);
                break;
            case Progress progress when Current?.Appid == progress.Appid && progress.Total > 0:
                DepotDone = progress.Done;
                DepotTotal = progress.Total;
                break;
            case FindingMsg finding:
                var owner = Row(finding.Appid);
                var found = owner ?? Stray(finding.Appid, "");
                found.Findings.Add(finding);
                if (found.Stray) found.Folder ??= finding.Folder;
                if (owner is null) Added?.Invoke(found);
                break;
            case Done:
                Finish();
                ended = Count > 0;
                break;
        }
    }

    // After a cancel every game of the run that was not finished is "cancelled", what it had before is no answer any more. A run
    // that just stopped (the tool failed) only takes back the game it was in: the others are as they were.
    public void Stop(bool cancelled)
    {
        if (cancelled)
        {
            foreach (var row in rows)
            {
                if (finished.Contains(row) || (scope is not null && !scope.Contains(row.Appid))) continue;
                row.Findings.Clear();
                row.Phase = Phase.Cancelled;
                Changed?.Invoke(row);
            }
        }
        else if (Current is { } open)
        {
            open.Findings.Clear();
            open.Phase = Phase.NotChecked;
            Changed?.Invoke(open);
        }
        Current = null;
    }

    BoardRow Stray(string appid, string name)
    {
        var row = new BoardRow(appid, name, "folder", false, 0, true);
        rows.Add(row);
        byAppid[appid] = row;
        return row;
    }

    void Finish()
    {
        if (Current is not { } row) return;
        row.Phase = Phase.Checked;
        finished.Add(row);
        Current = null;
        Changed?.Invoke(row);
    }
}
