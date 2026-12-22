namespace Fume;

// Read-only mode: a local profile that only downloads. No server account, no friends or chat; LAN presence stays for LAN play.
public static class ReadOnly
{
    public static readonly HashSet<string> Pages = ["friends", "chat", "community", "players", "player"];

    public static readonly HashSet<string> Apis = new[]
    {
        "friends_list", "friend_add", "friend_remove", "players", "chat_send", "chat_delete",
        "chat_attachment", "chat_stream", "chat_unread", "gbe_event", "users",
    }.Select(n => $"/api/{n}.php").ToHashSet();

    public static bool On(Db db) => db.Get("read_only", "0") == "1";
}
