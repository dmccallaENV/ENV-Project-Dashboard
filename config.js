// Fill these in from your Supabase project: click Connect at the top of the project page,
// or Project Settings → Data API (Project URL) and Project Settings → API Keys (Publishable key).
// Use the Publishable key (starts with sb_publishable_); an older "anon" key also works.
// This key is meant to be public: what each person can see is enforced in the
// database (schema.sql), not by keeping this key secret. Never put a secret key (sb_secret_...) or the service_role key here.
window.ENV_CONFIG = {
  supabaseUrl: 'https://vcutctrxveurjfhneagy.supabase.co',
  supabaseAnonKey: 'sb_publishable_sE_PigYDN7X-TqsvXaYXYg_dwqhyylR',   // sb_publishable_...

  // Reading fees from proposal PDFs uses Claude through a Supabase Edge Function
  // (supabase/functions/claude). Leave false until that function is deployed.
  claudeReadsProposals: false,

  // How people sign in:
  //   'password' : email + password. You create each person in Supabase (Authentication → Users → Add user). No email service needed.
  //   'link'     : an emailed sign-in link. Needs an email service connected to Supabase (see README).
  //   'both'     : either one.
  signIn: 'password',

  title: 'ENV Project Dashboard',
};
