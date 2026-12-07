/* Friends: add people by friend code and compete on fasting streaks. Needs an account (see sync.js)
   and the tables from supabase/friends.sql. Only the stats below are shared, never food or weight. */
'use strict';

const Friends = (() => {
  const KEY = 'calcount_friends';                 // {user_id, name, code, pub (last published stats JSON), pubAt}
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const COLS = 'user_id,name,friend_code,streak,best_streak,week_hours,today_done,fasting_since,updated_at';
  const METRICS = {
    streak: { label: 'Streak', val: p => p.streak, fmt: v => `${v} day${v === 1 ? '' : 's'}` },
    week: { label: 'This week', val: p => liveWeekHours(p), fmt: v => `${Math.round(v)}h` },
    best: { label: 'Best ever', val: p => p.best_streak, fmt: v => `${v} day${v === 1 ? '' : 's'}` },
  };
  let me = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } })();
  let metric = 'streak', pubTimer = null, pendingCode = null, manage = false, renaming = false;
  const saveMe = () => { try { me ? localStorage.setItem(KEY, JSON.stringify(me)) : localStorage.removeItem(KEY); } catch {} };
  const mine = () => me && me.user_id === Cloud.userId();
  const call = async (path, opts = {}) => Cloud.api(path, { ...opts, token: await Cloud.token() });
  const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
  const shareLink = code => `${location.origin}${location.pathname.replace(/index\.html$/, '')}?friend=${code}`;
  // A friend fasting right now keeps earning hours after their last update.
  function liveWeekHours(p) {
    let h = +p.week_hours || 0;
    if (p.fasting_since) { const from = Math.max(Date.parse(p.fasting_since), Date.parse(p.updated_at) || 0); h += Math.max(0, Date.now() - from) / 3.6e6; }
    return h;
  }

  function stats() {
    const f = activeFast(), st = computeStreak();
    return { streak: st.streak, best_streak: Math.max(trophyStats().bestStreak, st.streak), week_hours: Math.round(weekStats(weekId(dayKey())).fastHours * 10) / 10,
      today_done: st.todayDone, fasting_since: f ? new Date(f.start).toISOString() : null };
  }

  async function loadProfile() {
    const rows = await call(`/rest/v1/calcount_profiles?select=${COLS}&user_id=eq.${Cloud.userId()}`);
    const p = rows && rows[0];
    me = p ? { user_id: p.user_id, name: p.name, code: p.friend_code, pub: me && me.pub, pubAt: me && me.pubAt } : null; saveMe();
    return p || null;
  }
  async function createProfile(name) {
    for (let i = 0; i < 4; i++) {
      const s = stats(), code = newCode();
      try {
        await call('/rest/v1/calcount_profiles', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: { user_id: Cloud.userId(), name, friend_code: code, ...s } });
        me = { user_id: Cloud.userId(), name, code, pub: JSON.stringify(s), pubAt: Date.now() }; saveMe(); return;
      } catch (e) { if (e.status !== 409) throw e; } // code taken: try another
    }
    throw new Error('Could not make a friend code, try again');
  }
  // Send this phone's latest stats so friends see them. Skips if nothing changed recently.
  async function publish(force = false) {
    clearTimeout(pubTimer); pubTimer = null;
    if (!Cloud.ready() || !Cloud.signedIn() || !mine() || !navigator.onLine) return;
    const s = stats(), json = JSON.stringify(s);
    if (!force && json === me.pub && Date.now() - (me.pubAt || 0) < 6 * 3.6e6) return;
    await call(`/rest/v1/calcount_profiles?user_id=eq.${me.user_id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { ...s, updated_at: new Date().toISOString() } });
    me.pub = json; me.pubAt = Date.now(); saveMe();
  }
  function changed() { if (mine()) { clearTimeout(pubTimer); pubTimer = setTimeout(() => publish().catch(() => {}), 4000); } }

  async function loadAll() {
    const profile = await loadProfile();
    if (!profile) return { profile: null };
    const links = await call('/rest/v1/calcount_friends?select=requester,addressee,status,created_at') || [];
    const other = l => l.requester === me.user_id ? l.addressee : l.requester;
    const ids = [...new Set(links.map(other))];
    const people = ids.length ? await call(`/rest/v1/calcount_profiles?select=${COLS}&user_id=in.(${ids.join(',')})`) || [] : [];
    const byId = Object.fromEntries(people.map(p => [p.user_id, p]));
    const self = { ...profile, ...stats(), updated_at: new Date().toISOString(), you: true };
    return {
      profile: self,
      friends: links.filter(l => l.status === 'accepted').map(l => byId[other(l)]).filter(Boolean),
      incoming: links.filter(l => l.status === 'pending' && l.addressee === me.user_id).map(l => ({ id: l.requester, p: byId[l.requester] })),
      outgoing: links.filter(l => l.status === 'pending' && l.requester === me.user_id).map(l => ({ id: l.addressee, p: byId[l.addressee] })),
    };
  }
  const pairFilter = id => `or=(and(requester.eq.${me.user_id},addressee.eq.${id}),and(requester.eq.${id},addressee.eq.${me.user_id}))`;
  const accept = id => call(`/rest/v1/calcount_friends?requester=eq.${id}&addressee=eq.${me.user_id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { status: 'accepted' } });
  const remove = id => call(`/rest/v1/calcount_friends?${pairFilter(id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  async function addByCode(code) {
    const r = await call('/rest/v1/rpc/calcount_add_friend', { method: 'POST', body: { code } });
    return (Array.isArray(r) ? r[0] : r) || {};
  }

  // ---------- UI ----------
  const initial = n => esc((n || '?').trim().charAt(0).toUpperCase());
  const avStyle = n => { let h = 0; for (const c of String(n || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `style="background:var(--ring${h % 4 + 1})"`; };
  const ago = t => { const m = (Date.now() - Date.parse(t)) / 6e4; return m < 60 ? 'just now' : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
  function statusLine(p) {
    if (p.fasting_since) return `<span class="fr-live">🔥 fasting ${fmtDur(Date.now() - Date.parse(p.fasting_since), false)}</span>`;
    const bits = [];
    if (p.today_done) bits.push('✓ fasted today');
    if (!p.you && Date.now() - Date.parse(p.updated_at) > 36 * 3.6e6) bits.push(`seen ${ago(p.updated_at)}`);
    return bits.join(' · ');
  }
  function boardHTML(d) {
    const M = METRICS[metric];
    const rows = [d.profile, ...d.friends].map(p => ({ p, v: M.val(p) })).sort((a, b) => b.v - a.v || (a.p.you ? -1 : 1));
    let rank = 0, prev = null;
    rows.forEach((r, i) => { if (r.v !== prev) rank = i + 1; r.rank = rank; prev = r.v; });
    const medal = n => ['🥇', '🥈', '🥉'][n - 1] || `<span class="fr-rank">${n}</span>`;
    // One line that makes it a race: who you're chasing, or how far ahead you are.
    let race = '';
    if (d.friends.length) {
      const myI = rows.findIndex(r => r.p.you), myV = rows[myI].v;
      const ahead = rows.slice(0, myI).filter(r => r.v > myV).pop();
      const next = rows.slice(myI + 1)[0];
      const gap = v => metric === 'week' ? `${Math.max(1, Math.round(v))}h` : `${v} day${v === 1 ? '' : 's'}`;
      race = ahead ? `${gap(ahead.v - myV)} behind <b>${esc(ahead.p.name)}</b>. ${metric === 'week' ? 'Keep fasting to catch up!' : 'Hit your goals to catch up!'}`
        : next && myV > next.v ? `You're in the lead by ${gap(myV - next.v)}. Keep it going!`
        : next ? `Tied for first with <b>${esc(next.p.name)}</b>!` : '';
    }
    return `<div class="seg" id="frMetric">${Object.entries(METRICS).map(([k, m]) => `<button data-m="${k}" class="${k === metric ? 'active' : ''}">${m.label}</button>`).join('')}</div>
      ${race ? `<p class="small center fr-race">${race}</p>` : ''}
      <div class="fr-board">${rows.map(r => `<div class="fr-row ${r.p.you ? 'me' : ''}">
        <span class="fr-medal">${medal(r.rank)}</span><span class="fr-av" ${avStyle(r.p.name)}>${initial(r.p.name)}</span>
        <span class="grow"><span class="fr-name">${esc(r.p.name)}${r.p.you ? ' <span class="muted small">(you)</span>' : ''}</span><span class="fr-sub small muted">${statusLine(r.p)}</span></span>
        <span class="fr-val">${M.fmt(r.v)}</span>
        ${manage && !r.p.you ? `<button class="btn small danger" data-remove="${r.p.user_id}" data-name="${esc(r.p.name)}">Remove</button>` : ''}</div>`).join('')}</div>
      ${d.friends.length ? `<div class="center"><button class="link small" id="frManage">${manage ? 'Done' : 'Manage friends'}</button></div>`
        : `<p class="small muted center" style="margin:10px 0 0">Add a friend below to start competing.</p>`}`;
  }
  function sheetHTML(d) {
    const pend = (list, incoming) => list.map(({ id, p }) => `<div class="fr-row"><span class="fr-av" ${avStyle(p && p.name)}>${initial(p && p.name)}</span>
      <span class="grow"><span class="fr-name">${esc(p ? p.name : 'Someone')}</span><span class="fr-sub small muted">${incoming ? 'wants to be friends' : 'request sent, waiting'}</span></span>
      ${incoming ? `<button class="btn small primary" data-accept="${id}">Accept</button><button class="btn small" data-decline="${id}">Decline</button>` : `<button class="btn small" data-decline="${id}">Cancel</button>`}</div>`).join('');
    return `${d.incoming.length ? `<div class="card fr-card"><h3>Friend requests</h3>${pend(d.incoming, true)}</div>` : ''}
      <div class="card fr-card"><h3>Leaderboard</h3>${boardHTML(d)}</div>
      <div class="card fr-card"><h3>Add a friend</h3>
        <p class="small muted" style="margin:0 0 8px">Ask for their friend code (it's on this screen in their app).</p>
        <div class="row" style="gap:8px"><input id="frCode" class="grow fr-code-in" placeholder="e.g. K7M2QX" maxlength="8" autocapitalize="characters" autocomplete="off" value="${esc(pendingCode || '')}"><button class="btn primary sm" id="frAdd" style="width:auto">Add</button></div>
        ${d.outgoing.length ? `<div style="margin-top:10px">${pend(d.outgoing, false)}</div>` : ''}</div>
      <div class="card fr-card center"><h3>Your friend code</h3>
        <div class="fr-code">${esc(d.profile.friend_code)}</div>
        <div class="btn-grid" style="margin-top:10px"><button class="btn" id="frShare">${navigator.share ? 'Share invite' : 'Copy invite link'}</button><button class="btn" id="frCopy">Copy code</button></div>
        <p class="small muted" style="margin:10px 0 0">Friends see your name, streaks, weekly fasting hours and whether you're fasting now. Never your food or weight.</p>
        ${renaming ? `<div class="row" style="gap:8px;margin-top:10px"><input id="frNewName" class="grow" maxlength="30" value="${esc(d.profile.name)}"><button class="btn small primary" id="frSaveName" style="width:auto">Save</button></div>`
          : `<button class="link small" id="frRename">Showing as “${esc(d.profile.name)}” · change</button>`}</div>`;
  }
  function setupHTML() {
    const guess = (Cloud.email() || '').split('@')[0].replace(/[._\d]+/g, ' ').trim().split(' ')[0];
    return `<div class="card"><h2>👥 Friends</h2>
      <p>Add friends and race each other for the longest fasting streak.</p>
      <label>Your name (what friends see)</label><input id="frName" maxlength="30" value="${esc(guess ? guess[0].toUpperCase() + guess.slice(1) : '')}" autocomplete="nickname">
      <p class="small muted">Friends only see your name, streaks, weekly fasting hours and whether you're fasting right now.</p>
      <button class="btn primary" id="frCreate" style="margin-top:6px">Get my friend code</button></div>`;
  }
  function signedOutHTML() {
    return `<div class="card"><h2>👥 Friends</h2><p>Add friends and race each other for the longest fasting streak.</p>
      <p class="small muted">Friends need an account so your streaks can be shared. Sign in or create one under Settings → Account, then come back here.</p>
      <button class="btn primary" id="frGoAcct">Go to Account</button></div>`;
  }

  let data = null, root = null;
  const live = () => root && root.isConnected;
  // Draws the Friends section into el (the Progress tab). Shows the last loaded list at once, then refreshes it.
  async function open(el, code) {
    root = el;
    if (code) pendingCode = String(code).toUpperCase().slice(0, 8);
    if (!Cloud.ready() || !Cloud.signedIn()) {
      root.innerHTML = signedOutHTML();
      document.getElementById('frGoAcct').onclick = () => { tab = 'settings'; settingsSec = 'account'; render(); window.scrollTo(0, 0); };
      return;
    }
    if (data && data.profile && data.profile.user_id === Cloud.userId()) draw();
    else root.innerHTML = `<div class="card"><p class="muted center" style="padding:30px 0;margin:0">Loading friends…</p></div>`;
    try { publish().catch(() => {}); const d = await loadAll(); if (root !== el || !live()) return; data = d; }
    catch (e) {
      if (root !== el || !live()) return;
      const missing = e.status === 404 || /calcount_profiles|relation|schema cache/i.test(e.message);
      root.innerHTML = `<div class="card"><h2>👥 Friends</h2><p>${missing ? 'Friends isn\'t switched on in the cloud database yet. Run <b>supabase/friends.sql</b> in Supabase → SQL Editor once, then try again.' : 'Couldn\'t load friends: ' + esc(e.message)}</p><button class="btn" id="frRetry">Try again</button></div>`;
      document.getElementById('frRetry').onclick = () => open(el);
      return;
    }
    draw();
  }
  function draw() {
    if (!data.profile) {
      root.innerHTML = setupHTML();
      document.getElementById('frCreate').onclick = e => act(e.target, async () => {
        const n = document.getElementById('frName').value.trim(); if (!n) throw new Error('Enter a name');
        await createProfile(n); data = await loadAll();
      });
      return;
    }
    root.innerHTML = sheetHTML(data);
    const $ = id => document.getElementById(id);
    root.querySelectorAll('#frMetric button').forEach(b => b.onclick = () => { metric = b.dataset.m; draw(); });
    if ($('frManage')) $('frManage').onclick = () => { manage = !manage; draw(); };
    root.querySelectorAll('[data-accept]').forEach(b => b.onclick = () => act(b, async () => { await accept(b.dataset.accept); toast('Friend added!'); data = await loadAll(); }));
    root.querySelectorAll('[data-decline]').forEach(b => b.onclick = () => act(b, async () => { await remove(b.dataset.decline); data = await loadAll(); }));
    root.querySelectorAll('[data-remove]').forEach(b => b.onclick = async () => {
      if ((await confirmDialog({ title: `Remove ${b.dataset.name}?`, body: 'You\'ll stop seeing each other\'s streaks. You can add them again with their code.', ok: 'Remove', danger: true })) !== true) return;
      act(b, async () => { await remove(b.dataset.remove); data = await loadAll(); });
    });
    $('frCode').oninput = () => { pendingCode = $('frCode').value; };
    $('frAdd').onclick = e => act(e.target, async () => {
      const c = $('frCode').value.trim().toUpperCase(); if (!c) throw new Error('Enter their friend code');
      const r = await addByCode(c); pendingCode = null;
      toast(r.status === 'accepted' ? `You and ${r.name} are now friends!` : `Request sent to ${r.name}`);
      data = await loadAll();
    });
    const invite = () => `Race me on fasting streaks in calcount! My friend code is ${data.profile.friend_code}.`;
    $('frShare').onclick = async () => {
      const url = shareLink(data.profile.friend_code);
      if (navigator.share) { try { await navigator.share({ title: 'calcount', text: invite(), url }); } catch {} }
      else copy(`${invite()} ${url}`, 'Invite link copied');
    };
    $('frCopy').onclick = () => copy(data.profile.friend_code, 'Code copied');
    if ($('frRename')) $('frRename').onclick = () => { renaming = true; draw(); $('frNewName').focus(); };
    if ($('frSaveName')) $('frSaveName').onclick = e => act(e.target, async () => {
      const n = $('frNewName').value.trim().slice(0, 30); if (!n) throw new Error('Enter a name');
      if (n !== data.profile.name) await call(`/rest/v1/calcount_profiles?user_id=eq.${me.user_id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { name: n } });
      renaming = false; data = await loadAll();
    });
  }
  async function copy(text, msg) { try { await navigator.clipboard.writeText(text); toast(msg); } catch { toast(text); } }
  async function act(btn, fn) {
    btn.disabled = true;
    try { await fn(); } catch (e) { toast(e.message); btn.disabled = false; return; }
    if (live()) draw();
  }

  return { open, publish, changed, forget: () => { me = null; saveMe(); } };
})();
