using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Fume;

public sealed class Result
{
    public int Status = 200;
    public Dictionary<string, string> Headers = new();
    public string? Html;
    public object? Json;
    public byte[]? Bytes;
    public string ContentType = "";

    public static Result OfHtml(string html, int status = 200) => new() { Html = html, Status = status };
    public static Result OfJson(object o, int status = 200) => new() { Json = o, Status = status };
    public static Result Redirect(string location) => new() { Status = 302, Headers = { ["Location"] = location } };
    public static Result Text(string text, int status = 200) => new() { Bytes = Encoding.UTF8.GetBytes(text), ContentType = "text/plain; charset=utf-8", Status = status };
}

public sealed class Ctx
{
    public string Method = "GET";
    public Uri Url = null!;
    public Dictionary<string, string> Query = new();
    public Dictionary<string, string> Params = new();
    public Dictionary<string, string> Form = new();
    public JsonElement? Json;
    public Dictionary<string, string> Headers = new(StringComparer.OrdinalIgnoreCase);
    public Db Db = null!;
    public Row? User;
    public Services Svc = null!;
    public sealed record UploadedFile(string Name, string Type, byte[] Data);
    public Dictionary<string, UploadedFile> Files = new();

    // Body fields from JSON or a form, as strings.
    public string Field(string name, string def = "")
    {
        if (Form.TryGetValue(name, out var f)) return f;
        if (J.Get(Json, name) is { } v)
            return v.ValueKind switch { JsonValueKind.String => v.GetString()!, JsonValueKind.Null => def, JsonValueKind.True => "1", JsonValueKind.False => "", _ => v.ToString() };
        return def;
    }
    public bool HasField(string name) => Form.ContainsKey(name) || J.Get(Json, name) != null;
}

public sealed class Router(Db db, Services svc)
{
    sealed record Route(string[] Methods, Regex Re, string[] Names, Func<Ctx, Task<Result>> Handler);
    readonly List<Route> routes = [];

    public void Add(string[] methods, string pattern, Func<Ctx, Task<Result>> handler)
    {
        var names = new List<string>();
        var src = string.Join("/", pattern.Split('/').Select(seg =>
        {
            if (seg.StartsWith(':')) { names.Add(seg[1..]); return "([^/]+)"; }
            return Regex.Escape(seg);
        }));
        routes.Add(new Route(methods.Select(m => m.ToUpperInvariant()).ToArray(), new Regex("^" + src + "/?$"), names.ToArray(), handler));
    }
    public void Add(string[] methods, string pattern, Func<Ctx, Result> handler) => Add(methods, pattern, c => Task.FromResult(handler(c)));
    public void Get(string pattern, Func<Ctx, Result> handler) => Add(["GET"], pattern, handler);
    public void Get(string pattern, Func<Ctx, Task<Result>> handler) => Add(["GET"], pattern, handler);
    public void Post(string pattern, Func<Ctx, Result> handler) => Add(["POST"], pattern, handler);
    public void Post(string pattern, Func<Ctx, Task<Result>> handler) => Add(["POST"], pattern, handler);

    public async Task<Result> Dispatch(string method, Uri url, Dictionary<string, string> headers, byte[] body)
    {
        method = method.ToUpperInvariant();
        Route? route = null;
        var prm = new Dictionary<string, string>();
        foreach (var r in routes)
        {
            if (!r.Methods.Contains(method) && !r.Methods.Contains("*")) continue;
            var m = r.Re.Match(url.AbsolutePath);
            if (!m.Success) continue;
            route = r;
            for (int i = 0; i < r.Names.Length; i++) prm[r.Names[i]] = Uri.UnescapeDataString(m.Groups[i + 1].Value);
            break;
        }
        if (route == null)
        {
            var wantsHtml = (headers.GetValueOrDefault("Accept") ?? "").Contains("text/html") && !url.AbsolutePath.StartsWith("/api/");
            return wantsHtml
                ? Result.OfHtml("<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><title>FUME - Not found</title></head><body><h1>404</h1><p>Not found</p></body></html>", 404)
                : Result.OfJson(new { success = false, error = "Not found" }, 404);
        }
        if (ReadOnly.Apis.Contains(url.AbsolutePath) && ReadOnly.On(db))
            return Result.OfJson(new { success = false, error = "Not available in read-only mode" }, 403);
        try
        {
            var ctx = new Ctx
            {
                Method = method, Url = url, Params = prm, Db = db, Svc = svc, Headers = new(headers, StringComparer.OrdinalIgnoreCase),
                Query = ParseQuery(url.Query),
            };
            if (method is not ("GET" or "HEAD")) ParseBody(ctx, body);
            ctx.User = Auth.CurrentUser(db);
            return await route.Handler(ctx);
        }
        catch (Exception e)
        {
            Log.Error($"{method} {url.AbsolutePath}: {e}");
            return Result.OfJson(new { success = false, error = "Internal error" }, 500);
        }
    }


    public static Dictionary<string, string> ParseQuery(string q)
    {
        var d = new Dictionary<string, string>();
        var nv = System.Web.HttpUtility.ParseQueryString(q.TrimStart('?'));
        foreach (var k in nv.AllKeys) if (k != null) d[k] = nv[k] ?? "";
        return d;
    }

    static void ParseBody(Ctx ctx, byte[] body)
    {
        if (body.Length == 0) return;
        var ct = ctx.Headers.GetValueOrDefault("Content-Type") ?? "";
        if (ct.StartsWith("multipart/form-data", StringComparison.OrdinalIgnoreCase)) { ParseMultipart(ctx, body, ct); return; }
        var text = Encoding.UTF8.GetString(body);
        try
        {
            var doc = JsonDocument.Parse(text);
            if (doc.RootElement.ValueKind == JsonValueKind.Object) { ctx.Json = doc.RootElement.Clone(); return; }
        }
        catch (JsonException) { }
        if (ct.StartsWith("application/x-www-form-urlencoded", StringComparison.OrdinalIgnoreCase))
            foreach (var kv in ParseQuery(text)) ctx.Form[kv.Key] = kv.Value;
    }

    static int IndexOf(byte[] hay, byte[] needle, int from)
    {
        var i = hay.AsSpan(from).IndexOf(needle);
        return i < 0 ? -1 : i + from;
    }

    static void ParseMultipart(Ctx ctx, byte[] body, string contentType)
    {
        var m = Regex.Match(contentType, "boundary=(?:\"([^\"]+)\"|([^;]+))");
        if (!m.Success) return;
        var boundary = Encoding.ASCII.GetBytes("--" + (m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value.Trim()));
        var crlf2 = new byte[] { 13, 10, 13, 10 };
        var pos = IndexOf(body, boundary, 0);
        while (pos >= 0)
        {
            var start = pos + boundary.Length;
            if (start + 1 < body.Length && body[start] == '-' && body[start + 1] == '-') break;
            start += 2;
            var next = IndexOf(body, boundary, start);
            if (next < 0) break;
            var hEnd = IndexOf(body, crlf2, start);
            if (hEnd >= 0 && hEnd < next)
            {
                var headers = Encoding.UTF8.GetString(body, start, hEnd - start);
                var dataStart = hEnd + 4; var dataEnd = next - 2;
                var disp = Regex.Match(headers, "name=\"([^\"]*)\"");
                var fn = Regex.Match(headers, "filename=\"([^\"]*)\"");
                var ctype = Regex.Match(headers, "Content-Type:\\s*([^\\r\\n]+)", RegexOptions.IgnoreCase);
                if (disp.Success && dataEnd >= dataStart)
                {
                    var data = body.AsSpan(dataStart, dataEnd - dataStart).ToArray();
                    if (fn.Success) ctx.Files[disp.Groups[1].Value] = new(fn.Groups[1].Value, ctype.Success ? ctype.Groups[1].Value.Trim() : "", data);
                    else ctx.Form[disp.Groups[1].Value] = Encoding.UTF8.GetString(data);
                }
            }
            pos = next;
        }
    }
}
