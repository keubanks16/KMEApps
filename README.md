# KME Apps

Private analytics for all of Kollin's apps, in one place:

- **Visits** for every app that loads the tracker: visits, people (devices), new people, pages, how they open it (iPhone app, Home Screen, browser), countries, where they came from.
- **Errors** your users hit, grouped, with how many people and when.
- **Sports Hub sign-ups**: every account (email, joined, last active, teams) and every team (plan, owner, people).
- **My Gun Collection sign-ups**: every account (username, when it was created, last sign-in, guns, Pro), read straight from that app's D1 database (`MGC_DB` binding in `wrangler.toml`, no secret needed).
- **The Rulebook AI sign-ups**: every account (email, when it was created, last sign-in, rulings asked, subscription), read straight from that app's D1 database (`RBA_DB` binding in `wrangler.toml`, no secret needed). Optional: add `RBA_OWN_EMAILS` (your own sign-in emails, comma-separated) on the Worker to keep your accounts out of the totals.
- **Costs**: what Cloudflare costs each month, split by app. Each app's requests, CPU time, database rows and storage, file storage and KV, the plan fee shared out by usage, and any charges past what the plan includes.
- **Notifications**: a notification on your phone when someone creates an account in The Sports Hub, My Gun Collection or The Rulebook AI. KME Apps checks every 5 minutes and skips test and review accounts. Turn it on from Setup → Notifications after adding KME Apps to your Home Screen (iPhone needs iOS 16.4 or newer). No secret to add: the Worker makes its own push keys and keeps them in its database.
- **App Store downloads**: first-time downloads, redownloads, updates and in-app purchases per app, by day and country.

One Cloudflare Worker (`kme-apps`) serves the dashboard and stores data in the D1 database `kme-apps`. It's locked with one username and password.

## Setup (all from a phone)

1. **Deploy:** Cloudflare dashboard → Workers & Pages → Create → **Import a repository** → `keubanks16/KMEApps`. Leave everything as is and deploy. The Worker is `kme-apps` and lives at `https://kme-apps.<your-subdomain>.workers.dev`.
2. **Login:** Worker → Settings → Variables and Secrets → add two **Secrets**:
   - `KME_USER`: your username
   - `KME_PASSWORD`: a strong password
3. **Sports Hub sign-ups:** add Secret `FIREBASE_SERVICE_ACCOUNT` = the whole service account JSON. Get it from Firebase console → Project settings → Service accounts → Generate new private key (the same kind of file the Sports Hub Worker uses).
4. **App Store downloads:** App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys → **+**, access **Sales** (or Admin). Download the .p8 once. Add Secrets:
   - `ASC_KEY_ID`: the key's ID
   - `ASC_ISSUER_ID`: the Issuer ID shown above the keys
   - `ASC_PRIVATE_KEY`: the whole text of the .p8 file
   - `ASC_VENDOR`: your vendor number (App Store Connect → Payments and Financial Reports, top left)
   Then open KME Apps → App Store → **Sync now** to load the last 30 days. After that it syncs every morning.
5. **Costs:** Cloudflare dashboard → profile icon → API Tokens → Create Token → **Read all resources** template. Add it as Secret `CF_API_TOKEN`. (Smallest set that works: Account Analytics Read, Workers Scripts Read, D1 Read, Workers KV Storage Read, Billing Read. Without Billing Read the plan fee is assumed to be $5 and can be changed on the Costs tab.) `CF_ACCOUNT_ID` is optional; it's looked up from the token. Costs are usage from Cloudflare's analytics at list prices for the calendar month, so they can differ a little from the invoice.
6. **Tracker:** KME Apps → Setup lists the one line to add to each app's `<head>`:
   `<script src="https://kme-apps.<subdomain>.workers.dev/kme.js" data-app="sports-hub" defer></script>`

## Privacy

The tracker keeps a random device id in the browser and the country Cloudflare reports. No names, emails or IP addresses. Bots are skipped. Visits older than 400 days are deleted.
