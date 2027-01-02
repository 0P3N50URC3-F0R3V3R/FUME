using System.Security.Cryptography;

namespace Fume;

// What the pages and handlers reach: the push bus, the window and the data folder.
public sealed class Services
{
    public static readonly string Nonce = Convert.ToBase64String(RandomNumberGenerator.GetBytes(16));
    public Db Db = null!;
    public Action<string, object?> Push = (_, _) => { };
    public Action<string> WindowAction = _ => { };
    public Remote? Remote;
    public Action Quit = () => { };
    public Downloader? Downloader;
    public Launcher? Launcher;
    public ServerAccount? Account;
    public ProfileSync? Profile;
    public SaveSync? SaveSync;
    public Beacon? Beacon;
    public GbeNet? Gbe;
    public Func<string, Task>? OnGameExit;
    public Action<string> TraySeen = _ => { };
    public Action TrayTick = () => { };
    public Action GameStarted = () => { };
    public Desktop? Desktop;
    public Uploader? Uploader;
    public Scanner? Scanner;
    public UpdateManager? Update;
    public ConsoleSession? Console;
}
