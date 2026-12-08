// Supabase Edge Function "claude": lets the dashboard ask Claude to read proposal PDFs.
// The Anthropic API key stays here on the server (a Supabase secret), never in the web page.
//
// Deploy (once):
//   supabase secrets set ANTHROPIC_API_KEY=sk-ant-...
//   supabase functions deploy claude
// then set claudeReadsProposals: true in config.js.
//
// Only signed-in admins (public.members role 'admin') may call it.
import { createClient } from 'npm:@supabase/supabase-js@2.112.4';

const MODEL = Deno.env.get('CLAUDE_MODEL') ?? 'claude-sonnet-5-5';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  // who is asking: their own token, checked against the team list
  const auth = req.headers.get('Authorization') ?? '';
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, (Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_ANON_KEY'))!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: who, error: whoErr } = await sb.rpc('whoami');
  if (whoErr || !who || who.role !== 'admin') return json({ error: 'Only admins can ask Claude to read proposals.' }, 403);

  const key = Deno.env.get('ANTHROPIC_API_KEY');
  if (!key) return json({ error: 'ANTHROPIC_API_KEY is not set on the server.' }, 500);

  let body: { messages?: { role: string; content: string }[]; images?: { media_type: string; data: string }[] };
  try { body = await req.json(); } catch { return json({ error: 'Bad request' }, 400); }
  const messages = (body.messages ?? []).filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
  if (!messages.length || messages[messages.length - 1].role !== 'user') return json({ error: 'The last message must be from the user.' }, 400);
  const images = (body.images ?? []).slice(0, 8).filter((i) => /^image\/(png|jpeg|gif|webp)$/.test(i.media_type) && typeof i.data === 'string');

  // attach any page images to the last user message
  const last = messages[messages.length - 1];
  const apiMessages = [
    ...messages.slice(0, -1),
    {
      role: 'user',
      content: [
        ...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.media_type, data: i.data } })),
        { type: 'text', text: last.content },
      ],
    },
  ];

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 8000, messages: apiMessages }),
  });
  const out = await r.json();
  if (!r.ok) return json({ error: out?.error?.message ?? `Claude API error ${r.status}` }, r.status === 429 ? 429 : 502);
  const text = (out.content ?? []).filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('');
  return json({ text, truncated: out.stop_reason === 'max_tokens' });
});
