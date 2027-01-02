# Updating games, backing up depots

## Publish a newer version of a game

Keep the same game; do not add it again. Players keep their installs and download only what changed.

1. Have the complete new version as a folder or a `.rar`, `.zip` or `.7z`, laid out like the previous upload. A patch alone is not enough: files missing from the upload are removed from the game.
2. In the client open **Admin** > **Games** and press **Edit** on the game.
3. Under **Files and images**, press **Pick folder**, or choose the archive in the file field.
4. Press **Upload new build** and wait for *upload complete*. The upload continues while you use other pages. After **Cancel upload**, a lost connection or a restart, pick the same folder or archive and upload again; what already arrived is not sent twice.
5. Set **Version** and press **Save changes**.
6. If programs or config files changed, pick the folder or archive again, press **Rescan**, check the launch commands, install steps and edited files, and press **Save rescan**.

Until the upload has finished, players get the previous build.

## What players see

- The game page shows **Update**. An interrupted one shows **Resume update**. Only differing files are downloaded, into the folder the game is already in.
- The page checks with the server when it is opened. **Refresh** in **Library** checks all installed games and also takes over new names, launch commands, save paths, settings files and art without downloading game files.
- Save files the player changed are not overwritten. A file the new version no longer has is deleted only if FUME wrote it and nobody changed it.
- A damaged install: on the game page, the gear button (**Manage**) > **Verify files**. It fetches missing and damaged files again. When the game's executable is missing, **Verify files** is also shown beside the **Play** button.
- Games installed from an archive (uploaded by an earlier FUME) are only offered the update when **Version** changes, and have no **Verify files**.

## Back up and restore depots

Each game is one folder, `data\depots\<appid>\` beside the server (`DATA_DIR` moves `data`). It holds the files, the images and `depot.<appid>.json`: name, version and the other details, launch commands, install steps, save paths, edited files and the current build. The server keeps that file current and writes it at start for games that have none. A game on another depot location is in `<location>\<appid>\` instead: back up those folders too ([Depot locations](../README.md#depot-locations)).

**Back up:** copy the game folders you want. Do not copy while a build of that game is being uploaded. Not included: accounts, news, chat and players' server saves (`data\fume.db`, `data\attachments\`, `data\saves\`) and the server's settings and identity (`data\config.json`). To back up those too, stop the server and copy all of `data`.

**Restore:**

1. Copy the folders into `data\depots\`. Let the copy finish before the next step.
2. Start the server. If it is already running, type `import` in its window, or press **Import depot folders** under **Admin** > **Games**. On a new server, create your admin account first (see *First run* in the README).
3. Read the report (server window and log, or below the search box).

- A game the server already has is left alone. To restore an older copy over it, delete the game first, then copy the folder and import.
- **Delete** removes a game's folder, so it cannot be restored from the server itself, only from your copy.
- A build with missing or wrong-sized files is imported hidden and without a build. Pick the game's folder and **Upload new build**, then tick **Visible in the store** and press **Save changes**. If the upload is refused because chunk sizes do not add up, delete the game, copy the backup again and import.
- A folder whose depot file is invalid is skipped with the reason; fix it and import again. A single odd value (a year or port out of range) is reset and reported instead.
- File contents are not re-hashed on import (games can be very large). A player's **Verify files** or download reports damaged data.
