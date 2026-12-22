using System.Runtime.CompilerServices;
using Fume;
using Xunit;

// The Node updater writes the golden files (server-node/test/apply-golden.test.js).
public class UpdaterTests
{
    const string App = @"C:\Fume Test (x86)\100%";

    static string Golden(string name, [CallerFilePath] string here = "") =>
        File.ReadAllText(Path.Combine(Path.GetDirectoryName(here)!, "..", "server-node", "test", "fixtures", name));

    // The C# products wait on and relaunch other files; the rest of the script is the same text.
    [Fact]
    public void Client_apply_script_is_the_golden_file() =>
        Assert.Equal(Golden("apply-client.cmd"), Script("client-dotnet"));

    [Fact]
    public void Server_apply_script_differs_only_in_program_names() =>
        Assert.Equal(
            Golden("apply-server-node.cmd").Replace("node.exe", "FumeServer.exe").Replace("start.bat", "FumeServer.exe"),
            Script("server-dotnet", "7071", "--x&y", "8080"));

    // The golden files hold the folder name before cmd escaping.
    static string Script(string product, params string[] args) =>
        Updater.ApplyScript(product, App, "0.9.1", Updater.RelaunchLine(product, args)).Replace(App.Replace("%", "%%"), App);

    [Theory]
    [InlineData("0.9.0", "0.10.0", -1)]
    [InlineData("1.0.0-rc.1", "1.0.0", -1)]
    [InlineData("1.0.0-beta.11", "1.0.0-beta.2", 1)]
    public void Versions_compare_by_semver(string a, string b, int want) =>
        Assert.Equal(want, SemVer.Compare(SemVer.Parse(a)!, SemVer.Parse(b)!));
}
