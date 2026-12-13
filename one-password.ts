// A backup needs Cloudflare credentials to read Alchemy's state and the backup settings
// themselves. It has no use for the Worker's other secrets.
export const backupSettings = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "ATTIC_BACKUP_DIR",
  "ATTIC_BACKUP_RECIPIENT",
];

/** Whether a setting is a 1Password reference that was not put in its place. */
export const isReference = (value: string) => value.trim().startsWith("op://");

/** Why a command stopped at a setting that is a reference, and how to run it. */
export const unresolvedReference = (name: string) =>
  `${name} is a 1Password reference, not its value. ` +
  "Check the reference in .env and run `vp run deploy` or `vp run backup`. " +
  "For dev, use `op run --env-file .env -- vp run dev`.";
