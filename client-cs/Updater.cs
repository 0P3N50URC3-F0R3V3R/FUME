using System.Diagnostics;
using System.IO.Compression;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Fume;

// Updater of the C# programs. The file is compiled into the client and the server (and the tests); it is the C#
// twin of client-electron/core/updater.js. The contract is docs/updates.md.
public sealed class UpdateException(string message) : Exception(message);

public sealed record UpdateAvailable(string Version, bool Prerelease, string Notes, long Size, string AssetUrl, string Sha256);

public sealed record UpdateCheck(string Current, UpdateAvailable? Available, long? CheckedAt, string? Error);

public sealed record UpdateProgress(string State, int Pct, string? Error);

public sealed record UpdateSettings(string Mode, bool Prerelease);

public sealed class SemVer
{
    static readonly Regex Pattern = new(@"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$");

    public BigInteger[] Core { get; }
    public string[] Pre { get; }

    SemVer(BigInteger[] core, string[] pre) { Core = core; Pre = pre; }

    public static SemVer? Parse(string? text)
    {
        if (text == null) return null;
        var m = Pattern.Match(text.StartsWith('v') ? text[1..] : text);
        return m.Success
            ? new SemVer([BigInteger.Parse(m.Groups[1].Value), BigInteger.Parse(m.Groups[2].Value), BigInteger.Parse(m.Groups[3].Value)], m.Groups[4].Success ? m.Groups[4].Value.Split('.') : [])
            : null;
    }

    public static int Compare(SemVer x, SemVer y)
    {
        for (var i = 0; i < 3; i++) if (x.Core[i] != y.Core[i]) return x.Core[i] < y.Core[i] ? -1 : 1;
        if (x.Pre.Length == 0 || y.Pre.Length == 0) return x.Pre.Length == y.Pre.Length ? 0 : x.Pre.Length > 0 ? -1 : 1;
        for (var i = 0; i < Math.Min(x.Pre.Length, y.Pre.Length); i++)
        {
            string p = x.Pre[i], q = y.Pre[i];
            if (p == q) continue;
            bool pn = p.All(char.IsAsciiDigit), qn = q.All(char.IsAsciiDigit);
            if (pn && qn) return BigInteger.Parse(p) < BigInteger.Parse(q) ? -1 : 1;
            if (pn != qn) return pn ? -1 : 1;
            return string.CompareOrdinal(p, q) < 0 ? -1 : 1;
        }
        return Math.Sign(x.Pre.Length - y.Pre.Length);
    }

    public static int Compare(string a, string b) =>
        Compare(Parse(a) ?? throw new UpdateException("not a semver version"), Parse(b) ?? throw new UpdateException("not a semver version"));
}

public static class Updater
{
    public const string Repo = "0P3N50URC3-F0R3V3R/FUME";
    public const string DefaultApi = "https://api.github.com";
    public static readonly string[] Modes = ["auto", "ask", "ignore", "off"];
    public static readonly Dictionary<string, (string Main, string Wait)> Products = new()
    {
        ["client-dotnet"] = ("FUME.exe", "FUME.exe"),
        ["server-dotnet"] = ("FumeServer.exe", "FumeServer.exe"),
    };

    const int ListMax = 4 * 1024 * 1024;
    const int SumsMax = 256 * 1024;
    const int MaxCandidates = 5;
    static readonly TimeSpan Idle = TimeSpan.FromSeconds(30);
    static readonly TimeSpan CheckIdle = TimeSpan.FromSeconds(10);

    public static string NormalizeMode(string? v) => Modes.Contains(v) ? v! : "ask";
    public static bool NormalizePrerelease(string? v) => v is "1" || string.Equals(v, "true", StringComparison.OrdinalIgnoreCase);

    public static string Api => Environment.GetEnvironmentVariable("FUME_UPDATE_API") is { Length: > 0 } a ? a : DefaultApi;

    public static HttpClient NewClient() => new(new HttpClientHandler { AllowAutoRedirect = true }) { Timeout = Timeout.InfiniteTimeSpan };

    // ── releases ──

    public sealed record Candidate(JsonElement Release, string Version, SemVer Parsed, string ZipName, string ZipUrl, long ZipSize, string SumsUrl);

    static string? Str(JsonElement e, string name) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    static bool Flag(JsonElement e, string name) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;

    // Newest first: releases that are eligible and carry this product's zip and a SHA256SUMS.txt.
    public static List<Candidate> Candidates(JsonElement releases, string product, string current, bool includePrerelease)
    {
        if (!Products.ContainsKey(product)) throw new UpdateException($"unknown product {product}");
        var cur = SemVer.Parse(current) ?? throw new UpdateException($"the running version {current} is not a semver version");
        var found = new List<Candidate>();
        if (releases.ValueKind != JsonValueKind.Array) return found;
        foreach (var release in releases.EnumerateArray())
        {
            if (release.ValueKind != JsonValueKind.Object || Flag(release, "draft")) continue;
            if (Flag(release, "prerelease") && !includePrerelease) continue;
            var tag = Str(release, "tag_name");
            var parsed = SemVer.Parse(tag);
            if (parsed == null || SemVer.Compare(parsed, cur) <= 0) continue;
            var version = tag!.StartsWith('v') ? tag[1..] : tag;
            var assets = release.TryGetProperty("assets", out var a) && a.ValueKind == JsonValueKind.Array ? a.EnumerateArray().ToList() : [];
            JsonElement? Named(string name) => assets.Where(x => Str(x, "name") == name && Str(x, "browser_download_url") != null).Select(x => (JsonElement?)x).FirstOrDefault();
            var zip = Named($"fume-{product}-{version}.zip");
            var sums = Named("SHA256SUMS.txt");
            if (zip == null || sums == null) continue;
            var size = zip.Value.TryGetProperty("size", out var s) && s.ValueKind == JsonValueKind.Number && s.TryGetInt64(out var n) && n >= 0 ? n : 0;
            found.Add(new Candidate(release, version, parsed, Str(zip.Value, "name")!, Str(zip.Value, "browser_download_url")!, size, Str(sums.Value, "browser_download_url")!));
        }
        return found.OrderByDescending(c => c.Parsed, Comparer<SemVer>.Create(SemVer.Compare)).ToList();
    }

    // Lines that are not "<64 hex>  <name>" are ignored.
    public static Dictionary<string, string> ParseSums(string text)
    {
        var sums = new Dictionary<string, string>();
        foreach (var line in text.Split('\n'))
        {
            var m = Regex.Match(line, @"^([0-9a-fA-F]{64}) {2}(\S.*?)\r?$");
            if (m.Success) sums[m.Groups[2].Value] = m.Groups[1].Value.ToLowerInvariant();
        }
        return sums;
    }

    // ── network ──

    static UpdateException NetError(Exception e) => e switch
    {
        UpdateException u => u,
        OperationCanceledException => new UpdateException("the update server did not answer in time"),
        HttpRequestException { InnerException: { } inner } => new UpdateException($"cannot reach the update server ({inner.Message})"),
        _ => new UpdateException($"cannot reach the update server ({e.Message})"),
    };

    sealed class Reply : IDisposable
    {
        public required HttpResponseMessage Response;
        public required CancellationTokenSource Cts;
        public required TimeSpan Idle;
        public void Dispose() { Cts.Dispose(); Response.Dispose(); }

        public async Task<int> Read(Stream s, byte[] buffer)
        {
            try
            {
                var n = await s.ReadAsync(buffer, Cts.Token);
                Cts.CancelAfter(Idle);
                return n;
            }
            catch (Exception e) { throw NetError(e); }
        }
    }

    static async Task<Reply> Get(HttpClient http, string url, string version, string accept, TimeSpan idle)
    {
        var cts = new CancellationTokenSource(idle);
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.TryAddWithoutValidation("Accept", accept);
            request.Headers.TryAddWithoutValidation("User-Agent", $"FUME-updater/{version}");
            var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            if (!response.IsSuccessStatusCode)
            {
                var code = (int)response.StatusCode;
                response.Dispose();
                throw new UpdateException(code is 403 or 429 ? "rate limited, try later" : $"the update server answered HTTP {code}");
            }
            cts.CancelAfter(idle);
            return new Reply { Response = response, Cts = cts, Idle = idle };
        }
        catch (Exception e)
        {
            cts.Dispose();
            throw NetError(e);
        }
    }

    static async Task<string> GetText(HttpClient http, string url, int max, string version, string accept, TimeSpan idle)
    {
        using var reply = await Get(http, url, version, accept, idle);
        if (reply.Response.Content.Headers.ContentLength > max) throw new UpdateException("the update server answer is too large");
        using var body = await reply.Response.Content.ReadAsStreamAsync();
        using var ms = new MemoryStream();
        var buffer = new byte[81920];
        int n;
        while ((n = await reply.Read(body, buffer)) > 0)
        {
            if (ms.Length + n > max) throw new UpdateException("the update server answer is too large");
            ms.Write(buffer, 0, n);
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    // Never throws: the outcome is in Error.
    public static async Task<UpdateCheck> Check(string product, string current, bool includePrerelease, string? api = null, HttpClient? http = null, Func<long>? now = null)
    {
        var at = now?.Invoke() ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        UpdateAvailable? available = null;
        string? error = null;
        var own = http == null;
        http ??= NewClient();
        try
        {
            try
            {
                JsonElement releases;
                try
                {
                    var text = await GetText(http, $"{api ?? Api}/repos/{Repo}/releases?per_page=30", ListMax, current, "application/vnd.github+json", CheckIdle);
                    releases = JsonDocument.Parse(text).RootElement;
                }
                catch (JsonException) { throw new UpdateException("the update server sent invalid data"); }
                foreach (var c in Candidates(releases, product, current, includePrerelease).Take(MaxCandidates))
                {
                    if (!ParseSums(await GetText(http, c.SumsUrl, SumsMax, current, "*/*", CheckIdle)).TryGetValue(c.ZipName, out var sha)) continue;
                    available = new UpdateAvailable(c.Version, Flag(c.Release, "prerelease"), Str(c.Release, "body") ?? "", c.ZipSize, c.ZipUrl, sha);
                    break;
                }
            }
            catch (UpdateException e) { error = e.Message; }
        }
        finally { if (own) http.Dispose(); }
        return new UpdateCheck(current, available, at, error);
    }

    // A failed download leaves no file. Returns the SHA-256 (lowercase hex) of what was written.
    public static async Task<string> Download(UpdateAvailable available, string dest, Action<int> onProgress, string version, HttpClient? http = null)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
        var own = http == null;
        http ??= NewClient();
        try
        {
            using var reply = await Get(http, available.AssetUrl, version, "application/octet-stream", Idle);
            var total = available.Size > 0 ? available.Size : reply.Response.Content.Headers.ContentLength ?? 0;
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long bytes = 0;
            var shown = -1;
            try
            {
                using var body = await reply.Response.Content.ReadAsStreamAsync();
                using var file = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None);
                var buffer = new byte[81920];
                int n;
                while ((n = await reply.Read(body, buffer)) > 0)
                {
                    bytes += n;
                    if (available.Size > 0 && bytes > available.Size) throw new UpdateException("the download is larger than announced");
                    hash.AppendData(buffer, 0, n);
                    file.Write(buffer, 0, n);
                    var pct = total > 0 ? (int)Math.Min(100, bytes * 100 / total) : 0;
                    if (pct != shown) { shown = pct; onProgress(pct); }
                }
                if (available.Size > 0 && bytes != available.Size) throw new UpdateException("the download is incomplete");
            }
            catch (Exception e)
            {
                try { File.Delete(dest); } catch { }
                throw e is UpdateException ? e : e is IOException or UnauthorizedAccessException ? new UpdateException($"cannot save the download ({e.Message})") : e;
            }
            return Convert.ToHexStringLower(hash.GetHashAndReset());
        }
        finally { if (own) http.Dispose(); }
    }

    public static void Verify(string actual, string expected)
    {
        if (!string.Equals(actual, expected, StringComparison.OrdinalIgnoreCase)) throw new UpdateException("the download does not match its SHA-256 checksum");
    }

    // ── staging ──

    static bool UnsafeEntry(string name) =>
        name.StartsWith('/') || name.StartsWith('\\') || name.Contains(':') || name.Contains('\0') || name.Split('/', '\\').Contains("..");

    // Checks every entry first, extracts into a fresh folder and refuses links.
    public static void Stage(string zip, string dir, string product)
    {
        if (!Products.TryGetValue(product, out var spec)) throw new UpdateException($"unknown product {product}");
        using (var archive = ZipFile.OpenRead(zip))
        {
            if (archive.Entries.FirstOrDefault(e => UnsafeEntry(e.FullName)) is { } bad)
                throw new UpdateException($"the update contains an unsafe path: {JsonSerializer.Serialize(bad.FullName.Length > 80 ? bad.FullName[..80] : bad.FullName)}");
            if (archive.Entries.Any(e => ((e.ExternalAttributes >> 16) & 0xF000) == 0xA000)) throw new UpdateException("the update contains a link");
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            Directory.CreateDirectory(dir);
            try
            {
                var root = Path.GetFullPath(dir).TrimEnd('\\') + "\\";
                foreach (var entry in archive.Entries)
                {
                    var target = Path.GetFullPath(Path.Combine(dir, entry.FullName.Replace('/', '\\')));
                    if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase)) throw new UpdateException($"the update contains an unsafe path: {JsonSerializer.Serialize(entry.FullName)}");
                    if (entry.FullName.EndsWith('/') || entry.FullName.EndsWith('\\')) { Directory.CreateDirectory(target); continue; }
                    Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                    entry.ExtractToFile(target, true);
                }
                if (new DirectoryInfo(dir).EnumerateFileSystemInfos("*", SearchOption.AllDirectories).Any(i => i.LinkTarget != null)) throw new UpdateException("the update contains a link");
                if (!File.Exists(Path.Combine(dir, spec.Main))) throw new UpdateException($"the update does not contain {spec.Main}");
            }
            catch
            {
                try { Directory.Delete(dir, true); } catch { }
                throw;
            }
        }
    }

    // ── applying ──

    // One argument of the running instance as it may appear on the relaunch line.
    static bool RelaunchArg(string a) => Regex.IsMatch(a, @"^[A-Za-z0-9_.:=-]+$");

    public static string RelaunchLine(string product, IEnumerable<string>? args = null) =>
        product == "client-dotnet" ? "start \"\" \"%APP%\\FUME.exe\""
        : string.Join(' ', ["start \"FUME Server\" \"%APP%\\FumeServer.exe\"", .. (args ?? []).Where(RelaunchArg)]);

    // Waits for the program to exit, copies the staged files over the app folder (never data\, config.json or
    // databases), relaunches, removes update\<version> and logs the outcome. No parenthesized blocks: the app
    // folder may contain parentheses. Same text as writeApplyScript in client-electron/core/updater.js.
    public static string ApplyScript(string product, string appDir, string version, string relaunch)
    {
        var dir = Path.GetFullPath(appDir);
        if (dir.IndexOfAny(['"', '\r', '\n']) >= 0) throw new UpdateException("the application folder name is not usable");
        var lines = new[]
        {
            "@echo off",
            "setlocal",
            $"set \"APP={dir.Replace("%", "%%")}\"",
            $"set \"WORK=%APP%\\update\\{version}\"",
            "set \"LOG=%APP%\\update\\update.log\"",
            $"set \"EXE=%APP%\\{Products[product].Wait}\"",
            "set \"WAITSEC=60\"",
            "powershell -NoProfile -NonInteractive -Command \"$end = (Get-Date).AddSeconds([int]$env:WAITSEC); do { try { [IO.File]::Open($env:EXE, 'Open', 'ReadWrite', 'None').Close(); exit 0 } catch [IO.FileNotFoundException] { exit 0 } catch { Start-Sleep -Milliseconds 500 } } while ((Get-Date) -lt $end); exit 1\"",
            "if not errorlevel 1 goto copy",
            ":giveup",
            $"set \"OUTCOME=update {version} not applied: the program was still running after 60 seconds\"",
            "goto relaunch",
            ":copy",
            "robocopy \"%WORK%\\staged\" \"%APP%\" /E /R:3 /W:2 /NFL /NDL /NJH /NJS /NP /XD \"%APP%\\data\" \"%APP%\\update\" \"%WORK%\\staged\\data\" \"%WORK%\\staged\\update\" /XF \"%APP%\\config.json\" \"%WORK%\\staged\\config.json\" *.db *.db-wal *.db-shm >nul",
            "set \"RC=%ERRORLEVEL%\"",
            "if %RC% geq 8 goto failed",
            $"set \"OUTCOME=updated to {version} (robocopy exit code %RC%)\"",
            "goto relaunch",
            ":failed",
            $"set \"OUTCOME=update {version} failed: robocopy exit code %RC%\"",
            ":relaunch",
            relaunch,
            "rmdir /s /q \"%WORK%\"",
            ">>\"%LOG%\" echo %date% %time% %OUTCOME%",
            "exit /b 0",
            "",
        };
        return string.Join("\r\n", lines);
    }

    public static string WriteApplyScript(string product, string appDir, string version, string? relaunch = null)
    {
        var file = Path.Combine(Path.GetFullPath(appDir), "update", "apply.cmd");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllText(file, ApplyScript(product, appDir, version, relaunch ?? RelaunchLine(product)), new UTF8Encoding(false));
        return file;
    }

    // The application must exit by itself after this: the script waits for it.
    public static void StartApplyScript(string file)
    {
        var info = new ProcessStartInfo(Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe") { UseShellExecute = false, CreateNoWindow = true };
        info.ArgumentList.Add("/d");
        info.ArgumentList.Add("/c");
        info.ArgumentList.Add(file);
        using var _ = Process.Start(info);
    }

    // null when this process may replace its own folder, otherwise why not.
    public static string? NotInstallable(string product, string appDir, string? execPath, bool packaged = true)
    {
        var spec = Products[product];
        if (!packaged || execPath == null || !string.Equals(Path.GetFullPath(execPath), Path.GetFullPath(Path.Combine(appDir, spec.Wait)), StringComparison.OrdinalIgnoreCase) || !File.Exists(Path.Combine(appDir, spec.Main)))
            return "Updates install only into the packaged FUME folder, not into a development checkout";
        return null;
    }
}

public sealed class UpdateManager
{
    public sealed class Options
    {
        public required string Product;
        public required string Version;
        public required string AppDir;
        public string? ExecPath = Environment.ProcessPath;
        public bool Packaged = true;
        public required Func<UpdateSettings> Settings;
        public required Action Exit;
        public string? Api;
        public HttpClient? Http;
        public Action<string, string> Log = (_, _) => { };
        public Action<UpdateProgress> OnProgress = _ => { };
        public Func<IEnumerable<string>> RelaunchArgs = () => [];
        public Func<long>? Now;
        public Func<string, string, string>? Relaunch;
        public Action<string>? StartScript;
    }

    readonly Options o;
    readonly object gate = new();
    // How long the check of an earlier start stands: GitHub allows only 60 requests an hour per address.
    const long CheckEveryMs = 4 * 60 * 60_000;
    UpdateCheck last;
    UpdateProgress? progress;
    Task<UpdateCheck>? checking;
    Task<bool>? started;

    public UpdateManager(Options options)
    {
        o = options;
        last = new UpdateCheck(o.Version, null, null, null);
    }

    void SetProgress(string state, int pct = 0, string? error = null)
    {
        progress = new UpdateProgress(state, pct, error);
        o.OnProgress(progress);
    }

    public Task<UpdateCheck> Check()
    {
        lock (gate)
        {
            return checking ??= Run();
        }

        async Task<UpdateCheck> Run()
        {
            try
            {
                var s = o.Settings();
                var r = await Updater.Check(o.Product, o.Version, s.Prerelease, o.Api, o.Http, o.Now);
                last = r;
                Remember(r, s.Prerelease);
                if (r.Error != null) o.Log("warn", $"Update check failed: {r.Error}");
                return r;
            }
            finally { lock (gate) checking = null; }
        }
    }

    string CacheFile => Path.Combine(o.AppDir, "update", "last-check.json");
    sealed record Remembered(bool Prerelease, UpdateCheck Check);

    void Remember(UpdateCheck r, bool prerelease)
    {
        if (r.Error != null || Updater.NotInstallable(o.Product, o.AppDir, o.ExecPath, o.Packaged) != null) return;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(CacheFile)!);
            File.WriteAllText(CacheFile, JsonSerializer.Serialize(new Remembered(prerelease, r)));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { o.Log("warn", $"Update check not remembered: {e.Message}"); }
    }

    UpdateCheck? Recall()
    {
        try
        {
            var c = JsonSerializer.Deserialize<Remembered>(File.ReadAllText(CacheFile));
            var age = (o.Now?.Invoke() ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) - (c?.Check?.CheckedAt ?? 0) * 1000;
            return c?.Check is { } r && r.Current == o.Version && c.Prerelease == o.Settings().Prerelease && age >= 0 && age < CheckEveryMs ? r : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    // Refusals throw at once; the work itself runs in the returned task.
    public Task Install()
    {
        UpdateException Refuse(string message)
        {
            o.Log("warn", $"Update not installed: {message}");
            return new UpdateException(message);
        }
        UpdateAvailable available;
        lock (gate)
        {
            if (progress is { State: not "error" }) throw Refuse("an update is already being installed");
            if (Updater.NotInstallable(o.Product, o.AppDir, o.ExecPath, o.Packaged) is { } why) throw Refuse(why);
            available = last.Available ?? throw Refuse("there is no update to install; check first");
            SetProgress("downloading");
        }
        return Run(available);
    }

    async Task Run(UpdateAvailable a)
    {
        var dir = Path.Combine(o.AppDir, "update", a.Version);
        var zip = Path.Combine(dir, "package.zip");
        try
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            var sha = await Updater.Download(a, zip, pct => SetProgress("downloading", pct), o.Version, o.Http);
            SetProgress("verifying", 100);
            Updater.Verify(sha, a.Sha256);
            SetProgress("staging", 100);
            await Task.Run(() => Updater.Stage(zip, Path.Combine(dir, "staged"), o.Product));
            File.Delete(zip);
            SetProgress("applying", 100);
            o.Log("info", $"Installing update {a.Version}");
            var relaunch = o.Relaunch?.Invoke(o.Product, a.Version) ?? Updater.RelaunchLine(o.Product, o.RelaunchArgs());
            var file = Updater.WriteApplyScript(o.Product, o.AppDir, a.Version, relaunch);
            (o.StartScript ?? Updater.StartApplyScript)(file);
            o.Exit();
        }
        catch (Exception e)
        {
            try { if (Directory.Exists(dir)) Directory.Delete(dir, true); } catch { }
            var message = e is UpdateException ? e.Message : e is IOException or UnauthorizedAccessException or InvalidDataException ? $"cannot install the update ({e.Message})" : e.Message;
            SetProgress("error", 0, message);
            o.Log("warn", $"Update {a.Version} failed: {message}");
            throw e is UpdateException ? e : new UpdateException(message);
        }
    }

    // Once per run. Completes with true when an install was started and the program is exiting.
    public Task<bool> Startup(Func<UpdateAvailable, Task>? ask = null)
    {
        lock (gate) return started ??= StartupRun(ask);
    }

    async Task<bool> StartupRun(Func<UpdateAvailable, Task>? ask)
    {
        var mode = o.Settings().Mode;
        if (mode == "off") return false;
        var r = Recall() ?? await Check();
        last = r;
        if (r.Available == null) return false;
        o.Log("info", $"Update {r.Available.Version} is available (updates: {mode})");
        if (mode == "auto")
        {
            try { await Install(); return true; }
            catch { return false; }
        }
        if (mode == "ask" && ask != null) await ask(r.Available);
        return false;
    }

    public Dictionary<string, object?> Status()
    {
        var s = o.Settings();
        var a = last.Available;
        return new()
        {
            ["current"] = last.Current,
            ["available"] = a == null ? null : new Dictionary<string, object?> { ["version"] = a.Version, ["prerelease"] = a.Prerelease, ["notes"] = a.Notes, ["size"] = a.Size, ["assetUrl"] = a.AssetUrl, ["sha256"] = a.Sha256 },
            ["checkedAt"] = last.CheckedAt,
            ["error"] = last.Error,
            ["mode"] = s.Mode,
            ["prerelease"] = s.Prerelease,
            ["install"] = progress == null ? null : new Dictionary<string, object?> { ["state"] = progress.State, ["pct"] = progress.Pct, ["error"] = progress.Error },
            ["installable"] = Updater.NotInstallable(o.Product, o.AppDir, o.ExecPath, o.Packaged),
        };
    }
}
