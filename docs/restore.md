# Restoring Attic

**Stop writes first.** Disconnect clients and let any uploads finish. If the account still works, take a [manual backup](../README.md#backup-by-hand) before changing anything. Keep the last good backup too.

## Keep the Worker and database together across migration 0013

The [live cutover](https://github.com/drewrawitz/attic/issues/115) needs separate approval. Save the previous Worker revision and a D1 bookmark. Check that `vp run ready` passed on the revision you intend to deploy. Stop if the manual backup fails, files are unexpectedly missing, or the deployment plan includes unrelated migrations or resource replacements. Deploy the table renames and matching Worker in one maintenance window. Keep clients disconnected while the two versions differ.

[Refresh tools and `get_schema`](../README.md#refresh-clients-after-migration-0013) in one client. Check a Project with a Quote, scheduled Work, a shared Order and its Document using reads only. Resume writes once the checks pass. If they fail, keep writes paused and agree on recovery before restoring anything.

- After Time Travel, check the database's `__alchemy_migrations` and table names. A database through 0012 (`projects`, `visits`) needs the saved pre-rename Worker. One through 0013 (`property_projects`, `dining_visits`) needs the matching new Worker. Rolling back only the Worker after migration leaves it querying missing tables.
- A zip restore upgrades a copy to the **destination** schema. Use the Worker from the checkout that deployed the fresh stage, even for a pre-rename zip. Repeat the read checks before switching clients.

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

Use only a backup you made and trust. The command runs `database.sql` in local SQLite and holds the archive in memory. For `.zip.age`, [decrypt it with age](../README.md#encrypting-backups) first, in a private folder outside the repo and any synced folder. Keep the original encrypted copy.

For a cloud stage with files to restore, [create an R2 API token](https://developers.cloudflare.com/r2/api/tokens/) with **Object Read & Write** for only the new stage's `FILES` bucket. Set `ATTIC_RESTORE_ACCESS_KEY_ID` and `ATTIC_RESTORE_SECRET_ACCESS_KEY` to its S3 access key ID and secret access key in your shell or as 1Password references in `.env`. The restore command uses them for [create-only writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/). The Worker never needs them. Revoke the token and remove the settings after the attempt. Local stages need neither setting.

Use the stage name you just deployed, replacing `recovery` with `prod` only for a fresh production deployment:

```bash
vp run restore recovery /path/to/attic-backup.zip
```

Check the stage and approve the single `Restore` action. A stage in `.alchemy/` on this machine takes precedence over a cloud stage of the same name. The command checks every zip entry's CRC before running the export, then checks the export, row counts, file sizes and MD5s against `manifest.json`. Checksums detect accidental damage. They cannot tell you who made the zip.

**For an older backup, use the same command.** Deploy the fresh stage from this checkout first. The backup's migration names and hashes must match the start of the stage's history, and that history must match the checkout. Attic applies the missing migrations to a copy in memory. It leaves the zip and the stage's migration history alone. If migration 0007 would discard any `dish_interests`, restore stops. Recover those rows separately before continuing.

The database must contain only the unmodified starter Categories, and the R2 bucket must be empty. Restore creates each file under its original R2 key and stops if another writer has taken it. It reads back every file, including those kept for undo, to check its MD5 and its type when given. Then one D1 batch checks the database is still fresh, replaces the starter Categories and loads the other rows without adding a Change.

**If the command stops, keep clients disconnected.** R2 cannot roll back with D1. A failed run can leave files behind, and a lost reply can mean a completed restore. Inspect both stores before retrying. If in doubt, keep the failed stage isolated and start with another empty one. Never empty a live stage to get past a refusal.

## Open a Receipt before switching clients

1. Check `filesChecked` against the manifest. `tablesChecked` covers Attic's tables after migration, excluding `__alchemy_migrations`, so it can differ from an older manifest. If `documentsWithoutFile` is nonzero, inspect `documents_without_a_file` in the manifest. Those Documents lacked files when the backup was taken. Look for the files in an earlier backup.
2. Connect one client to the new address ending in `/mcp` and sign in again. Choose a Receipt from `files` with a `document.id`. Ask for `get_document_link` with that id, open the returned link yourself, and check the Receipt. Check a recent Change and the records it touched. Do not assume a save made after the backup survived, even if you still have its retry key.
3. Once satisfied, reconnect the remaining clients and update the callback if the address changes. Remove the decrypted working copy. For a drill, disconnect the test client, remove the extra callback and retire only the disposable stage after checking its name. `vp run backup` always reads `prod`.
