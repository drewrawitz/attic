# The User takes a backup by hand, of the database and the files

ADR 0016 set up a nightly backup that the Worker pushes to a bucket at another provider. It is still off: it needs that provider, a second Cloudflare token, and a Cron Trigger. And it covers the database alone, since the copy of the files (issue 60) was closed as not planned. So nothing copies the Receipts and photos in R2 anywhere.

Attic is not changed every day. A User who records a repair or files a Receipt now and then needs a backup after they do, not one every night. `vp run backup` takes one when they ask:

- **It takes the database and every file.** It asks Cloudflare's API for an export of the database, and downloads every object in `FILES`. It finds both in Alchemy's state for the `prod` stage, the one `vp run deploy` deploys, and never guesses them from their names.
- **Everything in the zip is checked.** Each file is checked against the MD5 R2 has for it, or against its size alone where R2's ETag is not an MD5, as for a file uploaded in parts. The export has to load into SQLite. Anything that fails stops the backup, and no zip is left. A Document whose file is not in R2 does not stop it: the manifest lists the Document, and the command says so, since that is when a backup is wanted most.
- **One zip a backup**, named by when it was taken, holding `database.sql`, the files under `files/` by their keys in R2, and `manifest.json`. The manifest says how many rows each table has, and which Document each file belongs to, with its title, so the zip can be read without Attic.
- **The zip goes into a folder, and nowhere else.** `ATTIC_BACKUP_DIR` names the folder. A folder that a sync client watches, such as Google Drive for desktop, puts each backup off the machine with no code for any one service and no second account's credentials in Attic. The zip is written under another name and renamed once it is whole, so the sync client never uploads half of one.

## Considered options

- **Turn on the nightly backup of ADR 0016.** It needs a bucket at another provider, a key, and a token, all to cover the database alone. It runs every night whether anything changed or not.
- **Upload to Google Drive through its API.** The command would need an OAuth client of its own, and a refresh token kept somewhere and renewed. A sync client does the same with nothing in the repo, and works the same for another service.
- **Keep the files apart from the database.** Two copies that are taken at two times do not match each other. One zip is one moment.

## Consequences

- ADR 0016 turned down a backup pulled from outside Cloudflare because a machine has to be on and a Cloudflare token kept on it. For a backup taken by hand, the machine is on by definition, and the token is the deploy token, which `.env` holds already.
- The nightly backup stays. It is off unless configured, and a User who wants one every night can still turn it on.
- A backup is only as fresh as the last time the User took one. Nothing reminds them.
- An export blocks the database's other requests while it runs, for a moment at this size. A client that calls Attic then waits.
- The command reads every file every time. That is about 60 MB today, and the run takes seconds. If the bucket grows to where that is too slow, it can skip files that an earlier zip holds already.
- A backup is only as good as the restore that was run from it, and none has been run from a zip yet. That is a follow-up to issue 61.
- The zip holds the User's Receipts and the details of their home. It is as safe as the folder it is in and the account that folder syncs to.
