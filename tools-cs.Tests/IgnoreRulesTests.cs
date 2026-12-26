using System.Text.Json;
using Fume;
using Xunit;

public class IgnoreRulesTests
{
    [Fact]
    public void Matches_the_cases_the_Electron_client_runs()
    {
        var dir = AppContext.BaseDirectory;
        while (!File.Exists(Path.Combine(dir, "client-electron", "test", "fixtures", "ignore-cases.json"))) dir = Path.GetDirectoryName(dir)!;
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(dir, "client-electron", "test", "fixtures", "ignore-cases.json")));
        foreach (var c in doc.RootElement.EnumerateArray())
        {
            var rules = c.GetProperty("rules").EnumerateArray().Select(x => x.GetString()!).ToList();
            var ignored = IgnoreRules.Compile(rules);
            foreach (var (name, expected) in new[] { ("match", true), ("keep", false) })
                foreach (var e in c.GetProperty(name).EnumerateArray())
                    Assert.True(ignored(e[0].GetString()!, e[1].GetBoolean()) == expected, $"{string.Join(",", rules)} vs {e[0]}");
        }
    }
}
