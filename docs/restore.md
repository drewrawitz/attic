# Restoring Attic

**Stop writes first.** Disconnect clients and let any uploads finish. If the account still works, take a [manual backup](../README.md#backup-by-hand) before changing anything. Keep the last good backup too.

## If only the database is wrong, try D1 Time Travel first

For one mistaken Change, use `undo` if possible. A database rollback also loses every good Change after the point you pick.

1. Find the deployed database in Cloudflare using the id from `vp run deploy`. Check the account and database before proceeding. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) goes back seven days on Workers Free or 30 on Paid.
2. With Wrangler signed in to that account, run `wrangler d1 time-travel info DATABASE` with the database name. Save the current bookmark. Choose a UTC timestamp just before the mistake and run `wrangler d1 time-travel restore DATABASE --timestamp=TIMESTAMP`. Keep the previous bookmark it returns. To reverse the rollback, use `wrangler d1 time-travel restore DATABASE --bookmark=BOOKMARK`.
3. Check that the Worker matches the restored schema, especially if you went back across a migration. Check a record from before the mistake and open a Receipt as described below. Time Travel leaves R2 and KV alone. It cannot bring back files that the nightly sweep removed.

If the database is too old to roll back or files are missing, restore a zip to a **separate stage**. Keep the original intact until you have checked the copy.

## If the account is gone, start with a fresh deployment

1. Recover the repo, your settings and your latest trusted backup. Run `vp install`. The zip contains neither `.env` nor Alchemy state. Follow [Deploying your own copy](../README.md#deploying-your-own-copy) to set up Cloudflare, enable R2, and recreate `.env` with the new account credentials, Google client, allowed accounts, timezone and currency. Leave `ATTIC_DOMAIN` empty until you are ready to move traffic.
2. On a **new account** use `vp run deploy` to create a fresh `prod`. For a **drill** or a second copy, choose an unused stage name such as `recovery` and run `vp exec alchemy deploy --stage recovery` instead. With 1Password references, run `op run --no-masking --env-file .env -- vp exec alchemy deploy --stage recovery`. Check the plan creates separate resources and does not claim the live domain. Do not connect clients or load the sample household yet.
3. Add the new Worker's address ending in `/callback` to the Google client's redirect addresses. The zip does not contain KV registrations, sign-ins or signing keys. Old links and client tokens will not work on the new stage.

## Load the zip with no other writers

Use only a backup you made and trust. The command runs `database.sql` in local SQLite and holds the archive in memory. For `.zip.age`, [decrypt it with age](../README.md#encrypting-backups) first, in a private folder outside the repo and any synced folder. Keep the original encrypted copy. Use the stage name you just deployed, replacing `recovery` with `prod` only for a fresh production deployment:

```bash
vp run restore recovery /path/to/attic-backup.zip
```

Check the stage and approve the single `Restore` action. A stage in `.alchemy/` on this machine takes precedence over a cloud stage of the same name. The command checks the export, row counts, file sizes and MD5s against `manifest.json`. It refuses an incompatible table list or conflicting migration history. Use a matching version of Attic if the schema has changed.

The database must have no Property, Change or other application rows except Categories, and the R2 bucket must be empty. Restore replaces the starter Categories, keeps the stage's migration history and adds no Change. It writes each file under its original R2 key and checks the type when given and the MD5 by reading it back. This includes files kept for undo. Then it checks the database is still empty and loads all the rows in one D1 batch.

**If the command stops, keep clients disconnected.** R2 cannot roll back with D1. A failed run can leave files behind, and a lost reply can mean a completed restore. Inspect both stores before retrying. If in doubt, keep the failed stage isolated and start with another empty one. Never empty a live stage to get past a refusal.

## Open a Receipt before switching clients

1. Check `tablesChecked` and `filesChecked` against the manifest. The first covers Attic's tables, excluding `__alchemy_migrations`; the second covers every file. If `documentsWithoutFile` is nonzero, inspect `documents_without_a_file` in the manifest. Those Documents lacked files when the backup was taken. Look for the files in an earlier backup.
2. Connect one client to the new address ending in `/mcp` and sign in again. Choose a Receipt from `files` with a `document.id`. Ask for `get_document_link` with that id, open the returned link yourself, and check the Receipt. Check a recent Change and the records it touched. Do not assume a save made after the backup survived, even if you still have its retry key.
3. Once satisfied, reconnect the remaining clients and update the callback if the address changes. Remove the decrypted working copy. For a drill, disconnect the test client, remove the extra callback and retire only the disposable stage after checking its name. `vp run backup` always reads `prod`.
