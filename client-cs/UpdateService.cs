using System.Reflection;
using System.Text.Json;

namespace Fume;

// The C# twin of client-electron/core/updateservice.js and api/update.js.
public static class UpdateService
{
    public static string Version => typeof(UpdateService).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "0.0.0";

    // `confirm` shows the Install / Later prompt and resolves to true for Install.
    public static UpdateManager Create(Db db, Action<string, object?> push, Action quit, Func<UpdateAvailable, Task<bool>> confirm, out Func<Task<bool>> startup)
    {
        var exe = Environment.ProcessPath!;
        var manager = new UpdateManager(new UpdateManager.Options
        {
            Product = "client-dotnet",
            Version = Version,
            AppDir = Path.GetDirectoryName(exe)!,
            Api = Environment.GetEnvironmentVariable("FUME_UPDATE_API"),
            Settings = () => Settings(db),
            Exit = quit,
            Log = (level, message) => { if (level == "warn") Log.Warn(message); else Log.Info(message); },
            OnProgress = p => push("update", new Dictionary<string, object?> { ["state"] = p.State, ["pct"] = p.Pct, ["error"] = p.Error }),
        });
        async Task Ask(UpdateAvailable a)
        {
            if (db.One("SELECT 1 FROM notifications WHERE type = 'update_available' AND json_extract(data_json, '$.version') = ?", a.Version) == null)
                GbeEvents.PushNotification(db, push, "update_available", new Dictionary<string, object?> { ["version"] = a.Version, ["prerelease"] = a.Prerelease }, Util.Now());
            if (await confirm(a)) await manager.Install();
        }
        startup = () => manager.Startup(Ask);
        return manager;
    }

    public static UpdateSettings Settings(Db db)
    {
        var mode = db.Get("update_mode", "ask");
        return new UpdateSettings(mode is "auto" or "ignore" or "off" ? mode : "ask", db.Get("update_prerelease", "0") == "1");
    }

    static Result Err(int status, string error) => Result.OfJson(new { success = false, error }, status);

    static Result? Refused(Ctx c, bool post)
    {
        if (post && c.Method != "POST") return Err(405, "POST required");
        if (c.User == null) return Err(401, "Not authenticated");
        return c.Svc.Update == null ? Err(503, "Updates are not available") : null;
    }

    static Result Status(Ctx c)
    {
        var o = c.Svc.Update!.Status();
        o["success"] = true;
        return Result.OfJson(o);
    }

    public static void Register(Router r)
    {
        r.Add(["*"], "/api/update_status.php", c => Refused(c, false) ?? Status(c));
        r.Add(["*"], "/api/update_check.php", async Task<Result> (c) =>
        {
            if (Refused(c, true) is { } no) return no;
            await c.Svc.Update!.Check();
            return Status(c);
        });
        r.Add(["*"], "/api/update_install.php", c =>
        {
            if (Refused(c, true) is { } no) return no;
            try { _ = c.Svc.Update!.Install().ContinueWith(t => t.Exception, TaskContinuationOptions.OnlyOnFaulted); }
            catch (UpdateException e) { return Err(400, e.Message); }
            return Result.OfJson(new { success = true });
        });
    }
}
