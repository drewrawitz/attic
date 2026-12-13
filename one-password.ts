// A setting can be kept in 1Password, with only a reference to it in .env, such as
// `op://Private/Attic/cloudflare-token`. Run under 1Password's CLI, as
// `op run --env-file .env -- vp run deploy`, a command gets each value in its place in its
// environment, which Alchemy and `vp run backup` read before .env. Run without it, the command
// would read the reference itself, and a deploy would bind it as if it were the value. So a
// reference stops the command instead, and says how to run it.

/** Whether a setting is a 1Password reference that was not put in its place. */
export const isReference = (value: string) => value.trim().startsWith("op://");

/** Why a command stopped at a setting that is a reference, and how to run it. */
export const unresolvedReference = (name: string) =>
  `${name} is a 1Password reference, not its value, so this command was not run under 1Password's CLI. ` +
  "Run it as `op run --env-file .env -- vp run <command>`, which puts each value in its place.";
