# AuraSheet

A live aura leaderboard for your group. Members sign up, an admin lets them in, and from then on anyone can propose an aura gain or loss for anyone else (with optional photo evidence). Everyone else votes, and a majority decides. The leaderboard and dashboards update live, and members get push notifications on their phones and computers.

- **Front end:** static HTML/CSS/JS in this repo, served by GitHub Pages. No build step.
- **Back end:** a free [Supabase](https://supabase.com) project: sign-in, Postgres database, image storage, live updates, and one Edge Function that sends push notifications.

## How voting works

- When a proposal is made, the **eligible voters** are every active member **except the player it's about**. The proposer is one of them and automatically votes *approve*.
- It's **approved** as soon as approvals are **more than half** of the eligible voters, and the points are applied straight away.
- It's **rejected** as soon as approval becomes impossible, so a tie is a rejection.
- Members who join after a proposal was made don't vote on it. Votes are final. The proposer or an admin can withdraw an open proposal.
- All of this is enforced in the database, so nobody can edit points or votes directly.

Example: with 6 members, a proposal about Bob has 5 eligible voters and needs 3 approvals.

## Access

The **first account** to sign up becomes the admin and is active immediately. Everyone after that lands on a "waiting for approval" screen, and admins get a notification. Admins approve or decline sign-ups, make other admins, and disable members from the **Admin** page (via your profile).

## One-time setup (about 15 minutes)

### 1. Create the Supabase project
1. Sign up at [supabase.com](https://supabase.com) (free plan, no card needed) and click **New project**. Pick any name, set a database password, choose a region near you.
2. When it's ready, open **SQL Editor**, paste the whole of [`supabase/schema.sql`](supabase/schema.sql), and click **Run**. It should say "Success. No rows returned".

### 2. Connect the website to it
1. In Supabase open **Project Settings → API Keys** (or **Data API**). Copy the **Project URL** and the **publishable** key (`sb_publishable_…`), or the legacy **anon** key.
2. Edit [`config.js`](config.js) in this repo and paste them in. Both are meant to be public; the database rules protect the data.

### 3. Turn on GitHub Pages
In this repo: **Settings → Pages → Build and deployment → Deploy from a branch**, branch `main`, folder `/ (root)`. After a minute the app is live at `https://shreesh-shirekar.github.io/aurasheet/`.

### 4. Point Supabase sign-in at the site
In Supabase: **Authentication → URL Configuration**
- **Site URL:** `https://shreesh-shirekar.github.io/aurasheet/`
- **Redirect URLs:** add the same URL.

Optional but recommended for a small group: **Authentication → Sign In / Providers → Email → turn off "Confirm email"**. Supabase's built-in email sender only allows a few emails per hour, and admin approval already controls who gets in. If you leave it on, new members must click the link in their confirmation email before signing in.

Now sign up on the site **first**, so you become the admin.

### 5. Push notifications
In-app alerts work without this step. This step makes alerts pop up on phones and computers even when the site is closed.

1. Open `https://shreesh-shirekar.github.io/aurasheet/tools/keys.html` and click **Generate**. It gives you three values and runs only in your browser.
2. In Supabase **Edge Functions → Secrets**, add:
   - `VAPID_PRIVATE_JWK`: the first value
   - `PUSH_SECRET`: the second value
   - `VAPID_CONTACT` (optional): `mailto:you@example.com`
3. **Edge Functions → Deploy a new function → Via Editor**. Name it exactly `push`, replace the sample code with [`supabase/functions/push/index.ts`](supabase/functions/push/index.ts), and deploy. Then open the function's **Details/Settings** and turn **off** "Verify JWT" (also called "Enforce JWT verification"). The function checks `PUSH_SECRET` itself.
   (If you prefer the CLI: `npx supabase functions deploy push --no-verify-jwt`.)
4. Back in **SQL Editor**, replace `YOUR-PROJECT-REF` in the third value from step 1 and run it.
5. On the site, open your profile and press **Turn on notifications**, then **Send me a test**.

**iPhone/iPad:** Apple only allows web push for sites added to the Home Screen. In Safari tap **Share → Add to Home Screen**, open AuraSheet from the new icon, then turn notifications on. Android and desktop Chrome, Edge and Firefox work directly in the browser.

## Who gets notified

| Event | Who |
|---|---|
| New proposal | Every eligible voter (except the proposer), plus the player it's about |
| Proposal approved | Everyone |
| Proposal rejected | The proposer and the player |
| New sign-up | Admins |
| Sign-up approved | The new member |

## Files

| Path | What it is |
|---|---|
| `index.html`, `app.js`, `styles.css` | The app |
| `config.js` | Your Supabase URL and public key |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installable app + push notifications |
| `supabase/schema.sql` | Database tables, voting rules, security rules, image bucket |
| `supabase/functions/push/index.ts` | Edge Function that delivers push notifications |
| `tools/keys.html` | Generates the push notification keys |
| `tests/` | Voting-rule tests against a local Postgres 16 (`tests/run.sh`, run as a non-root user) |

## Limits on the free plan
Supabase's free plan gives 500 MB of database, 1 GB of image storage and 500k Edge Function calls a month, which is far more than a friend group needs. Free projects pause after a week with no activity; open the Supabase dashboard and click **Restore** if that happens. Images are shrunk to at most 1600px before upload, and each proposal can have up to 4.
