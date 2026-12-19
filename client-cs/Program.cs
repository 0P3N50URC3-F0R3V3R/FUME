using System.Diagnostics;

namespace Fume;

static class Program
{
    [STAThread]
    static void Main()
    {
        ApplicationConfiguration.Initialize();
        var dir = Environment.GetEnvironmentVariable("FUME_DATA_DIR");
        if (string.IsNullOrEmpty(dir))
        {
            var exe = Environment.ProcessPath!;
            var baseDir = Path.GetFileNameWithoutExtension(exe).Equals("dotnet", StringComparison.OrdinalIgnoreCase) ? AppContext.BaseDirectory : Path.GetDirectoryName(exe)!;
            dir = Path.Combine(baseDir, "data");
        }
        Paths.DataDir = Path.GetFullPath(dir);
        Directory.CreateDirectory(Paths.DataDir);
        Log.Dir = Paths.DataDir;

        using var mutex = new Mutex(true, "Global\\FUME-client-" + Convert.ToHexString(System.Security.Cryptography.SHA1.HashData(System.Text.Encoding.UTF8.GetBytes(Paths.DataDir.ToLowerInvariant())))[..16], out var created);
        if (!created) return;

        try
        {
            Application.Run(new MainForm());
        }
        catch (Exception e)
        {
            Log.Error("Startup failed: " + e);
            MessageBox.Show(e.Message, "FUME", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
