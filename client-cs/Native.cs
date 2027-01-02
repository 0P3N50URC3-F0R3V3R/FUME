namespace Fume;

// Texts the app shows outside its pages; the pages have their own list in i18n.js.
public static class Native
{
    static readonly Dictionary<string, string> Hu = new()
    {
        ["Black Market"] = "Feketepiac", ["Library"] = "Könyvtár", ["Community"] = "Közösség", ["Friends"] = "Barátok", ["Chat"] = "Csevegés",
        ["Downloads"] = "Letöltések", ["Settings"] = "Beállítások", ["Profile"] = "Profil", ["Open FUME"] = "FUME megnyitása", ["Exit FUME"] = "Kilépés a FUME-ból",
        ["Keep running"] = "Folytatás", ["Exit anyway"] = "Kilépés mégis", ["An upload is still running"] = "Egy feltöltés még folyamatban van",
        ["A download is still running"] = "Egy letöltés még folyamatban van", ["An upload and a download are still running"] = "Egy feltöltés és egy letöltés még folyamatban van",
        ["Exiting stops it. The download continues when FUME starts again."] = "A kilépés leállítja. A letöltés a FUME következő indításakor folytatódik.",
        ["Exiting stops both. The download continues when FUME starts again. Upload the same folder or archive again to continue the upload."] = "A kilépés mindkettőt leállítja. A letöltés a FUME következő indításakor folytatódik. A feltöltés folytatásához töltsd fel újra ugyanazt a mappát vagy archívumot.",
        ["Exiting stops it. Upload the same folder or archive again to continue where it stopped."] = "A kilépés leállítja. Töltsd fel újra ugyanazt a mappát vagy archívumot, hogy onnan folytatódjon, ahol abbamaradt.",
        ["Reset the whole client?"] = "Alaphelyzetbe állítod a teljes klienst?",
        ["Sign-in, settings, library and cached data are erased and FUME restarts. Installed game files stay on disk."] =
            "A bejelentkezés, a beállítások, a könyvtár és a gyorsítótár törlődik, majd a FUME újraindul. A telepített játékok fájljai a lemezen maradnak.",
        ["Save Attachment"] = "Melléklet mentése", ["Export saves"] = "Mentések exportálása", ["Import saves"] = "Mentések importálása",
        ["FUME update"] = "FUME-frissítés", ["Install now"] = "Telepítés most", ["Later"] = "Később", ["A new version of FUME is available"] = "Elérhető a FUME új verziója",
        ["Version"] = "Verzió", ["pre-release"] = "előzetes kiadás",
        ["download finished"] = "a letöltés befejeződött", ["download failed"] = "a letöltés sikertelen", ["upload finished"] = "a feltöltés befejeződött",
        ["upload failed"] = "a feltöltés sikertelen", ["queued"] = "sorban", ["failed"] = "sikertelen", ["No connection to server"] = "Nincs kapcsolat a szerverrel",
        ["Verifying"] = "Ellenőrzés", ["Unpacking"] = "Kicsomagolás", ["Progress as of"] = "Állapot:", ["Open the menu again to update."] = "A frissítéshez nyisd meg újra a menüt.",
        ["Pick the game's folder"] = "Válaszd ki a játék mappáját", ["Pick a folder to install games into"] = "Válassz mappát a játékok telepítéséhez",
    };

    public static string T(Db db, string text) => Routes.UiLang(db) == "hu" && Hu.TryGetValue(text, out var hu) ? hu : text;
}
