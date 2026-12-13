# Backups are manual only

On 2026-12-13 we decided to remove the nightly database export. This supersedes [ADR 0016](0016-the-worker-pushes-its-own-backup-and-never-deletes-from-it.md) and reverses the decision in [ADR 0018](0018-the-user-takes-a-backup-by-hand.md) to keep the export as an option.

The User changes Attic occasionally and can run `vp run backup` after a change worth keeping. That command copies the database, Receipts and photos together. Keeping the nightly export would mean maintaining a second way to copy the database, a separate Cloudflare token and a bucket at another provider. The User would still have to back up the files by hand.

## Consequences

- Changes since the last manual backup have no copy outside Cloudflare unless the User makes one.
- The Worker holds no backup credentials. Its Cron Trigger runs only the file sweep (ADR 0011), so the 30-day undo window stays the same.
