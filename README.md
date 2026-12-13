# Invoice forwarder: XgenPlus mail → WhatsApp (free)

A live listener on GitHub Actions keeps one connection to your inbox open. The mail server tells it the moment a new mail arrives, and only then is the mail opened. A mail from a listed sender, or with a keyword in its subject or file name, has its PDF sent to your WhatsApp numbers within seconds. There is no 5-minute timer. A Vercel dashboard sets the rules, links WhatsApp and shows what was forwarded. Your computer is never needed after setup.

## Setup

1. **Upstash (free database).** Create a Redis database. Copy the REST URL and REST token.
2. **GitHub repository (public).** The files `package.json`, `api`, `public`, `lib`, `worker` and the folder `.github` must sit at the top level of the repository, not inside another folder. Check that `.github/workflows/listen.yml` and `.github/workflows/link.yml` exist. Web uploads often skip folders that start with a dot; if they are missing, use Add file > Create new file, type the path `.github/workflows/listen.yml`, and paste the file's contents. Do the same for `link.yml`. If you used an older version, delete `.github/workflows/poll.yml` and `worker/run.mjs`.
3. **GitHub secrets** (repo Settings > Secrets and variables > Actions): `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASS`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.
4. **GitHub access token for the dashboard.** GitHub > your profile picture > Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token. Repository access: Only select repositories, choose this repo. Repository permissions: **Actions: Read and write**. Copy the token.
5. **Vercel environment variables:** `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `ADMIN_PASSWORD`, `GITHUB_TOKEN` (from step 4), `GITHUB_REPO` (like `yourname/yourrepo`), and `GITHUB_BRANCH` only if your branch is not `main`. Redeploy after adding them.
6. **Open the dashboard,** sign in and press **Start listener** (or run "Mail listener" from the repo's Actions tab). After about a minute the top panel says "Watching your inbox".
7. **Link WhatsApp:** press **Link WhatsApp**, type your number, wait about a minute for the pairing code, then enter it in WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead.
8. **Set your senders, keywords and recipient numbers** and press Save changes. The first start only records where your inbox is now; older mail is never sent.

## How it works

- The listener runs as a GitHub job of about 5 hours 50 minutes (the job limit is 6 hours). Before it ends it starts the next one, so you never need to restart it. While it is running, GitHub does nothing on a timer to check your mail.
- The schedule in `listen.yml` (every 30 minutes) is only a safety net. If a listener is running it exits in a few seconds; if the chain ever broke, it starts a new one. It never checks mail itself.
- When a listener starts, it first looks at everything that arrived since the last mail it handled, so nothing is lost during a restart.
- As a quiet backstop the listener also looks at the inbox every 10 minutes over its open connection, in case a mail server skips an alert. Set the secret or workflow variable `SAFETY_SWEEP_MINUTES` to `0` to turn that off.
- If your mail server cannot send instant alerts, the dashboard says so and the inbox is checked every minute instead.
- **Check inbox now** asks the running listener to look again; it picks the request up within a minute. Saving settings does the same, so a mail that was waiting for a recipient number goes out right after you save.

## Duplicates and words to leave out

- **Send each invoice only once** (on by default). The invoice number (9 to 12 digits, like `1200677961`) is read from the file name, then the subject. The first copy is forwarded; any later mail with the same number is skipped and shown under Recent activity as "Duplicate". If there is no number, two files with identical content count as the same invoice. A number is remembered for 90 days.
- **Never forward when the subject or file name has** (default: `fiin`). A mail or file containing one of these words is skipped even if it matches a sender or keyword. A mail with several attachments still sends the ones that do not contain the word. Edit the list in the dashboard.

## If the connection keeps dropping

The listener re-arms the mailbox connection every minute and reconnects within a second. A quick reconnect is not shown on the dashboard; "Reconnecting" appears only if it lasts more than 20 seconds. Each drop is written to the GitHub Actions log with how long the connection had been up. Some mail hosts also limit how many IMAP connections one account can have, so close extra IMAP clients if it keeps happening. `IDLE_RESTART_SECONDS` (default 60) can be lowered further as a workflow variable.

## Things to know

- Make sure IMAP is enabled in your webmail settings.
- GitHub pauses scheduled workflows after 60 days with no activity in the repo. The listener chain keeps going without the schedule, but if it ever stops, press Start listener in the dashboard (or push any small commit to re-enable the schedule).
- If the dashboard says the next listener could not be started, open the repo's Settings > Actions > General and set Workflow permissions to "Read and write permissions".
- Open WhatsApp on the linked phone at least once every 14 days, or link again from the dashboard.
- This uses an unofficial method, so there is a risk of a WhatsApp ban. Send only to people who know you.
- A failed send is retried after 2, then 5 minutes, up to 3 times per mail. Everything is listed under Recent activity.
