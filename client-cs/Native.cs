namespace Fume;

// Texts the app shows outside its pages; the pages have their own list in i18n.js.
public static class Native
{
    static readonly Dictionary<string, string> Hu = new()
    {
        ["Black Market"] = "Feketepiac", ["Library"] = "Könyvtár", ["Community"] = "Közösség", ["Friends"] = "Barátok", ["Chat"] = "Csevegés",
        ["Downloads"] = "Letöltések", ["Settings"] = "Beállítások", ["Profile"] = "Profil", ["Open FUME"] = "FUME megnyitása", ["Exit FUME"] = "Kilépés a FUME-ból",
        ["Reset the whole client?"] = "Alaphelyzetbe állítod a teljes klienst?",
        ["Sign-in, settings, library and cached data are erased and FUME restarts. Installed game files stay on disk."] =
            "A bejelentkezés, a beállítások, a könyvtár és a gyorsítótár törlődik, majd a FUME újraindul. A telepített játékok fájljai a lemezen maradnak.",
        ["Save Attachment"] = "Melléklet mentése", ["Export saves"] = "Mentések exportálása", ["Import saves"] = "Mentések importálása",
        ["FUME update"] = "FUME-frissítés", ["Install now"] = "Telepítés most", ["Later"] = "Később", ["A new version of FUME is available"] = "Elérhető a FUME új verziója",
        ["Version"] = "Verzió", ["pre-release"] = "előzetes kiadás",
        ["Pick the game's folder"] = "Válaszd ki a játék mappáját", ["Pick a folder to install games into"] = "Válassz mappát a játékok telepítéséhez",
    };

    public static string T(Db db, string text) => Routes.UiLang(db) == "hu" && Hu.TryGetValue(text, out var hu) ? hu : text;
}
