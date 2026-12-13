# The User takes a backup by hand, of the database and the files

This replaces ADR 0016. The nightly export needed a bucket at another provider and a second Cloudflare token. It covered the database alone, leaving out the Receipts and photos in R2.

Attic is not changed every day. A User who records a repair or files a Receipt now and then needs a backup after they do, not one every night. `vp run backup` takes one when they ask:

- **It takes the database and every file.** It asks Cloudflare's API for an export of the database, and downloads every object in `FILES`. It finds both in Alchemy's state for the `prod` stage, the one `vp run deploy` deploys, and never guesses them from their names.
- **Everything in the zip is checked.** Each file is checked against the MD5 R2 has for it, or against its size alone where R2's ETag is not an MD5, as for a file uploaded in parts. The export has to load into SQLite. Anything that fails stops the backup, and no zip is left. A Document whose file is not in R2 does not stop it: the manifest lists the Document, and the command says so, since that is when a backup is wanted most.
- **One zip a backup**, named by when it was taken, holding `database.sql`, the files under `files/` by their keys in R2, and `manifest.json`. The manifest says how many rows each table has, and which Document each file belongs to, with its title, so the zip can be read without Attic.
- **The zip is encrypted, when there is a key to encrypt it to.** It is encrypted with age to a public key in `ATTIC_BACKUP_RECIPIENT`. The private key that opens it is kept in the User's password manager, and never in `.env` or the repo. Encrypting needs no secret, so `vp run backup` holds none, and a copy of `.env` opens no backup. The key is a post-quantum hybrid, since a backup is kept for years. `vp run backup:keygen` makes the pair, and writes neither half anywhere.
- **The zip goes into a folder, and nowhere else.** `ATTIC_BACKUP_DIR` names the folder. A folder that a sync client watches, such as Google Drive for desktop, puts each backup off the machine with no code for any one service and no second account's credentials in Attic. The zip is written under another name and renamed once it is whole, so the sync client never uploads half of one.

## Considered options

- **Keep the nightly export as an option.** It would give the User a daily copy of the database even if they forgot to take a backup. That leaves a second export to maintain and still depends on the User to back up the files.
- **Upload to Google Drive through its API.** The command would need an OAuth client of its own, and a refresh token kept somewhere and renewed. A sync client does the same with nothing in the repo, and works the same for another service.
- **Encrypt with a passphrase.** The command would need the secret every time it runs, kept in `.env` or brought in from a password manager, and a backup would be as strong as the passphrase. A public key needs no secret to encrypt with.
- **Rely on the encryption of the place the zip syncs to.** Google Drive encrypts what it stores, with keys Google holds, so anyone who gets into the account reads the zip.
- **Keep the files apart from the database.** Two copies that are taken at two times do not match each other. One zip is one moment.

## Consequences

- ADR 0016 turned down a backup pulled from outside Cloudflare because a machine has to be on and a Cloudflare token kept on it. For a backup taken by hand, the machine is on by definition, and the token is the deploy token, which `.env` holds already.
- The Worker holds no backup credentials. Its Cron Trigger runs only the file sweep (ADR 0011).
- A backup is only as fresh as the last time the User took one. Nothing reminds them.
- An export blocks the database's other requests while it runs, for a moment at this size. A client that calls Attic then waits.
- The command reads every file every time. That is about 60 MB today, and the run takes seconds. If the bucket grows to where that is too slow, it can skip files that an earlier zip holds already.
- A backup is only as good as the restore that was run from it, and none has been run from a zip yet (issue 95).
- Without `ATTIC_BACKUP_RECIPIENT`, the zip is not encrypted. It holds the User's Receipts and the details of their home, so it is then as safe as the folder it is in and the account that folder syncs to. The command says so after every backup it does not encrypt.
- The zip is made in a temporary folder only the User can read, and removed once it is encrypted into the folder. An unencrypted copy never reaches the folder a sync client watches.
- A lost private key loses every backup encrypted to it. It has to be kept where the User keeps what they cannot lose, and a new key pair only covers the backups after it.
- Opening a backup takes age 1.3 or later, for the hybrid key. The JavaScript library the command encrypts with, `age-encryption`, is written by age's author and pinned.
