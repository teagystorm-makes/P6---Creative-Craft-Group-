/* Creative Group Scrapbook: sign-in, invite codes and saved data on Supabase.
   The page was first built for Claude's artifact storage. This file gives it the
   same small set of functions (db, assets, user, downloads), backed by Supabase. */
(function () {
  'use strict';
  var CFG = window.HUB_CONFIG || {};
  var configured = CFG.supabaseUrl && CFG.supabaseKey && !/YOUR-/.test(CFG.supabaseUrl + CFG.supabaseKey);
  var BASE = configured ? CFG.supabaseUrl.replace(/\/+$/, '') : '';
  window.HUB_BLOB = BASE + '/storage/v1/object/public/uploads/_blob/';

  var sb = configured ? window.supabase.createClient(BASE, CFG.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }) : null;
  var ME = { id: null, name: '', role: null, email: '' };
  var readyResolve;
  var ready = new Promise(function (r) { readyResolve = r; });

  /* ---------- helpers ---------- */
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function hex(n) { var a = new Uint8Array(n); crypto.getRandomValues(a); return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
  function autoId() { var c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', a = new Uint8Array(20), s = ''; crypto.getRandomValues(a); for (var i = 0; i < 20; i++) s += c[a[i] % 62]; return s; }
  function parent(path) { var i = path.lastIndexOf('/'); return i < 0 ? '' : path.slice(0, i); }
  function leaf(path) { return path.slice(path.lastIndexOf('/') + 1); }
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function freeze(o) { if (o && typeof o === 'object') { Object.freeze(o); Object.keys(o).forEach(function (k) { freeze(o[k]); }); } return o; }
  function err(e) {
    var msg = (e && (e.message || e.error_description)) || String(e || 'error');
    var x = new Error(msg);
    var c = e && e.code;
    x.code = (c === '42501' || /row-level security|permission denied|not allowed/i.test(msg)) ? 'invalid_argument'
      : (/payload too large|exceeded the maximum|quota/i.test(msg) ? 'quota_exceeded' : (c || 'unknown'));
    return x;
  }
  function stripDeletes(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return o;
    var out = {};
    Object.keys(o).forEach(function (k) { var v = o[k]; if (v && typeof v === 'object' && v.__delete__ === true) return; out[k] = stripDeletes(v); });
    return out;
  }

  /* ---------- live collections ---------- */
  var colls = {}; // coll -> {docs: Map(path -> data), subs: Set(fn), loaded, loading}
  function store(coll) { return colls[coll] || (colls[coll] = { docs: new Map(), subs: new Set(), loaded: false, loading: null }); }
  function docSnap(path, data) {
    var d = data === undefined ? undefined : freeze(clone(data));
    return { id: leaf(path), ref: { path: path }, exists: d !== undefined, metadata: { fromCache: false }, data: function () { return d; } };
  }
  function emit(coll) {
    var st = colls[coll]; if (!st || !st.loaded) return;
    st.subs.forEach(function (fn) { try { fn(); } catch (e) { console.error(e); } });
  }
  function fetchColl(coll) {
    var st = store(coll);
    if (st.loading) return st.loading;
    st.loading = sb.from('docs').select('path,data').eq('coll', coll).order('updated_at', { ascending: true }).then(function (r) {
      st.loading = null;
      if (r.error) throw err(r.error);
      st.docs = new Map(r.data.map(function (row) { return [row.path, row.data]; }));
      st.loaded = true; emit(coll);
    }, function (e) { st.loading = null; throw err(e); });
    return st.loading;
  }
  function refetchAll() { Object.keys(colls).forEach(function (c) { if (colls[c].subs.size) fetchColl(c).catch(function () {}); }); }
  function listen(coll, fn, onErr) {
    var st = store(coll); st.subs.add(fn);
    if (st.loaded) setTimeout(fn, 0); else fetchColl(coll).catch(function (e) { if (onErr) onErr(e); });
    return function () { st.subs.delete(fn); };
  }
  function applyLocal(path, data) {
    var st = colls[parent(path)]; if (!st || !st.loaded) return;
    if (data === undefined) st.docs.delete(path); else st.docs.set(path, data);
    emit(parent(path));
  }
  var channel = null, everSubscribed = false;
  function startRealtime() {
    if (channel) return;
    channel = sb.channel('hub-docs').on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, function (p) {
      if (p.eventType === 'DELETE') { var op = p.old && p.old.path; if (op) applyLocal(op, undefined); return; }
      var n = p.new; if (n && n.path) applyLocal(n.path, n.data);
    }).subscribe(function (status) {
      if (status === 'SUBSCRIBED') { if (everSubscribed) refetchAll(); everSubscribed = true; }
    });
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && ME.role) refetchAll(); });
  window.addEventListener('online', function () { if (ME.role) refetchAll(); });

  function DocRef(path) { this.path = path; this.id = leaf(path); }
  DocRef.prototype.get = function () {
    var path = this.path;
    return sb.from('docs').select('data').eq('path', path).maybeSingle().then(function (r) { if (r.error) throw err(r.error); return docSnap(path, r.data ? r.data.data : undefined); });
  };
  DocRef.prototype.set = function (data) {
    var path = this.path, clean = stripDeletes(clone(data) || {});
    return sb.from('docs').upsert({ path: path, coll: parent(path), data: clean }, { onConflict: 'path' }).select('path').then(function (r) {
      if (r.error) throw err(r.error);
      if (!r.data || !r.data.length) throw err({ code: '42501', message: 'not allowed' });
      applyLocal(path, clean);
    });
  };
  DocRef.prototype.update = function (patch) {
    var path = this.path;
    return sb.rpc('doc_update', { p_path: path, p_patch: clone(patch) || {} }).then(function (r) {
      if (r.error) throw err(r.error);
      applyLocal(path, r.data);
    });
  };
  DocRef.prototype.delete = function () {
    var path = this.path;
    return sb.from('docs').delete().eq('path', path).then(function (r) { if (r.error) throw err(r.error); applyLocal(path, undefined); });
  };
  DocRef.prototype.onSnapshot = function (cb, onErr) {
    var path = this.path, coll = parent(path);
    return listen(coll, function () { var st = colls[coll]; cb(docSnap(path, st.docs.has(path) ? st.docs.get(path) : undefined)); }, onErr);
  };

  function CollRef(path) { this.path = path; this.id = leaf(path); }
  CollRef.prototype.doc = function (id) { return new DocRef(this.path + '/' + (id || autoId())); };
  CollRef.prototype.onSnapshot = function (cb, onErr) {
    var coll = this.path;
    return listen(coll, function () {
      var st = colls[coll], docs = [];
      st.docs.forEach(function (d, p) { docs.push(docSnap(p, d)); });
      cb({ docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } });
    }, onErr);
  };
  CollRef.prototype.get = function () {
    var coll = this.path;
    return fetchColl(coll).then(function () { var docs = []; colls[coll].docs.forEach(function (d, p) { docs.push(docSnap(p, d)); }); return { docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } }; });
  };

  var db = Object.freeze({
    doc: function (p) { return new DocRef(String(p)); },
    collection: function (p) { return new CollRef(String(p)); }
  });

  var assets = Object.freeze({
    upload: function (file, opts) {
      var id = hex(16), type = (opts && opts.type) || file.type || 'application/octet-stream';
      return sb.storage.from('uploads').upload('_blob/' + id, file, { contentType: type, upsert: false, cacheControl: '31536000' }).then(function (r) {
        if (r.error) throw err(r.error);
        return { id: id, url: window.HUB_BLOB + id };
      });
    },
    url: function (id) { return window.HUB_BLOB + id; }
  });

  var profileCache = {};
  var user = Object.freeze({
    id: function () { return Promise.resolve(ME.id); },
    can: function () { return Promise.resolve(!!ME.role); },
    isOwner: function () { return Promise.resolve(ME.role === 'host'); },
    canEdit: function () { return Promise.resolve(ME.role === 'host'); },
    me: function () { return Promise.resolve({ id: ME.id, name: ME.name }); },
    roster: function () {
      return sb.rpc('host_member_list').then(function (r) { if (r.error) throw err(r.error); return r.data || []; });
    },
    profiles: function (ids) {
      return sb.from('profiles').select('id,name').in('id', ids).then(function (r) {
        if (r.error) throw err(r.error);
        r.data.forEach(function (p) { profileCache[p.id] = { id: p.id, name: p.name }; });
        var out = {}; ids.forEach(function (i) { if (profileCache[i]) out[i] = profileCache[i]; });
        return out;
      });
    }
  });

  var downloads = Object.freeze({
    save: function (o) {
      var d = o && o.data, blob = d instanceof Blob ? d : new Blob([d], { type: (o && o.type) || 'application/octet-stream' });
      var a = document.createElement('a'), u = URL.createObjectURL(blob);
      a.href = u; a.download = (o && o.filename) || 'download'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(u); }, 4000);
      return Promise.resolve();
    }
  });

  var caps = { db: db, assets: assets, user: user, downloads: downloads };
  window.claude = Object.freeze({
    use: function (name) { return ready.then(function (ok) { return ok ? (caps[name] || null) : null; }); }
  });

  /* ---------- sign-in screen ---------- */
  var css = '#gate{position:fixed;inset:0;z-index:9999;background:var(--paper,#FDFCFA);background-image:radial-gradient(circle,rgba(43,41,38,.16) 1px,transparent 1.4px);background-size:22px 22px;display:flex;align-items:center;justify-content:center;padding:20px;overflow:auto}'
    + '#gate .gbox{background:var(--panel,#fff);border:2px solid var(--ink,#2B2926);border-radius:18px;box-shadow:6px 6px 0 var(--ink,#2B2926);padding:28px 26px;width:min(420px,100%)}'
    + '#gate h1{font-family:"Caveat Brush",cursive;font-weight:400;font-size:40px;margin:0 0 4px;color:var(--ink,#2B2926)}'
    + '#gate p{margin:0 0 16px;color:var(--muted,#69635A)}'
    + '#gate label{display:block;font-weight:600;color:var(--terra,#A5513A);margin:12px 0 4px;font-size:14px}'
    + '#gate input{width:100%;padding:10px 12px;border:2px solid var(--taupe,#EAE6DC);border-radius:10px;background:var(--paper,#FDFCFA);color:var(--ink,#2B2926);font:inherit}'
    + '#gate input:focus{outline:3px solid var(--navy,#2C4A7C);outline-offset:1px}'
    + '#gate .gbtn{margin-top:18px;width:100%;padding:11px;border:0;border-radius:999px;background:var(--btn,#A5513A);color:#fff;font:600 16px/1 inherit;cursor:pointer}'
    + '#gate .gbtn[disabled]{opacity:.6;cursor:wait}'
    + '#gate .glink{background:none;border:0;color:var(--navy,#2C4A7C);text-decoration:underline;cursor:pointer;padding:0;font:inherit}'
    + '#gate .gerr{color:#B3261E;margin-top:10px;min-height:1.2em;font-size:14px}'
    + '#gate .gok{color:var(--sage,#5F7559);margin-top:10px;font-size:14px}'
    + '#gate .grow{display:flex;justify-content:space-between;gap:10px;margin-top:14px;font-size:14px;flex-wrap:wrap}'
    + '.hubm{position:fixed;inset:0;z-index:9998;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;padding:20px}'
    + '.hubm .gbox{background:var(--panel,#fff);color:var(--ink,#2B2926);border:2px solid var(--ink,#2B2926);border-radius:18px;padding:24px;width:min(520px,100%);max-height:90vh;overflow:auto}'
    + '.hubm h2{font-family:"Caveat Brush",cursive;font-weight:400;font-size:32px;margin:0 0 10px}'
    + '.hubm .mrow{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px dashed var(--taupe,#EAE6DC);gap:10px}'
    + '.hubm input{padding:8px 10px;border:2px solid var(--taupe,#EAE6DC);border-radius:10px;font:inherit;background:var(--paper,#FDFCFA);color:inherit}'
    + '.hubm .sbtn{padding:7px 14px;border-radius:999px;border:2px solid var(--ink,#2B2926);background:var(--panel,#fff);color:inherit;cursor:pointer;font:inherit;font-size:14px}';
  var styleEl = document.createElement('style'); styleEl.textContent = css; document.head.appendChild(styleEl);

  var gate = null;
  function showGate(html) {
    if (!gate) { gate = document.createElement('div'); gate.id = 'gate'; gate.setAttribute('role', 'dialog'); gate.setAttribute('aria-modal', 'true'); document.body.appendChild(gate); }
    gate.innerHTML = '<div class="gbox">' + html + '</div>';
    var f = gate.querySelector('input'); if (f) f.focus();
  }
  function hideGate() { if (gate) { gate.remove(); gate = null; } }
  function title() { return '<h1>' + esc(CFG.groupName || 'Creative Group Scrapbook') + '</h1>'; }
  function inviteFromUrl() { var m = /[?&]code=([^&#]+)/.exec(location.search); return m ? decodeURIComponent(m[1]) : (sessionStorage.getItem('hubCode') || ''); }
  (function () { var c = /[?&]code=([^&#]+)/.exec(location.search); if (c) sessionStorage.setItem('hubCode', decodeURIComponent(c[1])); })();

  function bindForm(onSubmit) {
    var form = gate.querySelector('form'), btn = form.querySelector('.gbtn'), out = gate.querySelector('.gerr');
    form.addEventListener('submit', function (e) {
      e.preventDefault(); out.textContent = ''; btn.disabled = true;
      Promise.resolve(onSubmit(form)).catch(function (x) { out.textContent = (x && x.message) || 'Something went wrong. Please try again.'; }).then(function () { btn.disabled = false; });
    });
  }
  function friendlyAuth(e) {
    var m = (e && e.message) || '';
    if (/invalid login/i.test(m)) return 'That email and password do not match. Check them, or reset your password.';
    if (/already registered|already exists/i.test(m)) return 'That email already has an account. Sign in instead.';
    if (/password should be|at least/i.test(m)) return 'Choose a password with at least 8 characters.';
    if (/email not confirmed/i.test(m)) return 'Check your email for the confirmation link first.';
    if (/rate limit|too many/i.test(m)) return 'Too many tries. Wait a few minutes and try again.';
    return m || 'Something went wrong. Please try again.';
  }

  function signInScreen(mode) {
    var create = mode === 'create';
    showGate(title() + '<p>' + (create ? 'Everyone makes their own account. Use your own email and make up a new password just for this site. It does not need to match your email password. On the next step you will enter the invite code from the host.' : 'Sign in with the email and the password you chose when you made your account.') + '</p>'
      + '<form novalidate><label for="g_email">Email</label><input id="g_email" type="email" autocomplete="email" required>'
      + '<label for="g_pw">' + (create ? 'Make up a password (at least 8 characters)' : 'Your password') + '</label><input id="g_pw" type="password" autocomplete="' + (create ? 'new-password' : 'current-password') + '" minlength="8" required>'
      + '<button class="gbtn" type="submit">' + (create ? 'Create account' : 'Sign in') + '</button><div class="gerr" role="alert"></div></form>'
      + '<div class="grow"><button class="glink" type="button" data-g="toggle">' + (create ? 'I already have an account' : 'New here? Create an account') + '</button>'
      + (create ? '' : '<button class="glink" type="button" data-g="forgot">Forgot password?</button>') + '</div>');
    gate.querySelector('[data-g=toggle]').onclick = function () { signInScreen(create ? 'signin' : 'create'); };
    var fg = gate.querySelector('[data-g=forgot]'); if (fg) fg.onclick = forgotScreen;
    bindForm(function (f) {
      var email = f.g_email.value.trim(), pw = f.g_pw.value;
      if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Enter your email address.');
      if (pw.length < 8) throw new Error('Choose a password with at least 8 characters.');
      var call = create ? sb.auth.signUp({ email: email, password: pw, options: { emailRedirectTo: location.origin + location.pathname } }) : sb.auth.signInWithPassword({ email: email, password: pw });
      return call.then(function (r) {
        if (r.error) throw new Error(friendlyAuth(r.error));
        if (r.data.session) return afterSignIn();
        if (create) showGate(title() + '<p>Almost there. Check your email for a confirmation link, then come back here and sign in.</p><button class="gbtn" type="button" onclick="location.reload()">I have confirmed it</button>');
      });
    });
  }
  function forgotScreen() {
    showGate(title() + '<p>Enter your email and we will send you a link to choose a new password.</p><form novalidate><label for="g_email">Email</label><input id="g_email" type="email" autocomplete="email" required>'
      + '<button class="gbtn" type="submit">Send reset link</button><div class="gerr" role="alert"></div></form><div class="grow"><button class="glink" type="button" data-g="back">Back to sign in</button></div>');
    gate.querySelector('[data-g=back]').onclick = function () { signInScreen('signin'); };
    bindForm(function (f) {
      return sb.auth.resetPasswordForEmail(f.g_email.value.trim(), { redirectTo: location.origin + location.pathname }).then(function (r) {
        if (r.error) throw new Error(friendlyAuth(r.error));
        gate.querySelector('.gerr').outerHTML = '<div class="gok">If that email has an account, a reset link is on its way.</div>';
      });
    });
  }
  function newPasswordScreen() {
    showGate(title() + '<p>Choose a new password.</p><form novalidate><label for="g_pw">New password</label><input id="g_pw" type="password" autocomplete="new-password" minlength="8" required>'
      + '<button class="gbtn" type="submit">Save password</button><div class="gerr" role="alert"></div></form>');
    bindForm(function (f) {
      if (f.g_pw.value.length < 8) throw new Error('Choose a password with at least 8 characters.');
      return sb.auth.updateUser({ password: f.g_pw.value }).then(function (r) { if (r.error) throw new Error(friendlyAuth(r.error)); afterSignIn(); });
    });
  }
  function joinScreen() {
    showGate(title() + '<p>Welcome! Enter the group invite code from the host. It is the same code for everyone, and it is not a password. Then add the name the group knows you by.</p>'
      + '<form novalidate><label for="g_code">Group invite code</label><input id="g_code" type="text" autocomplete="off" value="' + esc(inviteFromUrl()) + '" required>'
      + '<label for="g_name">Your name</label><input id="g_name" type="text" autocomplete="name" maxlength="80" required>'
      + '<button class="gbtn" type="submit">Join the group</button><div class="gerr" role="alert"></div></form>'
      + '<div class="grow"><button class="glink" type="button" data-g="out">Sign out</button></div>');
    if (inviteFromUrl()) gate.querySelector('#g_name').focus();
    gate.querySelector('[data-g=out]').onclick = signOut;
    bindForm(function (f) {
      var code = f.g_code.value.trim(), name = f.g_name.value.trim();
      if (!code) throw new Error('Enter the invite code.');
      if (!name) throw new Error('Enter your name.');
      return sb.rpc('join_group', { p_code: code, p_name: name }).then(function (r) {
        if (r.error) throw new Error(/wrong_code/.test(r.error.message) ? 'That invite code is not right. Check it with the host.' : 'Joining did not work. Please try again.');
        sessionStorage.removeItem('hubCode');
        afterSignIn();
      });
    });
  }
  function signOut() { sb.auth.signOut().then(function () { location.reload(); }); }

  var started = false;
  function afterSignIn() {
    return sb.auth.getUser().then(function (r) {
      var u = r.data && r.data.user; if (!u) { signInScreen(inviteFromUrl() ? 'create' : 'signin'); return; }
      ME.id = u.id; ME.email = u.email || '';
      return sb.from('profiles').select('name,role').eq('id', u.id).maybeSingle().then(function (p) {
        if (p.error) { showGate(title() + '<p>The group could not be reached. Check your connection and try again.</p><button class="gbtn" type="button" onclick="location.reload()">Try again</button>'); return; }
        if (!p.data) { joinScreen(); return; }
        ME.name = p.data.name; ME.role = p.data.role;
        hideGate();
        if (!started) { started = true; startRealtime(); addHeaderButtons(); readyResolve(true); startFeed(); }
      });
    });
  }

  /* ---------- header: group panel + sign out ---------- */
  function addHeaderButtons() {
    var go = function () {
      var tools = document.querySelector('.top .tools'); if (!tools) return setTimeout(go, 200);
      if (ME.role === 'host') {
        var g = document.createElement('button'); g.className = 'iconbtn'; g.type = 'button'; g.textContent = 'Group'; g.onclick = groupPanel; tools.appendChild(g);
      }
      var o = document.createElement('button'); o.className = 'iconbtn'; o.type = 'button'; o.textContent = 'Sign out'; o.title = 'Signed in as ' + ME.email; o.onclick = signOut; tools.appendChild(o);
    };
    go();
  }
  function groupPanel() {
    var m = document.createElement('div'); m.className = 'hubm'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true');
    m.innerHTML = '<div class="gbox"><h2>Your group</h2><p>Loading…</p></div>';
    document.body.appendChild(m);
    var close = function () { m.remove(); document.removeEventListener('keydown', onKey); };
    var onKey = function (e) { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    m.addEventListener('click', function (e) { if (e.target === m) close(); });
    Promise.all([sb.rpc('get_invite_code'), sb.from('profiles').select('id,name,role,joined_at').order('joined_at')]).then(function (rs) {
      var code = rs[0].data || '', people = rs[1].data || [];
      var link = location.origin + location.pathname + '?code=' + encodeURIComponent(code);
      m.querySelector('.gbox').innerHTML = '<h2>Your group</h2>'
        + '<p><b>Invite link</b>. Send this to someone you want to join. They create an account with their email and a password, and the code fills in for them.</p>'
        + '<div class="mrow"><input readonly style="flex:1" value="' + esc(link) + '"><button class="sbtn" data-h="copy">Copy</button></div>'
        + '<p style="margin-top:14px"><b>Invite code</b>. Change it any time; people who already joined stay in.</p>'
        + '<div class="mrow"><input id="h_code" style="flex:1" value="' + esc(code) + '"><button class="sbtn" data-h="save">Save code</button></div>'
        + '<p style="margin-top:14px"><b>Members (' + people.length + ')</b></p>'
        + people.map(function (p) { return '<div class="mrow"><span>' + esc(p.name || '(no name)') + (p.role === 'host' ? ' <small>(host)</small>' : '') + '</span>' + (p.id !== ME.id ? '<button class="sbtn" data-h="rm" data-id="' + esc(p.id) + '" data-n="' + esc(p.name) + '">Remove</button>' : '') + '</div>'; }).join('')
        + '<div style="text-align:right;margin-top:16px"><button class="sbtn" data-h="close">Close</button></div>';
      m.querySelector('[data-h=close]').onclick = close;
      m.querySelector('[data-h=copy]').onclick = function (e) { navigator.clipboard.writeText(link).then(function () { e.target.textContent = 'Copied'; }); };
      m.querySelector('[data-h=save]').onclick = function (e) {
        var v = m.querySelector('#h_code').value.trim(); if (v.length < 4) { alertLine(m, 'Use at least 4 characters.'); return; }
        sb.rpc('set_invite_code', { p_code: v }).then(function (r) { if (r.error) alertLine(m, 'That did not save.'); else { close(); groupPanel(); } });
      };
      Array.prototype.forEach.call(m.querySelectorAll('[data-h=rm]'), function (b) {
        b.onclick = function () {
          if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Remove ' + (b.dataset.n || 'them') + '?'; return; }
          sb.from('profiles').delete().eq('id', b.dataset.id).then(function (r) { if (r.error) alertLine(m, 'That did not work.'); else { close(); groupPanel(); } });
        };
      });
    });
  }
  function alertLine(m, t) { var p = m.querySelector('.galert'); if (!p) { p = document.createElement('p'); p.className = 'galert'; p.style.color = '#B3261E'; m.querySelector('.gbox').appendChild(p); } p.textContent = t; }

  /* ---------- Latest changes pane on the Board ---------- */
  var FEED = { rows: [], names: {}, el: null, open: true, ok: true };
  function ago(t) {
    var s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
    if (s < 45) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    if (s < 86400 * 7) return Math.round(s / 86400) + ' d ago';
    return new Date(t).toLocaleDateString();
  }
  var KIND = { sticky: 'a sticky note', text: 'some text', draw: 'a drawing', photo: 'a photo' };
  function q(l) { return l ? ' \u201c' + esc(l.length > 60 ? l.slice(0, 58) + '\u2026' : l) + '\u201d' : ''; }
  function sentence(r) {
    var a = r.action, k = KIND[r.kind] || 'something', L = r.label || '';
    switch (r.coll) {
      case 'board': return a === 'add' ? 'added ' + k + ' to the board' : a === 'remove' ? 'removed ' + k + ' from the board' : 'moved or edited ' + k + ' on the board';
      case 'posts': return a === 'add' ? 'posted on the community board' + q(L) : a === 'reply' ? 'replied to a post' + q(L) : a === 'cheer' ? 'cheered a post' + q(L) : a === 'remove' ? 'deleted a post' : 'edited a post' + q(L);
      case 'resources': return a === 'add' ? 'added a book to the shelf' + q(L) : a === 'remove' ? 'removed a book from the shelf' + q(L) : 'updated the book' + q(L);
      case 'recipes': return a === 'add' ? 'added a recipe' + q(L) : a === 'remove' ? 'removed a recipe' + q(L) : 'updated the recipe' + q(L);
      case 'gifts': return a === 'add' ? 'added a gift idea' + q(L) : a === 'remove' ? 'removed a gift idea' + q(L) : 'updated the gift idea' + q(L);
      case 'notes': return a === 'remove' ? 'removed a sticky note' : 'left a note for ' + esc(FEED.names[r.kind] || 'someone') + q(L);
      case 'members': return a === 'add' ? 'created their page' : a === 'remove' ? 'removed their page' : 'updated their page';
      case 'checkins': return 'updated their check-ins';
      case 'site': return 'changed the site settings';
      default: return 'made a change';
    }
  }
  function feedCss() {
    var c = '.bfeed{position:absolute;right:12px;top:12px;max-height:calc(100% - 78px);width:min(290px,42%);z-index:7;display:flex;flex-direction:column;'
      + 'background:color-mix(in srgb,var(--panel,#fff) 50%,transparent);border:2px solid color-mix(in srgb,var(--ink,#2B2926) 70%,transparent);border-radius:14px;'
      + 'box-shadow:3px 4px 0 rgba(0,0,0,.10);-webkit-backdrop-filter:blur(1.5px);backdrop-filter:blur(1.5px);color:var(--ink,#2B2926);cursor:auto;user-select:text;-webkit-user-select:text}'
      + '.bfeed header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px 6px 14px;border-bottom:1px dashed color-mix(in srgb,var(--ink,#2B2926) 35%,transparent)}'
      + '.bfeed header b{font-family:"Caveat Brush",cursive;font-weight:400;font-size:22px;line-height:1}'
      + '.bfeed .fbtn{border:0;background:color-mix(in srgb,var(--panel,#fff) 70%,transparent);border-radius:8px;padding:4px 8px;cursor:pointer;font:600 13px/1.2 inherit;color:inherit}'
      + '.bfeed .fbtn:hover{background:var(--taupe,#EAE6DC)}'
      + '.bfeed ol{list-style:none;margin:0;padding:6px 10px 10px 14px;overflow:auto;flex:1;overscroll-behavior:contain}'
      + '.bfeed li{padding:7px 0;border-bottom:1px dotted color-mix(in srgb,var(--ink,#2B2926) 25%,transparent);font-size:13.5px;line-height:1.35}'
      + '.bfeed li:last-child{border-bottom:0}.bfeed li b{color:var(--navy,#2C4A7C)}.bfeed li time{display:block;font-size:12px;color:var(--muted,#69635A);margin-top:1px}'
      + '.bfeed li.new{animation:bfeedin 1.6s ease}@keyframes bfeedin{from{background:color-mix(in srgb,var(--terra-soft,#EBD3C9) 80%,transparent)}to{background:transparent}}'
      + '.bfeed .fempty{padding:14px;font-size:13.5px;color:var(--muted,#69635A)}'
      + '.bfeed.shut{bottom:auto;width:auto}.bfeed.shut ol,.bfeed.shut .fempty{display:none}.bfeed.shut header{border-bottom:0}'
      + '@media(max-width:700px){.bfeed{top:58px;max-height:50%;width:min(260px,75%)}}';
    var st = document.createElement('style'); st.textContent = c; document.head.appendChild(st);
  }
  function renderFeed(newId) {
    if (!FEED.el) return;
    var list = FEED.el.querySelector('ol'), empty = FEED.el.querySelector('.fempty');
    empty.hidden = !!FEED.rows.length || !FEED.ok;
    if (!FEED.ok) { empty.hidden = false; empty.textContent = ME.role === 'host' ? 'To turn this on, run supabase/activity.sql in the Supabase SQL Editor.' : 'Latest changes will show here soon.'; }
    list.innerHTML = FEED.rows.map(function (r) {
      var who = r.actor === ME.id ? 'You' : (FEED.names[r.actor] || 'Someone');
      return '<li' + (r.id === newId ? ' class="new"' : '') + '><b>' + esc(who) + '</b> ' + sentence(r) + '<time datetime="' + esc(r.at) + '">' + ago(r.at) + '</time></li>';
    }).join('');
    FEED.el.querySelector('[data-f=count]').textContent = FEED.open ? 'Hide' : 'Show';
  }
  function loadNames() {
    var ids = {}; FEED.rows.forEach(function (r) { if (r.actor && !FEED.names[r.actor]) ids[r.actor] = 1; if (r.coll === 'notes' && r.kind && !FEED.names[r.kind]) ids[r.kind] = 1; });
    var l = Object.keys(ids); if (!l.length) return Promise.resolve();
    return sb.from('profiles').select('id,name').in('id', l).then(function (r) { (r.data || []).forEach(function (p) { FEED.names[p.id] = p.name; }); });
  }
  function startFeed() {
    var mount = function () {
      var vp = document.getElementById('bvp'); if (!vp) return setTimeout(mount, 200);
      feedCss();
      var saved = localStorage.getItem('hubFeedOpen'); FEED.open = saved ? saved === '1' : window.innerWidth > 700;
      var el = document.createElement('aside'); el.className = 'bfeed' + (FEED.open ? '' : ' shut'); el.setAttribute('aria-label', 'Latest changes');
      el.innerHTML = '<header><b>Latest changes</b><button type="button" class="fbtn" data-f="count" aria-expanded="' + FEED.open + '">Hide</button></header><div class="fempty">Nothing yet. Changes anyone makes will show up here.</div><ol aria-live="polite"></ol>';
      ['pointerdown', 'mousedown', 'touchstart', 'wheel', 'dblclick', 'click', 'keydown'].forEach(function (ev) { el.addEventListener(ev, function (e) { e.stopPropagation(); }, { passive: true }); });
      el.querySelector('[data-f=count]').onclick = function () {
        FEED.open = !FEED.open; el.classList.toggle('shut', !FEED.open); this.setAttribute('aria-expanded', FEED.open);
        localStorage.setItem('hubFeedOpen', FEED.open ? '1' : '0'); renderFeed();
      };
      vp.appendChild(el); FEED.el = el; renderFeed();
    };
    mount();
    sb.from('activity').select('*').order('at', { ascending: false }).limit(60).then(function (r) {
      if (r.error) { FEED.ok = false; renderFeed(); return; }
      FEED.rows = r.data; return loadNames().then(function () { renderFeed(); });
    });
    sb.channel('hub-activity').on('postgres_changes', { event: '*', schema: 'public', table: 'activity' }, function (p) {
      var n = p.new; if (!n || !n.id) return;
      FEED.rows = [n].concat(FEED.rows.filter(function (x) { return x.id !== n.id; })).slice(0, 60);
      loadNames().then(function () { renderFeed(n.id); });
    }).subscribe();
    setInterval(function () { if (document.visibilityState === 'visible') renderFeed(); }, 30000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible' || !FEED.ok) return;
      sb.from('activity').select('*').order('at', { ascending: false }).limit(60).then(function (r) { if (!r.error) { FEED.rows = r.data; loadNames().then(function () { renderFeed(); }); } });
    });
  }

  /* ---------- start ---------- */
  function start() {
    if (!sb) { showGate(title() + '<p>This site is not connected to its database yet. Add the Supabase address and key to <code>config.js</code>.</p>'); readyResolve(false); return; }
    showGate(title() + '<p>Loading…</p>');
    var recovering = /type=recovery/.test(location.hash);
    sb.auth.onAuthStateChange(function (ev) {
      if (ev === 'PASSWORD_RECOVERY') { recovering = true; setTimeout(newPasswordScreen, 0); }
    });
    sb.auth.getSession().then(function (r) {
      if (recovering) return;
      if (r.data && r.data.session) afterSignIn(); else signInScreen(inviteFromUrl() ? 'create' : 'signin');
    });
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
