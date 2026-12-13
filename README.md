# Invoice forwarder: XgenPlus mail → WhatsApp (free)

Every 5 minutes GitHub Actions checks your inbox over IMAP. A mail from a listed sender, or with a keyword in its subject or file name, has its PDF sent to your WhatsApp numbers. A Vercel dashboard sets the rules and links WhatsApp. Your computer is never needed after setup.

## Setup

1. **Upstash (free database).** Create a Redis database. Copy the REST URL and REST token.
2. **GitHub repository (public).** The files `package.json`, `api`, `public`, `lib`, `worker` and the folder `.github` must sit at the top level of the repository, not inside another folder. Check that `.github/workflows/poll.yml` and `.github/workflows/link.yml` exist. Web uploads often skip folders that start with a dot; if they are missing, use Add file > Create new file, type the path `.github/workflows/poll.yml`, and paste the file's contents. Do the same for `link.yml`.
3. **GitHub secrets** (repo Settings > Secrets and variables > Actions): `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASS`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.
4. **GitHub access token for the dashboard.** GitHub > your profile picture > Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token. Repository access: Only select repositories, choose this repo. Repository permissions: **Actions: Read and write**. Copy the token.
5. **Vercel environment variables:** `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `ADMIN_PASSWORD`, `GITHUB_TOKEN` (from step 4), `GITHUB_REPO` (like `yourname/yourrepo`), and `GITHUB_BRANCH` only if your branch is not `main`. Redeploy after adding them.
6. **Open the dashboard,** sign in, type your WhatsApp number, press **Get pairing code**, wait about a minute, then enter the code in WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead.
7. **Set your senders, keywords and recipient numbers,** press Save, then **Check mail now**. The first check only records where your inbox is now; older mail is never sent.

## Things to know

- Make sure IMAP is enabled in your webmail settings.
- GitHub may run the 5-minute schedule several minutes late.
- GitHub pauses scheduled workflows after 60 days with no activity in the repo. Re-enable it in the Actions tab if that happens.
- Open WhatsApp on the linked phone at least once every 14 days, or link again from the dashboard.
- This uses an unofficial method, so there is a risk of a WhatsApp ban. Send only to people who know you.
- A failed send is retried on the next run, up to 3 times. Everything is listed under Recent activity.
