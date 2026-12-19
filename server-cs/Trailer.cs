using System.Diagnostics;
using System.Text.RegularExpressions;

namespace Fume;

// A Steam trailer is an HLS stream. ffmpeg copies its 720p rendition and audio into one mp4, without re-encoding.
// Port of server-node/src/trailer.js.
public static class Trailer
{
    const int MaxHeight = 720;
    static readonly Regex Hosts = new(@"(^|\.)steamstatic\.com$", RegexOptions.IgnoreCase);
    static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(20) };

    public sealed class Failure(int status, string message) : Exception(message)
    {
        public int Status { get; } = status;
    }

    static string SteamUrl(string value, Uri? from = null)
    {
        Uri? u = null;
        var ok = from == null ? Uri.TryCreate(value, UriKind.Absolute, out u) : Uri.TryCreate(from, value, out u);
        if (ok && u!.Scheme == "https" && Hosts.IsMatch(u.Host)) return u.AbsoluteUri;
        throw new Failure(400, "Trailers come from Steam only");
    }

    static string? Attr(string line, string name)
    {
        var m = Regex.Match(line, $"[:,]{name}=(?:\"([^\"]*)\"|([^\",]*))");
        return !m.Success ? null : m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
    }

    // The video playlist of the best rendition up to MaxHeight, and its separate audio playlist if it has one.
    static List<string> Renditions(string text, Uri master)
    {
        var lines = text.Split('\n').Select(l => l.TrimEnd('\r')).ToArray();
        var variants = new List<(string Uri, int Height, string? Audio)>();
        for (var i = 0; i < lines.Length; i++)
        {
            if (!lines[i].StartsWith("#EXT-X-STREAM-INF:")) continue;
            var uri = lines.Skip(i + 1).FirstOrDefault(l => l != "" && !l.StartsWith('#'));
            if (uri == null) continue;
            var height = Regex.Match(Attr(lines[i], "RESOLUTION") ?? "", @"x(\d+)");
            variants.Add((uri, height.Success ? int.Parse(height.Groups[1].Value) : 0, Attr(lines[i], "AUDIO")));
        }
        if (variants.Count == 0) throw new Failure(502, "Steam sent no video for this trailer");
        var sorted = variants.OrderBy(v => v.Height).ToList();
        var fitting = sorted.Where(v => v.Height <= MaxHeight).ToList();
        var picked = fitting.Count > 0 ? fitting[^1] : sorted[0];
        var urls = new List<string> { SteamUrl(picked.Uri, master) };
        var audio = picked.Audio == null ? null : lines.FirstOrDefault(l => l.StartsWith("#EXT-X-MEDIA:") && Attr(l, "TYPE") == "AUDIO" && Attr(l, "GROUP-ID") == picked.Audio);
        if (audio != null && Attr(audio, "URI") is { Length: > 0 } a) urls.Add(SteamUrl(a, master));
        return urls;
    }

    static string FindFfmpeg()
    {
        var tools = Path.Combine(Path.GetDirectoryName(Environment.ProcessPath) ?? AppContext.BaseDirectory, "tools", "ffmpeg.exe");
        foreach (var p in new[] { Environment.GetEnvironmentVariable("FUME_FFMPEG"), tools })
            if (!string.IsNullOrEmpty(p) && File.Exists(p)) return p;
        return "ffmpeg";
    }

    public static async Task Save(string url, string target)
    {
        var master = new Uri(SteamUrl(url));
        string playlist;
        try
        {
            using var r = await Http.GetAsync(master);
            if (!r.IsSuccessStatusCode) throw new Failure(502, $"Steam refused the trailer ({(int)r.StatusCode})");
            playlist = await r.Content.ReadAsStringAsync();
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException) { throw new Failure(502, "The server cannot reach Steam"); }

        var inputs = Renditions(playlist, master);
        var psi = new ProcessStartInfo(FindFfmpeg()) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true };
        foreach (var a in new[] { "-v", "error", "-nostdin", "-y" }) psi.ArgumentList.Add(a);
        foreach (var input in inputs)
            foreach (var a in new[] { "-protocol_whitelist", "https,tls,tcp,crypto", "-i", input }) psi.ArgumentList.Add(a);
        foreach (var a in new[] { "-map", "0:v:0", "-map", inputs.Count > 1 ? "1:a:0" : "0:a:0?", "-c", "copy", "-movflags", "+faststart", "-fs", "500M", "-f", "mp4", target })
            psi.ArgumentList.Add(a);

        Process process;
        try { process = Process.Start(psi)!; }
        catch (System.ComponentModel.Win32Exception) { throw new Failure(501, "ffmpeg is not installed on the server (tools\\ffmpeg.exe)"); }
        using (process)
        {
            var errors = process.StandardError.ReadToEndAsync();
            using var limit = new CancellationTokenSource(TimeSpan.FromMinutes(10));
            try { await process.WaitForExitAsync(limit.Token); }
            catch (OperationCanceledException) { process.Kill(true); await process.WaitForExitAsync(); }
            if (process.ExitCode != 0)
                throw new Failure(502, "The trailer could not be saved: " + (await errors).Trim().Split('\n').LastOrDefault()?.Trim());
        }
    }
}
