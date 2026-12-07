# ENV Project Dashboard: GitHub Pages + Supabase

This is the same dashboard as the claude.ai version (Projects, Billing, Hours vs billing, Timesheets).
The page is unchanged apart from a few messages. A small adapter (`env-supabase.js`) gives it what claude.ai used to provide:

| claude.ai gave the page | Here it comes from |
|---|---|
| The saved data | Supabase Postgres, table `docs` (one row per record, same names as before) |
| Who is signed in, admin or not | Supabase sign-in by email link + the **Team access** list |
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
config.js                      your Supabase URL and public key (you fill this in)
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

### 3. Set up sign-in emails (needed)
Supabase's built-in email sends only 2 messages an hour, and only to people on the Supabase project itself. Before the team can sign in, connect an email sender:

1. Create a free account with an email sending service such as Resend, Brevo or SendGrid. Verify `env-va.com`, or a subdomain such as `mail.env-va.com`, as the sender.
2. In Supabase, go to **Authentication → Emails → SMTP Settings**. Turn on custom SMTP and enter the service's SMTP details.
3. Optionally, edit the **Magic Link** email template so it mentions ENV.

People stay signed in on each device, so they rarely need a new link.

### 4. Put the site on GitHub
1. Create a repository, for example `env-dashboard`. A **private** repository needs a paid GitHub plan to use Pages. A public repository is fine: it holds no data, and the anon key is meant to be public.
2. Upload these files, keeping the folders as they are.
3. Go to **Settings → Pages → Build and deployment**, choose **Deploy from a branch**, then **main** and **/ (root)**. Save.
4. After a minute the site is at `https://<your-github-name>.github.io/env-dashboard/`.

### 5. Connect the site and Supabase
1. In Supabase, go to **Project Settings → API**. Copy the **Project URL** and the **anon public** key into `config.js` on GitHub.
   **Never** use the `service_role` key here.
2. In Supabase, go to **Authentication → URL Configuration**:
   - Set **Site URL** to your GitHub Pages address.
   - Add the same address under **Redirect URLs**.

### 6. Sign in and bring your data over
1. Open the site, enter your email and click the link in the email. Open the link in the same browser.
2. On the claude.ai dashboard, click **Download backup**. It saves one `.zip` with all records and proposal PDFs.
3. On the new site, go to **Account (your initials, top right) → Import a claude.ai backup** and choose that `.zip`.
   Importing again later replaces records with the same name. Nothing else is deleted.
4. Go to **Account → Team access** and add each person's email. Choose **Admin** or **Team member**.

People keep their own timesheets if their sign-in email matches the email on their People entry. If it doesn't match, link them again from Timesheets → People.

### 7. Optional: reading fees from proposal PDFs with Claude
This needs an Anthropic API key from console.anthropic.com. It is billed per use, a few cents per proposal.

1. Install the Supabase CLI and run `supabase login`, then `supabase link --project-ref <your project ref>`.
2. Run `supabase secrets set ANTHROPIC_API_KEY=sk-ant-...`
3. Run `supabase functions deploy claude`
4. In `config.js`, set `claudeReadsProposals: true`.

Only admins can use it, and the key never reaches the browser.

## Things that work differently
- **Admin access** is set under **Account → Team access**, not with the Admin box on Timesheets → People.
- The claude.ai version stays exactly as it was. The two don't share data, so after you switch, keep using one of them.
- **Backups:** on Supabase Pro, daily backups are automatic. On the free plan, run **Download backup**-style exports yourself, or use `supabase db dump`.
