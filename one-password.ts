// `vp run deploy` starts `op run` when needed. Check again where settings are used,
// since Alchemy can also be called directly and must never bind a reference as a value.

/** Whether a setting is a 1Password reference that was not put in its place. */
export const isReference = (value: string) => value.trim().startsWith("op://");

/** Why a command stopped at a setting that is a reference, and how to run it. */
export const unresolvedReference = (name: string) =>
  `${name} is a 1Password reference, not its value. ` +
  "For a deploy, check the reference in .env and run `vp run deploy`. " +
  "For dev or backup, use `op run --env-file .env -- vp run <command>`.";
