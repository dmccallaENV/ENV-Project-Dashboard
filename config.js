// Fill these in from Supabase → Project Settings → API.
// The anon key is meant to be public: what each person can see is enforced in the
// database (schema.sql), not by keeping this key secret. Never put the service_role key here.
window.ENV_CONFIG = {
  supabaseUrl: 'https://YOUR-PROJECT.supabase.co',
  supabaseAnonKey: 'YOUR-ANON-KEY',

  // Reading fees from proposal PDFs uses Claude through a Supabase Edge Function
  // (supabase/functions/claude). Leave false until that function is deployed.
  claudeReadsProposals: false,

  title: 'ENV Project Dashboard',
};
