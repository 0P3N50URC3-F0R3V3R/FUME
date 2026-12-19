using Xunit;

namespace Fume.Tests;

public class SettingsTests : IDisposable
{
    readonly string dir = Directory.CreateTempSubdirectory("fume-settings-").FullName;

    public void Dispose() => Directory.Delete(dir, true);

    string settingsFile => Path.Combine(dir, "FumeDepotTools.json");

    [Fact]
    public void The_data_folder_is_remembered_between_runs()
    {
        new Settings(@"D:\server\data").Save(settingsFile);
        Assert.Equal(@"D:\server\data", Settings.Load(settingsFile).DataFolder);
    }

    [Fact]
    public void No_file_or_a_file_that_is_no_settings_means_nothing_is_remembered()
    {
        Assert.Null(Settings.Load(settingsFile).DataFolder);
        File.WriteAllText(settingsFile, "not json {");
        Assert.Null(Settings.Load(settingsFile).DataFolder);
        File.WriteAllText(settingsFile, "[1,2]");
        Assert.Null(Settings.Load(settingsFile).DataFolder);
    }

    [Fact]
    public void A_folder_that_cannot_be_written_is_not_an_error()
    {
        new Settings("x").Save(Path.Combine(dir, "missing", "FumeDepotTools.json"));
    }

    [Fact]
    public void The_remembered_folder_wins_then_the_data_folder_beside_the_server_folder_if_it_exists()
    {
        var server = Path.Combine(dir, "server");
        var tools = Path.Combine(server, "tools");
        Directory.CreateDirectory(tools);
        Assert.Equal("", Settings.InitialFolder(new Settings(DataFolder: null), tools));
        Directory.CreateDirectory(Path.Combine(server, "data"));
        Assert.Equal(Path.Combine(server, "data"), Settings.InitialFolder(new Settings(DataFolder: null), tools));
        Assert.Equal(Path.Combine(server, "data"), Settings.InitialFolder(new Settings(" "), tools));
        Assert.Equal(@"D:\other", Settings.InitialFolder(new Settings(@"D:\other"), tools));
    }
}
