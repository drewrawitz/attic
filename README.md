<h1 align="center">
  <img src="docs/assets/logo.png" alt="Attic" width="220">
</h1>

Attic is a personal, self-hosted record of the things you want to remember about your life.

It starts at home. Save repairs and receipts, appliance models and part numbers, paint colors, and a catalog of your belongings. Later, ask your AI client, “Who fixed the sink last time?” or “Which filter fits the fridge?”

Attic grows [one domain at a time](docs/adr/0017-one-domain-at-a-time.md). Each family member has one record across domains. You can save how they like their food without giving them access to Attic. Contractors and other service providers have separate Vendor records.

[Dining](https://github.com/drewrawitz/attic/issues/80) lets you look up a Restaurant branch without saving it. Your first recap adds the branch with the meal. Each person can rate a dish or the whole meal from 1 to 5, including decimals like 3.4, or just say what they thought. Afterward, open one link to file menu pages, plate photos and an optional Receipt. Pick the originals in any order, match them to labels and confirm. The recap stays saved even if you skip the files.

Before you go back, ask “When did we last eat here? What did I order, and what did we want to try next?” `get_dining_history` checks the branch's last recorded meal separately from your last Order. It shows who shared a plate, who only tasted it, each person's Review and the original notes. If dates overlap, it shows which meals could have been last.

[Vehicles](https://github.com/drewrawitz/attic/issues/118) stay on the same Item as you move. Ask “Which wipers fit, and what did I buy?” Find the car with `search`, then give `get_vehicle` its Item id as `vehicle`. The reference separates specifications from installed Parts. Ask for `section: "documents"` to find each original once, even if you filed it on both the car and the Work.

Ask “What was our previous plate?” or “Did the new title arrive?” with `get_vehicle`, `section: "paperwork"`. You can keep both histories without logging Work. Read the Item first, then use `save_item` with the complete list you're changing, `data.vehicle.registrations` or `data.vehicle.titles`. Put a new plate, state or title first and keep the older entries behind it. Mark a title `received` in place. A renewal changes only the first registration's `expires_on`. The default reference and `due` use that date without showing plate or title numbers.

For one shop visit, give `log_vehicle_service` the same `vehicle`, a `kind` and a `title`. Record the Cost once, with optional mileage if you know the date. For example, `services: [{"slug":"oil-change"},{"slug":"tire-rotation"}]` records two services on one piece of Work. Correct that Work by id. Use `log_work` for expenses shared across vehicles.

For a replacement, include the Part on the service, for example `{"slug":"mount-tires","installed_part":{"slug":"tires","name":"All-season tires","size":"205/55 R16"}}`. For a renewal, give `purpose: "paperwork"` and `registration_expires: "2028-06"`. The visit date decides what becomes current on the Item, independently for each fact. If Attic asks which is current, use `resolve_current` with your answer. One `undo` reverses the visit and its Item changes together.

Record the shop's advice separately, for example `recommendations: [{"service":"oil-change","description":"Change at 53,250 miles or in March, whichever comes first.","at_miles":53250,"next_due":"2027-03","whichever_first":true}]`. At 52,800 miles that leaves 450 miles to the mileage limit. March still matters. For “in 5,000 miles” use `in_miles: 5000` instead of `at_miles`. Only a reliable reading from that visit can establish the threshold.

Ask “What should I take care of in the next 90 days?” with `due` and `days: 90`. March appears as an approximate hint once the window reaches it. Registration appears separately under deadlines. A later oil change clears the hint and leaves the original advice in `get_vehicle`. Mileage alone never puts a service on the calendar.

Ask “Where can I get the next rotation?” with `get_vehicle`, `section: "advice"` and `service: "tire-rotation"`. Include `benefits: [{"service":"tire-rotation","description":"Free rotations for the life of this set"}]` on the installation service to keep the terms with that purchase. The answer points to the shop and Documents for the current set. Check eligibility with the shop. History keeps the original terms after a replacement.

Ask “When was the last rotation?” with `get_vehicle`, `section: "history"` and `service: "tire-rotation"`. Each match shows the whole visit, including the other services and links to its Documents. Follow `next_offset` for older Work. Omit `service` to include unstructured Work and see Costs across all pages, with shared expenses separate.

For “How far have these tires traveled?”, pass the installation's Work id as `since_work` in history. If they went on at 20,000 miles and the last reliable reading was 23,500 at an inspection, that's 3,500 miles through the inspection. If the dashboard reads 24,100 today, your client can answer 4,100 miles without saving the reading. Older Work with `data.odometer` needs `data.odometer_unit` of `mi` or `miles` on the same record.

Attic has no app. Your own AI clients connect to a remote MCP server on Cloudflare (Workers, D1, R2, KV). One deployment serves one User.

## Layout

- `apps/server` is the Worker. It answers requests and runs the [nightly file sweep](#nightly-file-sweep).
- `packages/core` is the domain logic, written with Effect. Nothing in it is specific to Workers, so its tests run in Node.
  Every tool is declared there with `defineTool`, one file each in `src/tools/`, and listed in `src/index.ts`. The Worker registers whatever is on that list. A prompt, which `src/prompt.ts` describes, is a fixed text for a client to follow. `src/index.ts` has a list of those too, and the Worker registers it the same way.
  A tool that writes does its reads, builds its statements, and hands them to `Write` in `src/write.ts`. That runs them as one atomic batch, together with the Change that records them. `src/records.ts` is the one place that says what a record of each type is and what it points at. A Change's snapshots are built from it, and `undo` works from it. `src/save.ts` holds the rules every save tool follows. `defineSave` in `src/save-tool.ts` handles retries and reads back the saved record.
  The rules about what a save names are each in one place too. `src/property.ts` works out the Current property, with today's date in the configured timezone. `src/space.ts` and `src/vendor.ts` find a Space or a Vendor by its name, or create it on first use. `src/category.ts` finds a Category, or lists the closest matches. `src/project.ts` finds a Project by its id. `src/note.ts` writes the optional Note of a save. `src/money.ts` takes an amount in dollars, stores it as cents, and writes one out in the configured currency.
- `alchemy.run.ts` declares the Cloudflare resources: the Worker and its Cron Trigger, the D1 database, the R2 bucket, and the KV namespace.
- `migrations/` is the database schema. It is applied on every deploy, and to the local database on every start.
- `test/` runs the stack in `alchemy.run.ts` on local simulators. Tests for the deploy command and [backup by hand](#backup-by-hand) run without a stack.
- `household/` is a made-up household: one small set of records that the tests of the read tools share, and two commands that load it into a stage's database and remove it again.
- `backup/` takes a [backup by hand](#backup-by-hand) and [restores it into a fresh stage](docs/restore.md).
- `run.ts` starts deploys, backups and restores through the [1Password CLI](#keeping-secrets-in-1password) when needed. `one-password.ts` checks for references that are still unresolved.
- `docs/adr/` records decisions and the reasons behind them.
- `GLOSSARY.md` is the vocabulary used in code and docs.

## Retrying a save

Every `save_*` tool, `add_note`, `log_work`, `log_vehicle_service` and `log_dining_visit` takes an optional `idempotency_key`. Have the client generate a fresh key before the first attempt, for example with `crypto.randomUUID()`. Send one key for the whole call, even for a list. Use up to 128 characters and keep personal details out of it. Without a key, repeating the call can save twice.

If the reply gets lost, retry the same tool with the same key and input. A reply with `replayed: true` gives the original Change and record ids, even if someone has since edited or undone that Change. Use `get_record` for current details, the Project for a Quote, or `get_schema` for a Category. A different tool or input with a used key is refused. Give a second meal its own key even if the order was identical.

If another Change lands while Attic plans your save, Attic can refuse the save even when the Change affects an unrelated record. This applies with or without a key. Check the latest records before trying again. If you still need the same save, reuse its original input and key.

### Refresh clients after migration 0013

Reconnect or refresh the client's MCP tool list (`tools/list`), call `get_schema` again and update saved instructions and SQL using [the table renames](migrations/0013_qualified_names.sql). The old names have no aliases. For an outstanding keyed save, send the **same key and input** to the replacement tool, even if the Change has since been undone. Without a key, check the records before repeating a save.

| Previous tool   | Call now                |
| --------------- | ----------------------- |
| `log_visit`     | `log_dining_visit`      |
| `save_project`  | `save_property_project` |
| `save_quote`    | `save_project_quote`    |
| `save_category` | `save_item_category`    |

Old Changes still show the original tool names. Record types such as `visit` and `order` stay the same, as do `log_work` and the `work` table.

## Development

- Install dependencies:

```bash
vp install
```

- Format, lint, and type check:

```bash
vp check
```

- Run Attic on your machine:

```bash
vp run dev
```

This is [`alchemy dev`](https://alchemy.run/cloudflare/local-development). The Worker runs in workerd at `http://localhost:1337` with local D1, R2, and KV behind it, and it reloads when a file changes. It starts with no Cloudflare account and no `.env`. The local data lives in `.alchemy/`, which git ignores. Delete that folder to start over.

Nothing answers without a token except the sign-in pages, so to use Attic locally you sign in the same way as on a deployed copy. That needs the three Google values in `.env` ([Sign-in with Google](#sign-in-with-google) says where they come from), and `http://localhost:1337/callback` among the Google client's redirect addresses. Until they are set, the sign-in page says which ones are missing. Two things can trip up a local sign-in:

- The sign-in cookies are marked secure. Chrome keeps those for a plain `http://localhost` address. A browser that does not will say that sign-in did not finish as soon as you press Allow.
- If something else already holds port 1337, `alchemy dev` serves on 1338 instead and says so when it starts. Google then refuses the sign-in, because the redirect address no longer matches.

- Run the tests:

```bash
vp run -r test
```

Both suites apply the real files in `migrations/`. The tests in `packages/core` run in Node and pin the rules the schema enforces, on an in-memory Node SQLite database. Node SQLite and D1 are not the same build (ADR 0006), so the tests in `test/` also run the real Worker and the real migration on local D1. They use [Alchemy's test harness](https://alchemy.run/testing/test-harness) in dev mode, which runs the same local simulators as `vp run dev`. Neither suite needs a Cloudflare account.

The tests in `test/` also sign in, and they need no Google account and no `.env`. They bring their own settings, and a stand-in for Google on your machine answers the two calls the Worker makes to it. The Worker finds Google through `GOOGLE_TOKEN_URL` and `GOOGLE_USERINFO_URL`, which only dev mode reads. A deploy always uses Google's own addresses.

Dev mode also reads `SIGNING_KEY`, which the tests set so they can sign links that have run out. A `SIGNING_KEY` in `.env` changes how `vp run dev` signs its links. A deploy always uses the key Alchemy made.

To test the file sweep, Alchemy's local runtime fires the Worker's `scheduled` handler and the test checks which files remain in local R2. The manual backup tests use a stand-in for Cloudflare's API.

A test in `packages/core` starts on the first day of 1970, because Effect gives each test a clock that stands still. One that goes by today's date sets the day first, with `todayIs` in `test/call.ts`. The tests in `test/` run on the real clock, with the timezone left at UTC and the currency at USD.

The files in `test/` that run the Worker share one stage, one Worker, and one port, so they run one after another. The tests of a tool that reads load [the made-up household](#the-made-up-household) first. The local database is kept between runs, so a test of a tool that writes takes its own rows out again.

- Run all of the above checks before pushing:

```bash
vp run ready
```

### The made-up household

`household/records.ts` holds one small set of made-up records: two Properties, a fridge with a water filter, a plumber, an outdoor lighting Project with two Quotes, and enough else to answer the household questions in `AGENTS.md`. Nothing in it is real, and every id in it starts with `seed-`.

The tests load it themselves. To look at it from a client, load it into a stage's database, and remove it when you are done:

```bash
vp run household:load --stage <stage>
```

```bash
vp run household:remove --stage <stage>
```

The stage is `dev_<your user name>` for the database behind `vp run dev`, which can be running, and `prod` for the deployed copy. A stage that `vp run dev` or the tests made on this machine is found in `.alchemy/` and needs no Cloudflare account. Any other stage is looked up in the Cloudflare account in `.env`.

Each command is `alchemy deploy` of a small stack in `household/` that holds one Action. It shows a plan with that one Action, asks before it runs, and then says how many rows went each way, such as `{ removed: 0, loaded: 85 }`. It runs as one atomic batch, so it either all happens or none of it does.

- Loading takes any earlier copy out first, so loading twice leaves one copy.
- Removing deletes every row whose id starts with `seed-`, says how many that was, and leaves none behind. Your own records have ULIDs for ids, which never start that way. The one id you choose yourself is a Category's, so the set's Categories are removed by their exact ids, and a Category of yours is left alone whatever it is called.

Alchemy remembers the stack under the name `attic-household`, beside `attic`. That record holds only the last answer, and it is harmless to leave.

## Deploying your own copy

One deployment serves one User, so you deploy Attic to your own Cloudflare account. It is built to fit the Workers Free plan.

### What the Cloudflare account needs first

- **A workers.dev subdomain.** A new account picks one the first time it opens Workers & Pages in the dashboard.
- **R2 enabled.** Cloudflare asks for a payment method before R2 can be used, even on the free tier.
- **An API token**, scoped to the one account. A token with these permissions was enough for a first deploy to a workers.dev address. Whether every one of them is needed has not been tested:
  - Account: Workers Scripts Edit, Workers KV Storage Edit, Workers R2 Storage Edit, D1 Edit, Secrets Store Edit, Workers Tail Read, Account Settings Read
  - User: User Details Read
- **A choice of address.** Either the Worker's workers.dev address, or a domain on a zone that is already in the account. The address ends up in Google's redirect settings and in every client's connector config, so changing it later means reconnecting everything.

A custom domain has not been deployed yet, so that path is untested. The token should also need Workers Routes Edit, Zone Read, and DNS Edit on the zone.

### Sign-in with Google

Attic has no passwords. A client signs in through Google, and only the Google accounts you list get in. That takes a Google OAuth client of your own, which is free.

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project for Attic alone. The sign-in screen is set up once for a whole project, so a project shared with other apps would share its name and audience too.
2. Set up the sign-in screen (Google Auth Platform, then Audience):
   - **External**, left in **Testing**, is the choice for most people. Add your own Google account as a test user. Testing mode is enough, because Attic only asks Google who you are.
   - **Internal**, if your Google account belongs to a Google Workspace organization. Google then turns away everyone outside the organization itself, and there are no test users to manage.
3. Create an OAuth client of type **Web application**, with two redirect addresses:
   - `https://<your Attic address>/callback`. Without `ATTIC_DOMAIN` that address is `attic.<your workers.dev subdomain>.workers.dev`.
   - `http://localhost:1337/callback`, for `vp run dev`.
4. Put the client's id and secret in `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and the Google accounts that may sign in as `ALLOWED_EMAILS`, separated by commas.

Attic asks Google for the account's email and name and nothing else, and it does not keep Google's tokens. An email only counts if Google has verified it.

### Deploy

1. Copy `.env.example` to `.env` and fill it in.
   - Leave `ATTIC_DOMAIN` empty to use the workers.dev address.
   - Set `ATTIC_TIMEZONE` to the timezone you live in, as an IANA name such as `America/New_York`. It is where the tools read today's date, which decides whether a Property is still current on its last day. Left empty it is `UTC`, where the date is a day ahead or behind yours for part of every day.
   - Set `ATTIC_CURRENCY` to the currency your amounts are in, as an ISO code such as `EUR`. Attic stores an amount as a plain number, so the currency is only used to write one out in a Note, such as "Marked sold on 2026-09-20 for $450.00." Left empty it is `USD`.
2. Deploy:

```bash
vp run deploy
```

This is `alchemy deploy --stage prod`. It shows a plan and asks before it changes anything. It creates a Worker named `attic` with one Cron Trigger, a D1 database, an R2 bucket, and a KV namespace, applies any migration in `migrations/` that the database has not seen, and prints the address and the database's id. It stops if one of the three Google values is empty, if `ATTIC_TIMEZONE` is not a timezone, or if `ATTIC_CURRENCY` is not a currency.

The Worker also gets a secret that you do not set. It signs the cookie that remembers which clients a browser has already allowed. Alchemy makes it on the first deploy and keeps it in its state store, so later deploys bind the same value.

To connect a client, give it the address plus `/mcp`. It registers itself, opens the sign-in page in your browser, and gets a token once you have signed in with a Google account on the list. Registration and the sign-in page are open to anyone, so a caller that keeps hitting them is slowed down. The limits are five registrations and ten sign-in page requests a minute for each IPv4 address or IPv6 network. Cloudflare counts them loosely: a burst gets a few seconds and a few dozen requests in before the refusals start, so this is a brake and not an exact count.

Use `vp run deploy`, not a bare `alchemy deploy`. Alchemy's own default stage is `live_<your user name>`, so a bare deploy would plan a second copy of everything, with a Worker named `attic-live-<your user name>`.

The first deploy to an account also asks to set up [Alchemy's state store](https://alchemy.run/state-store), which is where Alchemy remembers what it has deployed. That is one more Worker, named `alchemy-state-store`, and a Secrets Store.

To deploy a second copy next to the first, pick another stage. Its Worker is named `attic-<stage>` and it gets its own database, bucket, and namespace:

```bash
vp exec alchemy deploy --stage staging
```

### Keeping secrets in 1Password

`.env` holds two secrets as plain text: `CLOUDFLARE_API_TOKEN`, which can deploy and read everything in the account, and `GOOGLE_CLIENT_SECRET`. With [1Password's CLI](https://developer.1password.com/docs/cli/), each can stay in 1Password, and `.env` holds only a reference to it. Nothing in Attic needs this: a value in `.env` works as before.

1. Install the CLI, such as with `brew install --cask 1password-cli`, and turn on its integration with the 1Password app (Settings, Developer, Integrate with 1Password CLI). Then each command asks for your fingerprint or password before it reads a secret.
2. Save each secret in an item in 1Password, and put a reference to it in `.env` in place of its value. 1Password's "Copy Secret Reference" gives one, such as:

   ```bash
   CLOUDFLARE_API_TOKEN="op://Private/Attic/cloudflare-token"
   GOOGLE_CLIENT_SECRET="op://Private/Attic/google-client-secret"
   ```

3. Deploy or take a backup as usual:

   ```bash
   vp run deploy
   vp run backup
   ```

Both commands start `op run` for you when they need a reference in `.env`. Values already set in your shell take precedence over `.env`. If the CLI is missing or you cancel, the command stops. A backup only looks up the Cloudflare credentials, backup folder and encryption recipient in `.env`. It keeps 1Password's output masking on.

For interactive approval, Alchemy needs a direct connection to your terminal. Deploys and restores use `op run --no-masking` in that case, so 1Password won't hide secrets if a tool prints them. Check terminal output before sharing it. A restore only looks up Cloudflare credentials in `.env`.

For development with a reference, use `op run --env-file .env -- vp run dev`.

Any setting can be a reference. The age private key that opens a backup can stay in 1Password the same way, as [Encrypting backups](#encrypting-backups) shows. Leave `OP_SERVICE_ACCOUNT_TOKEN` unset: a service account reads secrets with no fingerprint, so any program on the machine could.

### Backup by hand

`vp run backup` takes a copy of everything in Attic, whenever you run it: the database, and every file in R2, the Receipts and photos. Run it after you change something you would not want to record again (ADR 0018).

It writes one zip into the folder named by `ATTIC_BACKUP_DIR` in `.env`, such as `~/attic-backups`. Point it at a folder that Google Drive for desktop, or another sync client, watches, and each backup leaves the machine by itself. The zip is only written there once it is whole, so the sync client never uploads half of one.

```bash
vp run backup
```

It backs up the stage `vp run deploy` deploys, with the same `CLOUDFLARE_API_TOKEN`, and finds the database and the bucket in Alchemy's state. A zip, such as `attic-backup-2026-12-12-194425.zip`, holds:

- `database.sql`: an export of the database, as Cloudflare makes it.
- `files/`: every file in R2, under its key, which is the id of its Document, with the ending of its type, as in `files/01M6MY4HWVGWCQ5YDTT2R84NAM.png`.
- `manifest.json`: how many rows each table has, and for each file its key, size, type, MD5, and the Document it belongs to, with its title.

Every file is checked against the MD5 R2 has for it, and the export has to load into SQLite. If anything fails, the command stops, says why, and leaves no zip. A Document whose file is not in R2 does not stop it: the command lists the Document, and so does the manifest.

It needs nothing set up in Cloudflare. A file deleted from Attic stays in R2 for 30 days, so that undo can bring it back, and a backup in that time has it too, with no Document. See [Restoring Attic](docs/restore.md) to roll back the database or recover the records and files from a zip.

#### Encrypting backups

The zip holds your Receipts and the details of your home. Unencrypted, it is as safe as the folder it is in and the account that folder syncs to. Encrypted, the account only holds a file it cannot read.

A backup is encrypted with [age](https://age-encryption.org) to a public key, and only the matching private key opens it. The public key goes in `.env`, and cannot open anything. The private key goes in your password manager, and nowhere else. So `vp run backup` needs no secret to encrypt, and a copy of `.env` opens no backup.

1. Make a key pair, in your own terminal, and not where anything records what it prints:

   ```bash
   vp run backup:keygen
   ```

2. Save the private key it prints, `AGE-SECRET-KEY-PQ-1...`, in your password manager. Without it, no backup can be opened, by you or anyone.
3. Put the public key it prints in `.env` as `ATTIC_BACKUP_RECIPIENT`, and clear your terminal.

From then on each backup is `attic-backup-<date>-<time>.zip.age`. The zip is made in a temporary folder only you can read, encrypted on its way into `ATTIC_BACKUP_DIR`, and the temporary folder is removed, so an unencrypted copy never reaches the folder that syncs.

The key is a post-quantum hybrid, since a backup is kept for years. To open a backup, install age 1.3 or later, such as with `brew install age`, and give it the private key. With 1Password's CLI, the key goes straight from 1Password to age, and is never written to disk:

```bash
age -d -i <(op read "op://<vault>/<item>/<field>") attic-backup-2026-12-12-194425.zip.age > attic-backup.zip
```

### Upgrading from nightly backups

If you enabled nightly backups, remove `BACKUP_ENDPOINT`, `BACKUP_REGION`, `BACKUP_BUCKET`, `BACKUP_ACCESS_KEY_ID`, `BACKUP_SECRET_ACCESS_KEY` and `CLOUDFLARE_EXPORT_TOKEN` from `.env` and remove their saved values from 1Password. Keep `CLOUDFLARE_API_TOKEN` and the `ATTIC_BACKUP_*` settings for [manual backups](#backup-by-hand).

Run `vp run deploy` to remove the old settings from the Worker. **Deploying does not revoke the credentials.** Revoke the D1 export token in Cloudflare and the backup bucket's access key at its provider.

### Nightly file sweep

Each night the Worker removes files from R2 that have had no Document for more than 30 days. Until then, `undo` can bring back a deleted Document with its file. The sweep makes no backup and leaves your [manual backups](#backup-by-hand) alone.

The sweep uses one of the [five Cron Triggers per account on Workers Free](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits). It runs at 3 a.m. standard time in `ATTIC_TIMEZONE`, or 4 a.m. where clocks move forward an hour for summer.

The Worker's log says how many files it removed, how many bytes they held, and how many files are still in the 30-day window. If the sweep fails, the log names the step, the error type and the numeric code when available. The Worker tries again the next night.
