# ENV Project Dashboard: GitHub Pages + Supabase

This is the same dashboard as the claude.ai version (Projects, Billing, Hours vs billing, Timesheets).
The page is unchanged apart from a few messages. A small adapter (`env-supabase.js`) gives it what claude.ai used to provide:

| claude.ai gave the page | Here it comes from |
|---|---|
| The saved data | Supabase Postgres, table `docs` (one row per record, same names as before) |
| Who is signed in, admin or not | Supabase sign-in (email + password, or an emailed link) + the **Team access** list |
| Proposal PDFs | Supabase Storage, private bucket `assets` |
| Live updates between open tabs | Supabase Realtime |
| Reading fees from PDFs with Claude | Optional Supabase Edge Function `claude` (needs an Anthropic API key) |

**Who sees what is enforced by the database itself** (`supabase/schema.sql`), so it holds even though the page is public:

- **Admins**: everything (billing, fees, plans, everyone's timesheets).
- **Team members**: projects, phase checklists, proposal documents, their own timesheet. No fees or billing.
- **Anyone not on the Team access list**: nothing, even if they sign in.

## Files

```
index.html                     the dashboard
config.js                      your Supabase URL and publishable key (you fill this in)
env-supabase.js                the adapter
supabase/schema.sql            tables, access rules, storage; run once
supabase/functions/claude/     optional: reading fees from proposal PDFs
```

## Setup (about 30 minutes)

### 1. Create the Supabase project
1. Sign in at supabase.com, then click **New project**. Choose a region near Virginia (US East).
2. **Free plan or Pro?** The free plan pauses a project after a week with little use, and it has no backups. For company billing records, Pro ($25/month) is worth it: it never pauses and it makes daily backups.

### 2. Create the tables and access rules
1. Open `supabase/schema.sql`. On the **last line**, change `you@env-va.com` to your own email. That makes you the first admin.
2. In Supabase, go to **SQL Editor → New query**, paste the whole file and click **Run**.

**2b. Already ran `schema.sql` before December 8?** Run this one line too, in the same SQL Editor, so admins can set people's initials:
```sql
alter table public.members add column if not exists initials text check (initials ~ '^[A-Z]{1,4}$');
```

### 3. Decide how people sign in
**Option A: passwords you create (the default, no email service needed).**
For each person:
1. In Supabase, go to **Authentication → Users → Add user → Create new user**.
2. Enter their email and a starting password, tick **Auto Confirm User**, and click **Create user**.
3. Give them the password. They can change it later under **Account → Change password**.

If someone forgets their password, open their entry under **Authentication → Users** and set a new one.
Also turn off **Authentication → Sign In / Providers → Email → Allow new users to sign up**, so only people you create can sign in.
Even if someone did sign up, they would see nothing unless they're on the Team access list.

**Option B: emailed sign-in links.**
Set `signIn: 'link'` (or `'both'`) in `config.js`. Supabase's built-in email sends only 2 messages an hour, and only to people on the Supabase project itself, so you'll need an email sending service:
1. Create a free account with Resend, Brevo or SendGrid, and verify `env-va.com` as the sender.
2. In Supabase, go to **Authentication → Emails → SMTP Settings**, turn on custom SMTP and enter the service's details.

### 4. Put the site on GitHub
1. Create a repository, for example `env-dashboard`. A **private** repository needs a paid GitHub plan to use Pages. A public repository is fine: it holds no data, and the publishable key is meant to be public.
2. Upload these files, keeping the folders as they are.
3. Go to **Settings → Pages → Build and deployment**, choose **Deploy from a branch**, then **main** and **/ (root)**. Save.
4. After a minute the site is at `https://<your-github-name>.github.io/env-dashboard/`.

### 5. Connect the site and Supabase
1. In your Supabase project, click **Connect** at the top of the page. It shows the **Project URL** and the **Publishable key** (starts with `sb_publishable_`).
   You can also find them under **Project Settings → Data API** (Project URL) and **Project Settings → API Keys** (Publishable key).
2. Put both into `config.js` on GitHub. **Never** use a secret key (`sb_secret_...`) or the `service_role` key.
3. In Supabase, go to **Authentication → URL Configuration**. Set **Site URL** to your GitHub Pages address.

### 6. Sign in and bring your data over
1. Create your own sign-in (step 3), open the site and sign in.
2. On the claude.ai dashboard, click **Download backup**. It saves one `.zip` with all records and proposal PDFs.
3. On the new site, go to **Account (your initials, top right) → Import a claude.ai backup** and choose that `.zip`.
   Importing again later replaces records with the same name. Nothing else is deleted.
4. Go to **Account → Team access** and add each person's email. Choose **Admin** or **Team member**.
   Each person needs both a Team access entry, which decides what they can see, and a sign-in from step 3.

People keep their own timesheets if their sign-in email matches the email on their People entry. If it doesn't match, link them again from Timesheets → People.

### 7. Optional: reading fees from proposal PDFs with Claude
This needs an Anthropic API key from console.anthropic.com. It is billed per use, a few cents per proposal.

1. Install the Supabase CLI and run `supabase login`, then `supabase link --project-ref <your project ref>`.
2. Run `supabase secrets set ANTHROPIC_API_KEY=sk-ant-...`
3. Run `supabase functions deploy claude`
4. In `config.js`, set `claudeReadsProposals: true`.

Only admins can use it, and the key never reaches the browser.

## Bringing proposals over from claude.ai
If you keep reading proposals on the claude.ai dashboard (covered by your Claude plan, with no API key needed):
1. On claude.ai, click **Download backup**.
2. Here, go to **Account → Import proposals only…** and choose that .zip, then click **Check backup**.
3. Review the list and untick anything you don't want, then click **Import**.

It only adds:
- proposals and their PDFs that aren't here yet;
- phase fees that are blank here;
- phases and projects that don't exist here.

It never changes or removes anything already on this site. Running it again with the same backup adds nothing.

## Bringing proposals from this site to claude.ai
1. Here, go to **Account → Download backup**.
2. On the claude.ai dashboard, click **Import proposals** next to Download backup, choose the .zip, then click **Check backup**.
3. Review the list, then click **Import**.

Same rules as above: it only adds and never changes what's there. Proposals are matched by file name and size as well as by ID, so copying back and forth doesn't create duplicates.

## Things that work differently
- **Admin access** is set under **Account → Team access**, not with the Admin box on Timesheets → People.
- The claude.ai version stays exactly as it was. The two don't share data, so after you switch, keep using one of them.
- **Backups:** on Supabase Pro, daily backups are automatic. On the free plan, run **Download backup**-style exports yourself, or use `supabase db dump`.
