/* ENV Project Dashboard — Supabase adapter.
 *
 * The dashboard was written for claude.ai, where the page asks the host for its
 * database, the signed-in person, file storage, downloads and Claude through
 * window.claude.use(name). This file provides the same calls on top of Supabase,
 * so the dashboard's own code runs unchanged on GitHub Pages (or any static host).
 *
 *   db         -> table public.docs (one row per document path), live via Supabase Realtime
 *   user       -> Supabase Auth (email sign-in link) + table public.members (admin / staff)
 *   assets     -> Supabase Storage bucket "assets" (proposal PDFs); /_blob/<id> URLs are served from it
 *   downloads  -> an ordinary browser download
 *   sample     -> optional Supabase Edge Function "claude" (reads fees from proposal PDFs)
 *
 * Settings live in config.js (window.ENV_CONFIG). Needs supabase-js v2 loaded first.
 */
(function () {
  'use strict';
  const CFG = window.ENV_CONFIG || {};
  const ready = deferred();          // resolves once a team member is signed in
  const caps = {};                   // capability namespaces, built after sign-in
  window.claude = Object.freeze({ use: (name) => ready.promise.then(() => (caps[name] ? caps[name] : null)) });

  let sb = null;                     // supabase client
  let ME = null;                     // {email, role, name, authId, uid}
  let MEMBERS = [];                  // rows of public.members (admins and staff can read them)

  // ---------------------------------------------------------------- helpers
  function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const normEmail = (e) => String(e || '').trim().toLowerCase();
  const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));
  const SEG = /^[A-Za-z0-9_.~:@+-]+$/;
  function checkPath(path, wantDoc) {
    if (typeof path !== 'string' || !path) throw new TypeError('Path must be a non-empty string');
    const segs = path.split('/');
    for (const s of segs) if (!SEG.test(s) || s === '.' || s === '..') throw new TypeError(`Bad path segment "${s}" in "${path}"`);
    if (segs.length > 16) throw new TypeError('Path has more than 16 segments');
    if ((segs.length % 2 === 0) !== wantDoc) throw new TypeError(`"${path}" has ${segs.length} segments: ${wantDoc ? 'a document path needs an even number' : 'a collection path needs an odd number'}`);
    return path;
  }
  const collOf = (path) => path.slice(0, path.lastIndexOf('/'));
  const idOf = (path) => path.slice(path.lastIndexOf('/') + 1);
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  function dbErr(err, fallback) {
    const msg = (err && (err.message || err.error_description || err.hint)) || String(err || fallback || 'error');
    const pg = err && err.code;
    let code = 'unavailable';
    if (pg === '42501' || /row-level security|permission denied/i.test(msg)) code = 'invalid_argument';
    else if (pg === 'P0002' || pg === '23514' || pg === '22P02' || /not_found|violates check/i.test(msg)) code = 'invalid_argument';
    return { code, message: msg };
  }
  function deepMerge(a, b) {   // the same rules as public.jsonb_deep_merge
    const r = a && typeof a === 'object' && !Array.isArray(a) ? { ...a } : {};
    for (const [k, v] of Object.entries(b || {})) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (v.__delete__ === true && Object.keys(v).length === 1) delete r[k];
        else r[k] = deepMerge(r[k], v);
      } else r[k] = v;
    }
    return r;
  }

  // ---------------------------------------------------------------- the document store
  // cache: path -> {data (frozen), version, pending}
  const cache = new Map();
  const loadedColls = new Map();     // collection -> Promise (first full read)
  const docWatch = new Map();        // path -> Set(listener)
  const collWatch = new Map();       // collection -> Set(listener)

  function snapOf(path) {
    const c = cache.get(path);
    return Object.freeze({
      id: idOf(path), exists: !!c,
      data: () => (c ? c.data : undefined),
      metadata: Object.freeze({ fromCache: false, hasPendingWrites: !!(c && c.pending) }),
    });
  }
  function put(path, data, version, pending) {
    if (data == null) cache.delete(path);
    else cache.set(path, { data: clone(data), version: version || 0, pending: !!pending });   // not frozen: the dashboard edits rows it has read, as it could on claude.ai
  }
  function notify(path) {
    if (path === 'people/team' && ME) setTimeout(refreshButton, 0);
    const ls = docWatch.get(path); if (ls) for (const l of [...ls]) l.fire();
    const cs = collWatch.get(collOf(path)); if (cs) for (const l of [...cs]) l.fire();
  }
  async function fetchCollection(coll) {
    const rows = []; const page = 1000;
    for (let from = 0; ; from += page) {
      const { data, error } = await sb.from('docs').select('path,data,version').eq('collection', coll).order('path').range(from, from + page - 1);
      if (error) throw error;
      rows.push(...data); if (data.length < page) break;
    }
    const seen = new Set(rows.map((r) => r.path));
    for (const r of rows) { const c = cache.get(r.path); if (!(c && c.pending)) put(r.path, r.data, r.version); }
    for (const p of [...cache.keys()]) if (collOf(p) === coll && !seen.has(p) && !cache.get(p).pending) cache.delete(p);
    return rows;
  }
  async function fetchDoc(path) {
    const { data, error } = await sb.from('docs').select('path,data,version').eq('path', path).maybeSingle();
    if (error) throw error;
    const c = cache.get(path);
    if (!(c && c.pending)) put(path, data ? data.data : null, data && data.version);
    return data;
  }
  function ensureColl(coll) {
    if (!loadedColls.has(coll)) loadedColls.set(coll, retrying(() => fetchCollection(coll)));
    return loadedColls.get(coll);
  }
  async function retrying(fn) {   // keep trying quietly while the network is down
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        const er = dbErr(e); if (er.code === 'invalid_argument') throw er;
        await new Promise((r) => setTimeout(r, Math.min(30000, 1000 * 2 ** i)));
      }
    }
  }

  // live updates from Supabase Realtime (one channel for the whole table; rows you can't read never arrive)
  let rtStarted = false, rtFirst = true;
  function startRealtime() {
    if (rtStarted) return; rtStarted = true;
    sb.channel('env-docs')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, (p) => {
        if (p.eventType === 'DELETE') { const path = p.old && p.old.path; if (!path) return; const c = cache.get(path); if (c && c.pending) return; cache.delete(path); notify(path); return; }
        const row = p.new; if (!row || !row.path) return;
        const c = cache.get(row.path);
        if (c && c.pending) return;                    // our own write is still on its way; its answer wins
        if (c && c.version > row.version) return;      // older news
        if (!loadedColls.has(collOf(row.path)) && !docWatch.has(row.path) && !c) return;
        put(row.path, row.data, row.version); notify(row.path);
      })
      .subscribe((status) => {
        if (status !== 'SUBSCRIBED') return;
        if (rtFirst) { rtFirst = false; return; }
        // reconnected: catch up on anything missed while offline
        for (const coll of loadedColls.keys()) fetchCollection(coll).then(() => { for (const l of collWatch.get(coll) || []) l.fire(); }).catch(() => {});
        for (const path of docWatch.keys()) fetchDoc(path).then(() => notify(path)).catch(() => {});
      });
  }

  function querySnapshot(coll, q, prev) {
    let docs = [...cache.keys()].filter((p) => collOf(p) === coll).sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
    const val = (p, f) => { const d = cache.get(p).data; return d ? d[f] : undefined; };
    for (const [f, op, v] of q.where) {
      docs = docs.filter((p) => { const x = val(p, f);
        switch (op) { case '==': return x === v; case '!=': return x !== v; case '<': return x < v; case '<=': return x <= v; case '>': return x > v; case '>=': return x >= v;
          case 'in': return Array.isArray(v) && v.includes(x); case 'not-in': return Array.isArray(v) && !v.includes(x);
          case 'array-contains': return Array.isArray(x) && x.includes(v); default: throw new TypeError('Unknown operator ' + op); } });
    }
    if (q.order) { const [f, dir] = q.order; docs.sort((a, b) => { const x = val(a, f), y = val(b, f); if (x === y) return 0; if (x === undefined) return 1; if (y === undefined) return -1; return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1); }); }
    if (q.lim) docs = docs.slice(0, q.lim);
    const snaps = docs.map(snapOf);
    const changes = [];
    const before = prev || new Map();
    const now = new Map(docs.map((p, i) => [p, { i, data: cache.get(p).data }]));
    for (const [p, o] of before) if (!now.has(p)) changes.push({ type: 'removed', doc: Object.freeze({ id: idOf(p), exists: true, data: () => o.data, metadata: { fromCache: false, hasPendingWrites: false } }), oldIndex: o.i, newIndex: -1 });
    docs.forEach((p, i) => { const o = before.get(p); if (!o) changes.push({ type: 'added', doc: snaps[i], oldIndex: -1, newIndex: i }); else if (o.data !== now.get(p).data) changes.push({ type: 'modified', doc: snaps[i], oldIndex: o.i, newIndex: i }); });
    return { snap: Object.freeze({ docs: snaps, size: snaps.length, empty: !snaps.length, docChanges: () => changes, metadata: Object.freeze({ fromCache: false, hasPendingWrites: docs.some((p) => cache.get(p).pending) }) }), state: now };
  }

  function makeQuery(coll, q) {
    const query = {
      where: (f, op, v) => makeQuery(coll, { ...q, where: [...q.where, [f, op, v]] }),
      orderBy: (f, dir) => makeQuery(coll, { ...q, order: [f, dir || 'asc'] }),
      limit: (n) => makeQuery(coll, { ...q, lim: n }),
      get: async () => { try { await retrying(() => fetchCollection(coll)); } catch (e) { throw dbErr(e); } return querySnapshot(coll, q).snap; },
      onSnapshot(next, error) {
        let live = true, state = null, started = false;
        const l = { fire: () => { if (!live || !started) return; const r = querySnapshot(coll, q, state); state = r.state; try { next(r.snap); } catch (e) { setTimeout(() => { throw e; }); } } };
        if (!collWatch.has(coll)) collWatch.set(coll, new Set());
        collWatch.get(coll).add(l);
        ensureColl(coll).then(() => { started = true; l.fire(); }, (e) => { if (live && error) error(dbErr(e)); });
        return () => { live = false; const s = collWatch.get(coll); if (s) s.delete(l); };
      },
    };
    return query;
  }
  function collectionRef(path) {
    checkPath(path, false);
    const base = makeQuery(path, { where: [], order: null, lim: 0 });
    return Object.assign(base, {
      path, id: idOf(path),
      doc: (id) => docRef(path + '/' + (id == null ? newId() : id)),
      add: async (data) => { const r = docRef(path + '/' + newId()); await r.set(data); return r; },
    });
  }
  // one write at a time per document, in the order the page made them
  const writeChain = new Map();
  function queued(path, fn) {
    const prev = writeChain.get(path) || Promise.resolve();
    const p = prev.catch(() => {}).then(fn);
    writeChain.set(path, p);
    p.finally(() => { if (writeChain.get(path) === p) writeChain.delete(path); }).catch(() => {});
    return p;
  }
  async function settle(path, row, error) {
    const c = cache.get(path); if (c) c.pending = false;
    if (error) { try { await fetchDoc(path); } catch (e) {} notify(path); throw dbErr(error); }
    if (row) put(path, row.data, row.version); else cache.delete(path);
    notify(path);
  }
  function docRef(path) {
    checkPath(path, true);
    return Object.freeze({
      id: idOf(path), path,
      collection: (sub) => collectionRef(path + '/' + sub),
      async get() { try { await retrying(() => fetchDoc(path)); } catch (e) { throw dbErr(e); } return snapOf(path); },
      set(data) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return Promise.reject({ code: 'invalid_argument', message: 'A document body must be an object' });
        put(path, data, (cache.get(path) || {}).version, true); notify(path);
        return queued(path, async () => {
          const { data: row, error } = await sb.from('docs').upsert({ path, data }, { onConflict: 'path' }).select('path,data,version').maybeSingle();
          await settle(path, row, error);
        });
      },
      update(patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return Promise.reject({ code: 'invalid_argument', message: 'update() needs an object' });
        const c = cache.get(path); if (c) { put(path, deepMerge(clone(c.data), patch), c.version, true); notify(path); }
        return queued(path, async () => {
          const { data: row, error } = await sb.rpc('doc_update', { p: path, patch });
          await settle(path, row, error);
        });
      },
      delete() {
        const c = cache.get(path); if (c) { cache.delete(path); notify(path); }
        return queued(path, async () => {
          const { error } = await sb.from('docs').delete().eq('path', path);
          if (error) { try { await fetchDoc(path); } catch (e) {} notify(path); throw dbErr(error); }
        });
      },
      async acquire(opts) { return { acquired: true, holder: opts && opts.holder, expiresAt: new Date(Date.now() + ((opts && opts.ttlMs) || 30000)).toISOString() }; },
      onSnapshot(next, error) {
        let live = true;
        const l = { fire: () => { if (live) { try { next(snapOf(path)); } catch (e) { setTimeout(() => { throw e; }); } } } };
        if (!docWatch.has(path)) docWatch.set(path, new Set());
        docWatch.get(path).add(l);
        const coll = collOf(path);
        (loadedColls.has(coll) ? loadedColls.get(coll) : retrying(() => fetchDoc(path))).then(() => l.fire(), (e) => { if (live && error) error(dbErr(e)); });
        return () => { live = false; const s = docWatch.get(path); if (s) s.delete(l); };
      },
    });
  }
  const DB = Object.freeze({ doc: (p) => docRef(p), collection: (p) => collectionRef(p) });

  // ---------------------------------------------------------------- user
  function teamList() { const c = cache.get('people/team'); return (c && c.data && Array.isArray(c.data.members)) ? c.data.members : []; }
  function profileFor(id) {
    const t = teamList().find((p) => p.uid === id && p.email);
    const m = MEMBERS.find((x) => x.user_id === id) || (t && MEMBERS.find((x) => x.email === normEmail(t.email)));
    if (!m && !t) return null;
    return { id, name: (m && m.name) || (t && t.name) || '', email: (m && m.email) || normEmail(t && t.email) };
  }
  let hasInitials = true;
  async function loadMembers() {
    let r = hasInitials ? await sb.from('members').select('email,role,name,user_id,initials').order('email') : { error: true };
    if (r.error) { hasInitials = false; r = await sb.from('members').select('email,role,name,user_id').order('email'); }
    if (!r.error) MEMBERS = r.data || []; return MEMBERS;
  }
  const personOf = (email) => teamList().find((p) => normEmail(p.email) === normEmail(email));
  const autoInitials = (m) => initialsFor(personOf(m.email), m.name, m.email);
  // what the account button shows: the People initials when the person is on Timesheets → People, else the admin's choice, else from the name
  const shownInitials = (m) => { const p = personOf(m.email); return (p && /^[A-Za-z]{1,4}$/.test(String(p.member || ''))) ? String(p.member).toUpperCase() : (m.initials || initialsFor(null, m.name, m.email)); };
  const tsa = () => { try { return typeof TSA !== 'undefined' && TSA && TSA.renamePerson ? TSA : null; } catch (e) { return null; } };
  const USER = Object.freeze({
    isOwner: async () => ME.role === 'admin',
    canEdit: async () => ME.role === 'admin',
    can: async (what) => (what === 'data.write' ? true : null),
    id: async () => ME.uid,
    me: async () => ({ id: ME.uid, name: ME.name || '', email: ME.email }),
    profiles: async (ids) => { await loadMembers(); const out = {}; for (const id of ids || []) { const p = profileFor(id); out[id] = p || { id, name: '', email: '' }; } return out; },
    search: async (q) => {
      await loadMembers(); const s = String(q || '').trim().toLowerCase();
      return MEMBERS.filter((m) => m.user_id && (!s || m.email.includes(s) || String(m.name || '').toLowerCase().includes(s)))
        .map((m) => { const t = teamList().find((p) => normEmail(p.email) === m.email && p.uid); return { id: t ? t.uid : m.user_id, name: m.name || '', email: m.email }; });
    },
  });

  // ---------------------------------------------------------------- files (proposal PDFs)
  const BUCKET = 'assets';
  const ASSETS = Object.freeze({
    async upload(blob) {
      const id = newId();
      const { error } = await sb.storage.from(BUCKET).upload(id, blob, { contentType: blob.type || 'application/octet-stream', upsert: false });
      if (error) throw { code: /row-level|unauthor|403/i.test(error.message || '') ? 'not_granted' : 'unavailable', message: error.message };
      return { id, url: '/_blob/' + id, sizeBytes: blob.size, contentType: blob.type || 'application/octet-stream' };
    },
    async list() {
      const { data, error } = await sb.storage.from(BUCKET).list('', { limit: 1000 });
      if (error) throw { code: 'unavailable', message: error.message };
      const assets = (data || []).filter((f) => f.id).map((f) => ({ id: f.name, url: '/_blob/' + f.name, sizeBytes: (f.metadata && f.metadata.size) || 0, contentType: (f.metadata && f.metadata.mimetype) || '' }));
      return { assets, usage: { files: assets.length, bytes: assets.reduce((a, b) => a + b.sizeBytes, 0) } };
    },
    async delete(id) { const { error } = await sb.storage.from(BUCKET).remove([id]); if (error) throw { code: 'unavailable', message: error.message }; },
  });
  // The dashboard opens stored PDFs with fetch('/_blob/<id>'), as on claude.ai: serve those from storage.
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    const m = /^(?:https?:\/\/[^/]+)?\/_blob\/([^?#]+)/.exec(u);
    if (m && sb && (typeof input === 'string' ? u.startsWith('/_blob/') : true)) {
      const { data, error } = await sb.storage.from(BUCKET).download(decodeURIComponent(m[1]));
      if (error || !data) return new Response('', { status: 404 });
      return new Response(data, { status: 200, headers: { 'content-type': data.type || 'application/pdf' } });
    }
    return nativeFetch(input, init);
  };

  // ---------------------------------------------------------------- downloads
  const DOWNLOADS = Object.freeze({
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data : String(data)]);
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename || 'download';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    },
  });

  // ---------------------------------------------------------------- Claude (optional: reads fees from proposal PDFs)
  function makeSample() {
    const toB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });
    async function call(input, opts) {
      opts = opts || {};
      const messages = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
      const images = [];
      for (const b of opts.images || []) images.push({ media_type: b.type || 'image/png', data: await toB64(b) });
      const { data, error } = await sb.functions.invoke('claude', { body: { messages, images, modelTier: opts.modelTier || 'default' } });
      if (error) {
        let message = error.message; try { const j = await error.context.json(); if (j && j.error) message = j.error; } catch (e) {}
        throw { code: /rate/i.test(message) ? 'rate_limited' : 'unavailable', message };
      }
      if (opts.onText) { try { opts.onText({ text: data.text, delta: data.text }); } catch (e) {} }
      return { text: data.text || '', truncated: !!data.truncated };
    }
    const sample = (input, opts) => call(input, opts);
    sample.json = async (input, opts) => {
      const r = await call(input, opts); let t = r.text.trim();
      const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t); if (fence) t = fence[1];
      const a = t.search(/[[{]/); const b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
      try { return JSON.parse(a >= 0 && b > a ? t.slice(a, b + 1) : t); } catch (e) { throw { code: 'invalid_argument', message: 'Claude did not answer with JSON', text: r.text }; }
    };
    sample.limits = async () => ({ images: { maxCount: 4 } });
    return Object.freeze(sample);
  }

  // ---------------------------------------------------------------- sign-in screen and account menu
  const css = `
  .envauth{position:fixed;inset:0;z-index:99999;display:grid;place-items:center;background:var(--bg,#f5f6f4);font:14px Archivo,-apple-system,BlinkMacSystemFont,sans-serif;color:var(--ink,#1d2321);padding:16px}
  .envauth .card{width:min(420px,100%);background:var(--paper,#fff);border:1.5px solid var(--ink,#1d2321);padding:28px 26px}
  .envauth h1{font-size:20px;margin:0 0 4px;letter-spacing:.01em}.envauth p{color:var(--muted,#65706b);margin:6px 0 16px;line-height:1.45}
  .envauth label{display:block;font:500 11px 'IBM Plex Mono',monospace;letter-spacing:.06em;text-transform:uppercase;color:var(--muted,#65706b);margin-bottom:6px}
  .envauth input{width:100%;box-sizing:border-box;font:inherit;padding:9px 10px;border:1px solid var(--rule,#d9ddd9);background:var(--paper,#fff);color:inherit}
  .envauth button{font:inherit;font-weight:600;margin-top:12px;padding:9px 14px;border:1.5px solid var(--ink,#1d2321);background:var(--ink,#1d2321);color:var(--paper,#fff);cursor:pointer}
  .envauth button.ghost{background:transparent;color:inherit}.envauth .err{color:var(--danger,#b3261e)}
  .envmenu{position:fixed;z-index:99998;top:52px;right:16px;width:min(320px,calc(100vw - 32px));background:var(--paper,#fff);color:var(--ink,#1d2321);border:1.5px solid var(--ink,#1d2321);box-shadow:0 8px 24px rgba(0,0,0,.18);padding:14px;font-size:13px}
  .envmenu .who{margin:0 0 10px;line-height:1.4}.envmenu .who small{display:block;color:var(--muted,#65706b)}
  .envmenu button{display:block;width:100%;text-align:left;font:inherit;padding:8px 10px;margin:4px 0 0;border:1px solid var(--rule,#d9ddd9);background:transparent;color:inherit;cursor:pointer}
  .envmenu button:hover{background:var(--hover,#eef2ef)}
  dialog.envdlg{border:1.5px solid var(--ink,#1d2321);background:var(--paper,#fff);color:var(--ink,#1d2321);padding:0;width:min(880px,calc(100vw - 32px));max-height:calc(100vh - 48px);font-size:13px}
  .envdlg td input[data-f=name]{width:100%;box-sizing:border-box;min-width:110px}.envdlg td:first-child{word-break:break-all}
  dialog.envdlg::backdrop{background:rgba(0,0,0,.35)}
  .envdlg .hd{display:flex;justify-content:space-between;align-items:center;padding:14px 18px;border-bottom:1px solid var(--rule,#d9ddd9)}.envdlg h2{margin:0;font-size:17px}
  .envdlg .bd{padding:14px 18px;overflow:auto;max-height:calc(100vh - 160px)}.envdlg p{color:var(--muted,#65706b);line-height:1.45}
  .envdlg table{width:100%;border-collapse:collapse}.envdlg th,.envdlg td{padding:7px 6px;border-bottom:1px solid var(--rule,#d9ddd9);text-align:left}
  .envdlg th{font:500 10px 'IBM Plex Mono',monospace;letter-spacing:.06em;text-transform:uppercase;color:var(--muted,#65706b)}
  .envdlg input,.envdlg select{font:inherit;padding:6px 8px;border:1px solid var(--rule,#d9ddd9);background:var(--paper,#fff);color:inherit}
  .envdlg button{font:inherit;padding:6px 10px;border:1px solid var(--ink,#1d2321);background:transparent;color:inherit;cursor:pointer}
  .envdlg button.pri{background:var(--ink,#1d2321);color:var(--paper,#fff)}.envdlg .row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px}
  .envdlg .log{font:12px 'IBM Plex Mono',monospace;white-space:pre-wrap;background:var(--bg,#f5f6f4);padding:10px;max-height:240px;overflow:auto}
  .envdlg .err{color:var(--danger,#b3261e)}`;
  function addCss() { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); }
  let authEl = null;
  function authScreen(html) {
    if (!authEl) { authEl = document.createElement('div'); authEl.className = 'envauth'; document.body.appendChild(authEl); }
    authEl.innerHTML = `<div class="card">${html}</div>`;
    return authEl;
  }
  function closeAuth() { if (authEl) { authEl.remove(); authEl = null; } }
  // Sign-in: email + password (people an admin created in Supabase), and/or an emailed link (needs an email service)
  const usePassword = CFG.signIn !== 'link', useLink = CFG.signIn === 'link' || CFG.signIn === 'both';
  function showSignIn(msg, linkMode) {
    const link = linkMode || !usePassword;
    const el = authScreen(`<h1>${esc(CFG.title || 'ENV Project Dashboard')}</h1>
      <p>${link ? 'Sign in with your work email. We’ll email you a link; open it on this device.' : 'Sign in with your work email and the password an admin gave you.'}</p>
      <form id="env-signin"><label for="env-email">Email</label><input id="env-email" type="email" autocomplete="username" required placeholder="you@env-va.com">
      ${link ? '' : '<label for="env-pass" style="margin-top:12px">Password</label><input id="env-pass" type="password" autocomplete="current-password" required>'}
      <button type="submit">${link ? 'Email me a sign-in link' : 'Sign in'}</button>
      ${usePassword && useLink ? `<button type="button" class="ghost" id="env-mode">${link ? 'Use a password instead' : 'Email me a link instead'}</button>` : ''}
      ${msg ? `<p class="err">${esc(msg)}</p>` : ''}</form>`);
    const mode = el.querySelector('#env-mode'); if (mode) mode.addEventListener('click', () => showSignIn('', !link));
    el.querySelector('#env-signin').addEventListener('submit', async (e) => {
      e.preventDefault(); const email = normEmail(el.querySelector('#env-email').value);
      const btn = el.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = link ? 'Sending…' : 'Signing in…';
      if (!link) {
        const { data, error } = await sb.auth.signInWithPassword({ email, password: el.querySelector('#env-pass').value });
        if (error) { showSignIn(/invalid/i.test(error.message) ? 'That email and password don’t match. Check them, or ask an admin to reset your password.' : error.message, false); return; }
        if (data && data.session) start(data.session);
        return;
      }
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
      if (error) { showSignIn(error.message, true); return; }
      authScreen(`<h1>Check your email</h1><p>We sent a sign-in link to <b>${esc(email)}</b>. Open it in this browser to continue. You can close this tab.</p><button class="ghost" id="env-back">Use a different email</button>`)
        .querySelector('#env-back').addEventListener('click', () => showSignIn('', true));
    });
  }
  function passwordDialog() {
    const d = dialog('Change your password', `<form id="env-pw"><p>Choose a new password for ${esc(ME.email)}. At least 8 characters.</p>
      <div class="row"><input type="password" id="env-pw1" autocomplete="new-password" placeholder="New password" required minlength="8" aria-label="New password">
      <input type="password" id="env-pw2" autocomplete="new-password" placeholder="Type it again" required minlength="8" aria-label="New password again">
      <button class="pri" type="submit">Save</button></div><p id="env-pw-msg"></p></form>`);
    d.querySelector('#env-pw').addEventListener('submit', async (e) => {
      e.preventDefault(); const a = d.querySelector('#env-pw1').value, b = d.querySelector('#env-pw2').value, m = d.querySelector('#env-pw-msg');
      if (a !== b) { m.className = 'err'; m.textContent = 'The two passwords don’t match.'; return; }
      const { error } = await sb.auth.updateUser({ password: a });
      m.className = error ? 'err' : ''; m.textContent = error ? error.message : 'Saved. Use the new password next time you sign in.';
    });
  }
  function showNotMember(email) {
    authScreen(`<h1>Not on the team list yet</h1><p><b>${esc(email)}</b> is signed in, but it isn’t on this dashboard’s team list. Ask an admin to add it under Account → Team access, then reload this page.</p><button class="ghost" id="env-out">Sign out</button>`)
      .querySelector('#env-out').addEventListener('click', () => sb.auth.signOut().then(() => location.reload()));
  }
  // Initials for the account button: the person's code on Timesheets → People (e.g. DBM), else every initial of their name, else their email
  function initialsFor(person, name, email) {
    const code = String((person && person.member) || '').trim();
    if (/^[A-Za-z]{1,4}$/.test(code)) return code.toUpperCase();
    const words = String(name || '').replace(/[^A-Za-z\s'-]/g, ' ').split(/[\s-]+/).filter(Boolean);
    if (words.length) return words.map((w) => w[0].toUpperCase()).join('').slice(0, 4);
    return (String(email || '?')[0] || '?').toUpperCase();
  }
  function refreshButton() {
    const mine = MEMBERS.find((x) => x.email === ME.email);
    ME.initials = shownInitials({ email: ME.email, name: ME.name, initials: mine && mine.initials });
    const btn = document.getElementById('env-account'); if (btn) btn.textContent = ME.initials;
  }
  function accountButton() {
    const host = document.querySelector('.topright') || document.body;
    const b = document.createElement('button'); b.className = 'btn small'; b.id = 'env-account'; b.type = 'button';
    b.textContent = ME.initials;
    b.title = `Account: ${ME.email}`; b.setAttribute('aria-label', `Account: ${ME.email}`); b.style.minWidth = '34px';
    host.appendChild(b);
    let menu = null;
    const close = () => { if (menu) { menu.remove(); menu = null; } };
    b.addEventListener('click', (e) => {
      e.stopPropagation(); if (menu) { close(); return; }
      menu = document.createElement('div'); menu.className = 'envmenu';
      menu.innerHTML = `<p class="who"><b>${esc(ME.name || ME.email)}</b><small>${esc(ME.email)} · ${ME.role === 'admin' ? 'Admin' : 'Team member'}</small></p>
        ${ME.role === 'admin' ? '<button data-m="team">Team access…</button><button data-m="backup">Download backup</button><button data-m="importprop">Import proposals only…</button><button data-m="import">Import a whole claude.ai backup…</button>' : ''}
        ${usePassword ? '<button data-m="pw">Change password…</button>' : ''}
        <button data-m="out">Sign out</button>`;
      document.body.appendChild(menu);
      menu.addEventListener('click', (ev) => { const m = ev.target.closest('[data-m]'); if (!m) return; close();
        if (m.dataset.m === 'out') sb.auth.signOut().then(() => location.reload());
        if (m.dataset.m === 'team') teamDialog();
        if (m.dataset.m === 'pw') passwordDialog();
        if (m.dataset.m === 'import') importDialog();
        if (m.dataset.m === 'importprop') proposalImportDialog();
        if (m.dataset.m === 'backup') backupDialog(); });
    });
    document.addEventListener('click', (e) => { if (menu && !menu.contains(e.target)) close(); });
  }
  function dialog(title, body) {
    const d = document.createElement('dialog'); d.className = 'envdlg';
    d.innerHTML = `<div class="hd"><h2>${esc(title)}</h2><button data-x>Close</button></div><div class="bd">${body}</div>`;
    document.body.appendChild(d); d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-x]')) d.close(); });
    d.addEventListener('close', () => d.remove()); d.showModal(); return d;
  }

  // Team access: who may sign in, and who is an admin
  async function teamDialog() {
    const d = dialog('Team access', '<p>Loading…</p>');
    const render = async (msg, err) => {
      await loadMembers();
      d.querySelector('.bd').innerHTML = `${hasInitials ? '' : '<p class="err">To edit initials here, run the one-line update in the README (step 2b) in Supabase’s SQL Editor.</p>'}<p>People on this list can sign in${usePassword ? ' once they also have a sign-in in Supabase (Authentication → Users)' : ' with their email'}. <b>Admins</b> see billing, fees, plans and everyone’s timesheets; <b>team members</b> see projects, checklists and proposal documents, and fill in their own timesheet.</p>
        <table><thead><tr><th>Email</th><th>Name</th>${hasInitials ? '<th>Initials</th>' : ''}<th>Access</th><th>Signed in</th><th></th></tr></thead><tbody>
        ${MEMBERS.map((m) => `<tr data-e="${esc(m.email)}"><td>${esc(m.email)}</td><td><input data-f="name" value="${esc(m.name || '')}" aria-label="Name for ${esc(m.email)}"></td>
          ${hasInitials ? `<td><input data-f="initials" value="${esc(personOf(m.email) ? personOf(m.email).member : (m.initials || ''))}" placeholder="${esc(autoInitials(m))}" maxlength="4" size="5" style="text-transform:uppercase" aria-label="Initials for ${esc(m.email)}" title="${personOf(m.email) ? 'Changes their initials everywhere, timesheets included' : `Leave blank to use ${esc(autoInitials(m))}`}"></td>` : ''}
          <td><select data-f="role" aria-label="Access for ${esc(m.email)}" ${m.email === ME.email ? 'disabled title="You can’t change your own access"' : ''}><option value="staff" ${m.role === 'staff' ? 'selected' : ''}>Team member</option><option value="admin" ${m.role === 'admin' ? 'selected' : ''}>Admin</option></select></td>
          <td>${m.user_id ? 'Yes' : 'Not yet'}</td><td>${m.email === ME.email ? '' : '<button data-del>Remove</button>'}</td></tr>`).join('')}
        </tbody></table>
        <form class="row" id="env-add"><input type="email" id="env-add-email" placeholder="name@env-va.com" required aria-label="Email to add"><input id="env-add-name" placeholder="Name" aria-label="Name"><select id="env-add-role" aria-label="Access"><option value="staff">Team member</option><option value="admin">Admin</option></select><button class="pri" type="submit">Add</button></form>
        ${msg ? `<p class="${err ? 'err' : ''}">${esc(msg)}</p>` : ''}`;
    };
    await render();
    d.addEventListener('submit', async (e) => {
      if (e.target.id !== 'env-add') return; e.preventDefault();
      const email = normEmail(d.querySelector('#env-add-email').value), name = d.querySelector('#env-add-name').value.trim(), role = d.querySelector('#env-add-role').value;
      const { error } = await sb.from('members').upsert({ email, name: name || null, role }, { onConflict: 'email' });
      render(error ? error.message : (usePassword ? `Added ${email}. Now create their sign-in in Supabase (Authentication → Users → Add user, tick Auto Confirm) and give them the password.` : `Added ${email}. They can sign in now.`), !!error);
    });
    d.addEventListener('change', async (e) => {
      const tr = e.target.closest('tr[data-e]'); if (!tr || !e.target.dataset.f) return;
      const f = e.target.dataset.f; let v = e.target.value.trim();
      if (f === 'initials') { v = v.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4); e.target.value = v; }
      const ppl = f === 'initials' ? personOf(tr.dataset.e) : null;
      if (ppl) {
        if (!v) { e.target.value = ppl.member; return; }
        if (v === ppl.member) return;
        const T = tsa(); if (!T) { render('Open the Timesheets tab once, then try again.', true); return; }
        e.target.disabled = true;
        try {
          const old = ppl.member; await T.renamePerson(old, v);
          await sb.from('members').update({ initials: null }).eq('email', tr.dataset.e);
          if (tr.dataset.e === ME.email) { ME.initials = v; const btn = document.getElementById('env-account'); if (btn) btn.textContent = v; }
          render(`Changed ${old} to ${v} everywhere: timesheets, approvals, billing rates and the team list.`);
        } catch (err) { render(err.message || 'Couldn’t change the initials.', true); }
        return;
      }
      const { error } = await sb.from('members').update({ [f]: v || null }).eq('email', tr.dataset.e);
      if (!error && tr.dataset.e === ME.email && (f === 'initials' || f === 'name')) {
        if (f === 'name') ME.name = v;
        await loadMembers(); const mine = MEMBERS.find((x) => x.email === ME.email);
        ME.initials = shownInitials({ email: ME.email, name: ME.name, initials: mine && mine.initials });
        const btn = document.getElementById('env-account'); if (btn) btn.textContent = ME.initials;
      }
      if (error) render(error.message, true);
    });
    d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-del]'); if (!b) return; const email = b.closest('tr').dataset.e;
      if (b.dataset.arm !== '1') { b.dataset.arm = '1'; b.textContent = 'Click again'; setTimeout(() => { if (b.isConnected) { b.dataset.arm = ''; b.textContent = 'Remove'; } }, 4000); return; }
      const { error } = await sb.from('members').delete().eq('email', email);
      render(error ? error.message : `Removed ${email}.`, !!error);
    });
  }

  // Import: the backup .zip made by "Download full backup" on the claude.ai dashboard (backup.json + assets/<id>)
  async function readZip(file) {
    const buf = new Uint8Array(await file.arrayBuffer()); const dv = new DataView(buf.buffer);
    let eocd = -1; for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('This isn’t a .zip file.');
    let n = dv.getUint16(eocd + 10, true), off = dv.getUint32(eocd + 16, true); const out = new Map();
    for (let k = 0; k < n; k++) {
      if (dv.getUint32(off, true) !== 0x02014b50) throw new Error('The .zip file is damaged.');
      const method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true), nlen = dv.getUint16(off + 28, true), xlen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true), lho = dv.getUint32(off + 42, true);
      const name = new TextDecoder().decode(buf.subarray(off + 46, off + 46 + nlen));
      off += 46 + nlen + xlen + clen;
      const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      const raw = buf.subarray(start, start + csize);
      out.set(name, async () => {
        if (method === 0) return new Blob([raw]);
        if (method === 8) return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
        throw new Error('Unsupported compression in ' + name);
      });
    }
    return out;
  }
  // Import proposals only: from a claude.ai backup, add proposals (and their PDFs) that aren't here yet,
  // fill phase fees that are blank here, add phases and projects that don't exist here. Nothing already here is changed.
  const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const hasFee = (ph) => ph && ph.fee != null && ph.fee !== '' && Number(ph.fee) !== 0;
  function planProposalImport(backup, current) {
    const byCode = new Map();
    for (const d of current) { const code = d.data && d.data.code || idOf(d.path); byCode.set(String(code).toUpperCase(), d);
      for (const f of (d.data && d.data.formerly) || []) if (!byCode.has(String(f).toUpperCase())) byCode.set(String(f).toUpperCase(), d); }
    const plans = [];
    for (const x of backup.docs || []) {
      if (!/^projects\/[^/]+$/.test(x.path) || !x.data) continue;
      const src = x.data, code = String(src.code || idOf(x.path)).toUpperCase(), here = byCode.get(code);
      const props = ((src.overview || {}).proposals || []).filter((q) => q && (q.id || q.url));
      if (!here) {   // a project that isn't on this site at all: bring the whole project over
        if (!props.length && !(src.phases || []).some(hasFee)) continue;
        plans.push({ code, name: src.name || '', path: x.path, isNew: true, data: src, props, fees: [], phases: [] });
        continue;
      }
      const cur = here.data || {}, curProps = (cur.overview || {}).proposals || [];
      const seen = new Set(curProps.map((q) => q.id || q.url)), seenNm = new Set(curProps.map((q) => `${q.name}|${q.size || ''}`));
      const addProps = props.filter((q) => !seen.has(q.id || q.url) && !seenNm.has(`${q.name}|${q.size || ''}`));
      const fees = [], phases = [];
      const curPh = cur.phases || [];
      for (const ph of src.phases || []) {
        if (!hasFee(ph)) continue;
        const mine = curPh.find((c) => c.phase === ph.phase);
        if (!mine) phases.push({ phase: ph.phase, fee: Number(ph.fee) });
        else if (!hasFee(mine)) fees.push({ phase: ph.phase, fee: Number(ph.fee), id: mine.id });
      }
      if (addProps.length || fees.length || phases.length) plans.push({ code, name: cur.name || src.name || '', path: here.path, isNew: false, props: addProps, fees, phases });
    }
    return plans.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  }
  function proposalImportDialog() {
    const d = dialog('Import proposals only', `<p>Choose a backup made with <b>Download backup</b> on the claude.ai dashboard. This adds proposals and their PDFs that aren’t on this site yet, fills in phase fees that are <b>blank</b> here, and adds phases or projects that don’t exist here. It never changes or removes anything already on this site: billing, timesheets, checklists and your edits stay as they are. You’ll see what will be added before anything is saved.</p>
      <div class="row"><input type="file" id="env-pi-file" accept=".zip,application/zip"><button class="pri" id="env-pi-check" disabled>Check backup</button></div>
      <div id="env-pi-out"></div>`);
    const f = d.querySelector('#env-pi-file'), chk = d.querySelector('#env-pi-check'), out = d.querySelector('#env-pi-out');
    let files = null, plans = [];
    f.addEventListener('change', () => { chk.disabled = !f.files.length; out.innerHTML = ''; });
    chk.addEventListener('click', async () => {
      chk.disabled = true; out.innerHTML = '<p>Reading the backup…</p>';
      try {
        files = await readZip(f.files[0]); const j = files.get('backup.json'); if (!j) throw new Error('backup.json is missing from the .zip.');
        const backup = JSON.parse(await (await j()).text());
        const current = await fetchCollection('projects');
        plans = planProposalImport(backup, current);
        if (!plans.length) { out.innerHTML = `<p><b>Nothing to add.</b> Every proposal and fee in this backup (from ${esc(backup.exportedAt ? new Date(backup.exportedAt).toLocaleDateString() : 'unknown date')}) is already on this site.</p>`; chk.disabled = false; return; }
        const nProps = plans.reduce((a, p) => a + p.props.length, 0);
        out.innerHTML = `<p>Backup from ${esc(backup.exportedAt ? new Date(backup.exportedAt).toLocaleString() : 'unknown date')}. Untick anything you don’t want.</p>
          <table><thead><tr><th><input type="checkbox" id="env-pi-all" checked aria-label="Select all"></th><th>Project</th><th>Will add</th></tr></thead><tbody>
          ${plans.map((p, i) => `<tr><td><input type="checkbox" data-pi="${i}" checked aria-label="Import ${esc(p.code)}"></td><td><b>${esc(p.code)}</b> ${esc(p.name)}${p.isNew ? ' <small>(new project)</small>' : ''}</td><td>
            ${p.props.map((q) => `<div>Proposal: ${esc(q.name || q.id)}</div>`).join('')}
            ${p.fees.map((x) => `<div>Fee for ${esc(x.phase)}: ${money(x.fee)} <small>(blank here)</small></div>`).join('')}
            ${p.phases.map((x) => `<div>New phase ${esc(x.phase)}: ${money(x.fee)}</div>`).join('')}
            ${p.isNew ? `<div><small>Whole project with its phases and plan</small></div>` : ''}</td></tr>`).join('')}
          </tbody></table>
          <div class="row"><button class="pri" id="env-pi-go">Import ${nProps} proposal${nProps === 1 ? '' : 's'} and fees</button></div><div class="log" id="env-pi-log" hidden></div>`;
        out.querySelector('#env-pi-all').addEventListener('change', (e) => out.querySelectorAll('[data-pi]').forEach((c) => { c.checked = e.target.checked; }));
        out.querySelector('#env-pi-go').addEventListener('click', () => applyProposalImport(out, files, plans.filter((_, i) => out.querySelector(`[data-pi="${i}"]`).checked)));
      } catch (e) { out.innerHTML = `<p class="err">${esc(e.message || e)}</p>`; }
      chk.disabled = false;
    });
  }
  async function applyProposalImport(out, files, chosen) {
    const go = out.querySelector('#env-pi-go'), log = out.querySelector('#env-pi-log');
    const say = (t) => { log.hidden = false; log.textContent += t + '\n'; log.scrollTop = log.scrollHeight; };
    if (!chosen.length) { say('Nothing ticked.'); return; }
    go.disabled = true; out.querySelectorAll('[data-pi],#env-pi-all').forEach((c) => { c.disabled = true; });
    let nP = 0, nF = 0, nFiles = 0, missing = 0;
    try {
      for (const p of chosen) {
        // PDFs first, so a proposal never points at a file that isn't there
        for (const q of p.props) {
          if (!q.id || q.url) continue;
          const get = files.get('assets/' + q.id); if (!get) { missing++; continue; }
          const { error } = await sb.storage.from(BUCKET).upload(q.id, await get(), { contentType: 'application/pdf', upsert: true });
          if (error) throw new Error(`Couldn’t upload ${q.name || q.id}: ${error.message}`); nFiles++;
        }
        if (p.isNew) { await docRef(p.path).set(p.data); nP += p.props.length; say(`${p.code}: added the project`); continue; }
        await fetchDoc(p.path);                                    // work from what's on the site right now
        const c = cache.get(p.path); if (!c) { say(`${p.code}: not found any more, skipped`); continue; }
        const cur = c.data, curProps = (cur.overview || {}).proposals || [];
        const ids = new Set(curProps.map((q) => q.id || q.url));
        const props = [...curProps, ...p.props.filter((q) => !ids.has(q.id || q.url))];
        const phases = (cur.phases || []).map((ph) => { const x = p.fees.find((y) => y.phase === ph.phase); return x && !hasFee(ph) ? { ...ph, fee: x.fee } : ph; });
        for (const x of p.phases) if (!phases.some((ph) => ph.phase === x.phase)) phases.push({ id: 'p' + newId().slice(0, 12), phase: x.phase, fee: x.fee, items: [], months: {} });
        await docRef(p.path).update({ overview: { proposals: props, updatedAt: new Date().toISOString() }, phases, updatedAt: new Date().toISOString() });
        nP += props.length - curProps.length; nF += p.fees.length + p.phases.length;
        say(`${p.code}: ${props.length - curProps.length} proposal(s), ${p.fees.length + p.phases.length} fee(s)`);
      }
      say(`Done: ${nP} proposals, ${nF} fees and ${nFiles} PDFs added.${missing ? ` ${missing} PDF${missing > 1 ? 's weren’t' : ' wasn’t'} in the backup; those proposals are listed but can’t be opened.` : ''}`);
    } catch (e) { say('Stopped: ' + (e.message || e) + '. What was added before this point is kept; running the import again picks up the rest.'); go.disabled = false; }
  }
  // Download backup: every record and the proposal PDFs, as one .zip (backup.json + assets/<id>),
  // the same format as the claude.ai dashboard's Download backup, so either side can import it.
  const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (u) => { let c = 0xFFFFFFFF; for (let i = 0; i < u.length; i++) c = CRC_T[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function makeZip(files) {
    const enc = new TextEncoder(), parts = [], cen = []; let off = 0;
    for (const f of files) {
      const nm = enc.encode(f.name), c = crc32(f.data), n = f.data.length;
      const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint32(14, c, true); h.setUint32(18, n, true); h.setUint32(22, n, true); h.setUint16(26, nm.length, true);
      parts.push(h.buffer, nm, f.data);
      const d = new DataView(new ArrayBuffer(46)); d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); d.setUint16(6, 20, true); d.setUint16(8, 0x0800, true); d.setUint32(16, c, true); d.setUint32(20, n, true); d.setUint32(24, n, true); d.setUint16(28, nm.length, true); d.setUint32(42, off, true);
      cen.push(d.buffer, nm); off += 30 + nm.length + n;
    }
    const cs = cen.reduce((a, b) => a + b.byteLength, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cs, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...cen, e.buffer], { type: 'application/zip' });
  }
  function backupDialog() {
    const d = dialog('Download backup', `<p>Saves every record and the proposal PDFs from this site as one .zip. Use it as a backup, or to bring proposals into the claude.ai dashboard with its <b>Import proposals</b> button. It changes nothing here.</p>
      <div class="row"><button class="pri" id="env-bk-go">Download backup</button></div><div class="log" id="env-bk-log" hidden></div>`);
    const go = d.querySelector('#env-bk-go'), log = d.querySelector('#env-bk-log');
    const say = (t) => { log.hidden = false; log.textContent += t + '\n'; log.scrollTop = log.scrollHeight; };
    go.addEventListener('click', async () => {
      go.disabled = true; log.textContent = '';
      try {
        say('Reading records…');
        const docs = []; const page = 500;
        for (let from = 0; ; from += page) {
          const { data, error } = await sb.from('docs').select('path,data').order('path').range(from, from + page - 1);
          if (error) throw new Error(error.message); docs.push(...data); if (data.length < page) break;
        }
        const want = new Map();
        for (const x of docs) { const list = x.path.startsWith('projects/') ? (((x.data || {}).overview || {}).proposals || []) : x.path.startsWith('pubproj/') ? ((x.data || {}).docs || []) : [];
          for (const q of list) if (q && q.id && !q.url && !want.has(q.id)) want.set(q.id, q.name || q.id); }
        say(`${docs.length} records. Reading ${want.size} PDFs…`);
        const files = [], assets = []; let i = 0, missing = 0;
        for (const [id, name] of want) {
          i++; if (i % 10 === 0) say(`  ${i} of ${want.size}`);
          const { data, error } = await sb.storage.from(BUCKET).download(id);
          if (error || !data) { missing++; continue; }
          const b = new Uint8Array(await data.arrayBuffer());
          files.push({ name: 'assets/' + id, data: b }); assets.push({ id, name, contentType: data.type || 'application/pdf', size: b.length });
        }
        const backup = { exportedAt: new Date().toISOString(), source: 'GitHub / Supabase ENV Project Dashboard', counts: { docs: docs.length, assets: assets.length, missingAssets: missing }, docs, assets };
        files.unshift({ name: 'backup.json', data: new TextEncoder().encode(JSON.stringify(backup)) });
        await DOWNLOADS.save({ filename: `env-dashboard-backup-${new Date().toISOString().slice(0, 10)}.zip`, data: makeZip(files) });
        say(`Saved: ${docs.length} records and ${assets.length} PDFs${missing ? ` (${missing} PDF${missing > 1 ? 's' : ''} couldn’t be read)` : ''}.`);
      } catch (e) { say('Stopped: ' + (e.message || e)); }
      go.disabled = false;
    });
  }
  function importDialog() {
    const d = dialog('Import a claude.ai backup', `<p>Choose the backup file you downloaded from the claude.ai dashboard (Account → Download full backup). Documents with the same name are replaced; nothing else is deleted. Proposal PDFs in the backup are uploaded too.</p>
      <div class="row"><input type="file" id="env-imp-file" accept=".zip,.json,application/zip,application/json"><button class="pri" id="env-imp-go" disabled>Import</button></div>
      <div class="log" id="env-imp-log" hidden></div>`);
    const f = d.querySelector('#env-imp-file'), go = d.querySelector('#env-imp-go'), log = d.querySelector('#env-imp-log');
    const say = (t) => { log.hidden = false; log.textContent += t + '\n'; log.scrollTop = log.scrollHeight; };
    f.addEventListener('change', () => { go.disabled = !f.files.length; });
    go.addEventListener('click', async () => {
      go.disabled = true; f.disabled = true; log.textContent = '';
      try {
        const file = f.files[0]; let backup, files = new Map();
        if (/\.json$/i.test(file.name)) backup = JSON.parse(await file.text());
        else { files = await readZip(file); const j = files.get('backup.json'); if (!j) throw new Error('backup.json is missing from the .zip.'); backup = JSON.parse(await (await j()).text()); }
        const docs = (backup.docs || []).filter((x) => x && typeof x.path === 'string' && x.data && typeof x.data === 'object');
        say(`Backup from ${backup.exportedAt || 'unknown date'}: ${docs.length} documents, ${(backup.assets || []).length} files.`);
        // documents, in batches of about 0.8 MB
        let batch = [], size = 0, done = 0;
        const flush = async () => { if (!batch.length) return; const { error } = await sb.from('docs').upsert(batch, { onConflict: 'path' }); if (error) throw new Error(error.message); done += batch.length; say(`  saved ${done} of ${docs.length} documents`); batch = []; size = 0; };
        for (const x of docs) { const s = JSON.stringify(x.data).length; if (size + s > 800000) await flush(); batch.push({ path: x.path, data: x.data }); size += s; }
        await flush();
        // files keep their ids, so the proposal links in the documents still work
        let up = 0, skipped = 0;
        for (const a of backup.assets || []) {
          const get = files.get('assets/' + a.id); if (!get) { skipped++; continue; }
          const blob = await get();
          const { error } = await sb.storage.from(BUCKET).upload(a.id, blob, { contentType: a.contentType || 'application/pdf', upsert: true });
          if (error) say(`  couldn’t upload ${a.name || a.id}: ${error.message}`); else { up++; if (up % 5 === 0) say(`  uploaded ${up} files`); }
        }
        say(`Done: ${done} documents and ${up} files imported${skipped ? `, ${skipped} files weren’t in the backup` : ''}. Reload the page to see everything.`);
        const r = document.createElement('button'); r.className = 'pri'; r.textContent = 'Reload now'; r.onclick = () => location.reload(); d.querySelector('.bd').appendChild(r);
      } catch (e) { say('Stopped: ' + (e.message || e)); go.disabled = false; f.disabled = false; }
    });
  }

  // ---------------------------------------------------------------- start
  async function boot() {
    addCss();
    if (!window.supabase || !CFG.supabaseUrl || !CFG.supabaseAnonKey || /YOUR-/.test(CFG.supabaseUrl + CFG.supabaseAnonKey)) {
      authScreen(`<h1>Almost there</h1><p>Open <b>config.js</b> and fill in your Supabase Project URL and Publishable key (in Supabase, click Connect at the top of your project). See the README for the steps.</p>`);
      return;
    }
    // what an emailed link brought back (read before the client tidies the address bar)
    const back = new URLSearchParams(location.search + '&' + location.hash.replace(/^#/, ''));
    const cameFromLink = back.has('code') || back.has('error_description') || back.has('error_code');
    const linkError = back.get('error_description') || '';
    sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, { auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
    sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT' && ME) location.reload(); });
    const { data: { session }, error: sessErr } = await sb.auth.getSession();
    if (cameFromLink) { history.replaceState(null, '', location.pathname); }
    if (!session) {
      let msg = '';
      if (cameFromLink) {
        const why = linkError || (sessErr && sessErr.message) || '';
        msg = /expired|invalid|otp/i.test(why)
          ? 'That sign-in link has expired or was already used. Work email systems sometimes open links to scan them, which uses them up. Request a new link and open it straight away, or ask an admin to set you up with a password.'
          : 'That sign-in link didn’t work here. Open the link in the same browser you requested it from (not your email app’s own viewer or another device), or ask an admin to set you up with a password.'
            + (why ? ` (Supabase said: ${why})` : '');
      }
      showSignIn(msg, cameFromLink && useLink ? true : undefined);
      sb.auth.onAuthStateChange((ev, s) => { if (s && ev === 'SIGNED_IN' && !ME) start(s); });
      return;
    }
    start(session);
  }
  let starting = false;
  async function start(session) {
    if (starting) return; starting = true;
    authScreen('<p>Signing in…</p>');
    const { data: who, error } = await sb.rpc('whoami');
    if (error) { authScreen(`<h1>Can’t reach the database</h1><p class="err">${esc(error.message)}</p><p>Check config.js and that schema.sql has been run.</p>`); return; }
    if (!who || !who.role) { showNotMember(session.user.email); return; }
    await loadMembers();
    try { await fetchDoc('people/team'); } catch (e) {}
    // keep the same identity the claude.ai version used, so each person's timesheets stay theirs
    const email = normEmail(who.email);
    const t = teamList().find((p) => p.uid && normEmail(p.email) === email);
    const person = t || teamList().find((p) => normEmail(p.email) === email);
    ME = { email, role: who.role, name: who.name || (person && person.name) || '', authId: session.user.id, uid: t ? t.uid : session.user.id };
    const mine = MEMBERS.find((x) => x.email === email);
    ME.initials = shownInitials({ email, name: ME.name, initials: mine && mine.initials });
    startRealtime();
    Object.assign(caps, { db: DB, user: USER, assets: ME.role === 'admin' ? ASSETS : null, downloads: DOWNLOADS, sample: CFG.claudeReadsProposals ? makeSample() : null });
    for (const k of Object.keys(caps)) if (!caps[k]) delete caps[k];
    closeAuth();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', accountButton); else accountButton();
    ready.resolve();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
