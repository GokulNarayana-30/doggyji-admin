/**
 * DoggyJi Admin Portal.
 *
 * Plain script, no build step: index.html + style.css + this file are the
 * whole site (published from the doggyji-admin repo to GitHub Pages and
 * Netlify).
 *
 * Security model, in short:
 *  - Sign-in is Supabase Auth. Being signed in proves who you are, not that
 *    you are staff: the admin_users row linked to the login (auth_user_id)
 *    decides that, and its role decides what you may do.
 *  - Reads go straight to Supabase and are limited by row level security
 *    (is_admin() / admin_has()), so hiding a menu item here is convenience,
 *    not protection.
 *  - Every write goes through the admin-action edge function, which checks
 *    the permission again and writes the audit row itself.
 *  - Everything from the database is escaped with esc() before it goes into
 *    HTML: names, reasons and notes are typed by app users. Buttons carry ids
 *    in data attributes and are wired by one delegated click handler; no
 *    inline event handler is ever built from a value (see escaping_test.mjs).
 */
'use strict';

(() => {
  // ── Configuration ──────────────────────────────────────────────────────────
  // Opened from this computer (localhost) the portal talks to the STAGING
  // project, so staff features can be tried on test data; the published site
  // (GitHub Pages / Netlify) always uses production. Since 1 Oct 2026
  // production is the Mumbai project and staging the former Sydney one.
  // Staff two-factor sign-in (an authenticator app code). Built and tested,
  // but off for now (owner, 17 Oct 2026). To switch it on: set this to true,
  // set the admin-action secret REQUIRE_STAFF_MFA=true, and publish.
  const REQUIRE_STAFF_MFA = false;

  const IS_STAGING = ['localhost', '127.0.0.1'].includes(location.hostname);
  const SUPABASE_URL = IS_STAGING
    ? 'https://iythfpzwxrbvxfmutxai.supabase.co'
    : 'https://jyzyvwdwcrgbtxfqcscg.supabase.co';
  const SUPABASE_KEY = IS_STAGING
    ? 'sb_publishable_gELA10B-jQjVy_eYK2QBTQ_1OERZEOt'
    : 'sb_publishable_089uZjQk0lF9GI7Nfb9mFA_QhgM4kur';
  if (IS_STAGING) {
    document.title = `STAGING · ${document.title}`;
    document.documentElement.dataset.env = 'staging';
  }

  // An invite or password-reset link lands here with its type in the URL
  // hash. Read it before the Supabase client consumes the hash.
  const landingHash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const landingType = landingHash.get('type');
  const landingQuery = new URLSearchParams(location.search);
  const landingError = landingHash.get('error_description') || landingQuery.get('error_description');

  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    document.body.innerHTML = '<div class="state"><div class="ico">⚠️</div><h4>Could not load the admin portal</h4><p>A required script did not load. Check your connection and reload the page.</p></div>';
    return;
  }

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' },
  });

  // ── Small helpers ──────────────────────────────────────────────────────────
  const esc = (v) => String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

  const $ = (sel, root = document) => root.querySelector(sel);

  /** Only https links from the database are used as src / href. */
  const safeUrl = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : '');

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function fmtDate(v) {
    if (!v) return '—';
    const d = new Date(v);
    if (isNaN(d)) return '—';
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  }
  function fmtDateTime(v) {
    if (!v) return '—';
    const d = new Date(v);
    if (isNaN(d)) return '—';
    return `${fmtDate(d)}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function ago(v) {
    if (!v) return '—';
    const s = (Date.now() - new Date(v).getTime()) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
    return fmtDate(v);
  }
  const money = (n) => (n == null ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
  const shortId = (id) => (id ? String(id).slice(0, 8) : '—');
  const titleCase = (s) => String(s ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

  function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  function toast(message, kind = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'error' ? 7000 : 4000);
  }

  /** Friendly text for a failed read. */
  function readError(error) {
    const msg = String(error?.message || error || '');
    if (/permission|policy|42501/i.test(msg)) return 'Your role cannot see this.';
    if (/fetch|network/i.test(msg)) return 'Could not reach the server. Check your connection.';
    return 'Could not load this. Try again.';
  }

  /** Throws on a Supabase error, returns data otherwise. */
  async function q(builder) {
    const { data, error, count } = await builder;
    if (error) throw error;
    return count !== undefined && count !== null && data === null ? count : data;
  }

  // Long lists come in pages of PAGE_SIZE with Previous / Next, so every row
  // can be reached (Orders used to stop at the newest 200).
  const PAGE_SIZE = 100;

  /** Runs `builder` for one page; returns { rows, total }. */
  async function pageOf(builder, page, size = PAGE_SIZE) {
    const from = page * size;
    const { data, error, count } = await builder.range(from, from + size - 1);
    if (error) throw error;
    return { rows: data || [], total: count ?? 0 };
  }

  /**
   * One page of a queue with its tab counts. `search`, when given, narrows
   * the page and every count to what the search box matches.
   */
  async function queuePage(table, view, statuses, column = 'status', fields = '*', special = null, search = null) {
    const filter = (query, status) => {
      const q2 = search ? search(query) : query;
      if (status === 'all') return q2;
      return special ? special(q2, status) : q2.eq(column, status);
    };
    const { status, page } = state[view];
    const base = sb.from(table).select(fields, { count: 'exact' });
    const [result, totals] = await Promise.all([
      pageOf(filter(base, status).order('created_at', { ascending: false }).order('id'), page),
      Promise.all(statuses.filter(key => key !== status).map(async key =>
        [key, await countOf(table, query => filter(query, key))])),
    ]);
    return { rows: result.rows, counts: { ...Object.fromEntries(totals), [status]: result.total },
      pager: pagerHtml(view, page, result.total) };
  }

  function pagerHtml(view, page, total, size = PAGE_SIZE) {
    if (!total) return '';
    const pages = Math.max(1, Math.ceil(total / size));
    const first = page * size + 1;
    const last = Math.min(total, (page + 1) * size);
    const fmt = (n) => Number(n).toLocaleString('en-IN');
    return `<div class="pager"><span class="cell-sub">Showing ${esc(fmt(first))}–${esc(fmt(last))} of ${esc(fmt(total))}</span>
      <span class="grow"></span>
      <button class="btn btn-outline btn-sm" data-action="page" data-id="${esc(`${view}|${page - 1}`)}" ${page <= 0 ? 'disabled' : ''}>← Previous</button>
      <span class="cell-sub">Page ${esc(page + 1)} of ${esc(pages)}</span>
      <button class="btn btn-outline btn-sm" data-action="page" data-id="${esc(`${view}|${page + 1}`)}" ${page >= pages - 1 ? 'disabled' : ''}>Next →</button></div>`;
  }

  async function countOf(table, apply = (b) => b) {
    const { count, error } = await apply(sb.from(table).select('*', { count: 'exact', head: true }));
    if (error) return null;
    return count ?? 0;
  }

  const badge = (text, tone = 'slate') => `<span class="badge b-${tone}">${esc(text)}</span>`;

  /** A search box's text, safe inside a PostgREST or() filter. */
  const searchTerm = (s) => String(s || '').replace(/[,()%*\\:"]/g, ' ').trim();
  /** columns ILIKE %term% (any of them), for .or(). */
  const ilikeAny = (columns, term) => columns.map((c) => `${c}.ilike.%${term}%`).join(',');

  /** A search box for a list view, kept in state[view].q. */
  const searchBox = (view, placeholder) =>
    `<input class="input search" id="${esc(view)}Search" placeholder="${esc(placeholder)}" value="${esc(state[view].q || '')}" aria-label="${esc(placeholder)}">`;

  /** Re-renders as the person types, keeping the cursor in the box. */
  function wireSearch(view) {
    const input = document.getElementById(`${view}Search`);
    if (!input) return;
    input.addEventListener('input', debounce(() => {
      state[view].q = input.value;
      state[view].page = 0;
      renderCurrent().then(() => {
        const again = document.getElementById(`${view}Search`);
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      });
    }, 350));
  }

  /** The ids of profiles whose name, username, email or phone match. */
  async function profileIdsMatching(term) {
    if (!term) return [];
    const { data } = await sb.from('profiles').select('id')
      .or(ilikeAny(['full_name', 'username', 'email', 'phone'], term)).limit(200);
    return (data || []).map((r) => r.id);
  }

  // A Lost & Found alert drops out of the app after 14 days (lost_pets_near).
  const LOST_LIVE_MS = 14 * 24 * 3600 * 1000;
  // As admin-action's cancelRequestStale: Shopify cancels in seconds.
  const CANCEL_STALE_MS = 15 * 60 * 1000;

  const STATUS_TONE = {
    open: 'red', reviewing: 'amber', actioned: 'green', dismissed: 'slate',
    pending: 'amber', approved: 'green', rejected: 'red', verified: 'green',
    confirmed: 'blue', completed: 'green', cancelled: 'slate',
    active: 'red', fulfilled: 'green', closed: 'slate', expired: 'slate',
    contacted: 'blue', donor_declined: 'slate', unreachable: 'amber',
    accepted: 'green', declined: 'slate', found: 'green',
    suspended: 'red', disabled: 'slate',
  };
  const statusBadge = (s) => badge(titleCase(s || 'unknown'), STATUS_TONE[s] || 'slate');

  function personCell(p, id, sub) {
    const name = p?.full_name || (p?.username ? `@${p.username}` : null) ||
      (id === 'deleted-user' ? 'Deleted account' : `User ${shortId(id)}`);
    const img = safeUrl(p?.avatar_url);
    const avatar = img
      ? `<img class="avatar" src="${esc(img)}" alt="" loading="lazy">`
      : `<span class="avatar">${esc(initials(name))}</span>`;
    const line2 = sub ?? (p?.username ? `@${p.username}` : (p?.email || ''));
    return `<div class="who">${avatar}<div style="min-width:0"><div class="cell-main">${esc(name)}</div>${line2 ? `<div class="cell-sub">${esc(line2)}</div>` : ''}</div></div>`;
  }

  /** Profiles for a set of user ids, as a map. Missing ids are simply absent. */
  async function profilesFor(ids) {
    const unique = [...new Set(ids.filter((i) => i && i !== 'deleted-user'))];
    const map = {};
    for (let i = 0; i < unique.length; i += 100) {
      const { data } = await sb.from('profiles')
        .select('id, full_name, username, email, phone, avatar_url, city, created_at')
        .in('id', unique.slice(i, i + 100));
      (data || []).forEach((p) => { map[p.id] = p; });
    }
    return map;
  }

  const loadingHtml = '<div class="card skeleton"><div></div><div></div><div></div><div></div><div></div></div>';
  const emptyHtml = (icon, title, text) =>
    `<div class="state"><div class="ico">${icon}</div><h4>${esc(title)}</h4><p>${esc(text)}</p></div>`;
  const errorHtml = (error) =>
    `<div class="card"><div class="state"><div class="ico">⚠️</div><h4>${esc(readError(error))}</h4><button class="btn btn-outline" data-action="refresh">Try again</button></div></div>`;

  function tabsHtml(viewId, key, options, current, counts = {}) {
    return `<div class="tabs">${options.map(([value, label]) =>
      `<button class="tab ${value === current ? 'active' : ''}" data-action="filter" data-id="${esc(`${viewId}|${key}|${value}`)}">${esc(label)}${counts[value] != null ? `<span class="n">${esc(counts[value])}</span>` : ''}</button>`,
    ).join('')}</div>`;
  }

  function download(filename, text, type = 'application/json') {
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ── Session and permissions ────────────────────────────────────────────────
  const me = { staff: null, roleName: '', roleIds: [], perms: new Set() };
  const can = (...perms) => perms.some((p) => me.perms.has(p));

  /** Calls the admin-action edge function. Resolves with its result or throws. */
  async function act(action, targetId, extra = {}) {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) throw new Error('Your session has expired. Sign in again.');
    let res;
    try {
      res = await fetch(`${SUPABASE_URL}/functions/v1/admin-action`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          apikey: SUPABASE_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action, targetId, ...extra }),
      });
    } catch (_) {
      throw new Error('Could not reach the server. Check your connection.');
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) throw new Error(body.reason || body.error || `Failed (${res.status})`);
    return body.result;
  }

  /**
   * Records sign-in / sign-out. Through admin-action, which takes the actor
   * from the login: the audit table accepts no rows from the browser, where
   * the actor could be anyone. Never fails the sign-in or sign-out itself.
   */
  function auditClient(eventName) {
    if (!me.staff) return Promise.resolve();
    return act(eventName, 'self').catch(() => {});
  }

  // ── Auth screens ───────────────────────────────────────────────────────────
  /** Why the set-password form is showing: 'invite', 'recovery' or 'temp'. */
  let setPasswordReason = null;

  function showAuth(mode, note) {
    setPasswordReason = mode === 'set-password' ? note : null;
    $('#app').hidden = true;
    $('#authScreen').hidden = false;
    $('#signInForm').hidden = mode !== 'signin';
    $('#forgotForm').hidden = mode !== 'forgot';
    $('#mfaForm').hidden = mode !== 'mfa';
    if (mode === 'forgot') resetForgotForm();
    $('#setPasswordForm').hidden = mode !== 'set-password';
    $('#authSubtitle').textContent = {
      signin: 'Sign in with your staff account',
      forgot: 'Reset your password',
      mfa: 'Protect your staff account',
      'set-password': note === 'invite' ? 'Welcome — set your password'
        : note === 'temp' ? 'Choose your own password' : 'Set a new password',
    }[mode];
    if (mode === 'set-password') {
      $('#setPasswordNote').textContent = note === 'invite'
        ? 'You have been invited to the DoggyJi admin portal. Choose a password to finish setting up your account.'
        : note === 'temp'
          ? 'You signed in with a temporary password. Choose your own to continue; the temporary one then stops working.'
          : 'Choose a new password for your staff account.';
    }
  }

  async function enter(freshSignIn) {
    const { data: { user } } = await sb.auth.getUser();
    if (!user) { showAuth('signin'); return; }

    const { data: staff, error } = await sb.from('admin_users')
      .select('id, employee_id, full_name, email, role_id, status')
      .eq('auth_user_id', user.id)
      .maybeSingle();

    if (error || !staff) {
      await sb.auth.signOut();
      showAuth('signin');
      toast('This account does not have staff access. Ask a Super Administrator to invite you.', 'error');
      return;
    }
    if (staff.status !== 'active') {
      await sb.auth.signOut();
      showAuth('signin');
      toast(`This staff account is ${staff.status}.`, 'error');
      return;
    }

    // Signed in with a temporary password (Create account / Reset password):
    // they choose their own before anything else. The server refuses every
    // other action until then, so this is not the only guard.
    if (user.app_metadata?.must_change_password) {
      const expires = Date.parse(user.app_metadata.temp_password_expires_at || '');
      if (!Number.isNaN(expires) && expires < Date.now()) {
        await sb.auth.signOut();
        showAuth('signin');
        toast('Your temporary password has expired. Ask a Super Administrator for a new one.', 'error');
        return;
      }
      showAuth('set-password', 'temp');
      return;
    }

    if (!await requireStaffMfa()) return;

    // Every role they hold, main role first; a permission from any of them
    // counts (several roles since 6 Dec 2026, as the database checks).
    const { data: extraRoles } = await sb.from('admin_user_roles').select('role_id').eq('admin_user_id', staff.id);
    const roleIds = [...new Set([staff.role_id, ...(extraRoles || []).map((r) => r.role_id)])];
    const [{ data: perms }, { data: roles }] = await Promise.all([
      sb.from('admin_role_permissions').select('permission_id').in('role_id', roleIds),
      sb.from('admin_roles').select('id, name').in('id', roleIds),
    ]);
    me.staff = staff;
    me.roleIds = roleIds;
    me.perms = new Set((perms || []).map((p) => p.permission_id));
    me.roleName = roleIds.map((id) => (roles || []).find((r) => r.id === id)?.name || titleCase(id)).join(' + ');

    $('#meName').textContent = staff.full_name || staff.email;
    $('#meRole').textContent = me.roleName;
    $('#authScreen').hidden = true;
    $('#app').hidden = false;
    buildNav();
    if (freshSignIn) auditClient('session.signed_in');
    if (!location.hash.startsWith('#/')) location.hash = `#/${firstView()}`;
    else route();
    refreshCounts();
  }

  let mfaFactorId = null;
  async function requireStaffMfa() {
    // Off until the owner switches staff two-factor on (REQUIRE_STAFF_MFA at
    // the top of this file, and the REQUIRE_STAFF_MFA secret for admin-action).
    if (!REQUIRE_STAFF_MFA) return true;
    const { data: assurance, error: assuranceError } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (assuranceError) throw assuranceError;
    if (assurance?.currentLevel === 'aal2') return true;
    // Hide any previously loaded privileged UI before making more requests.
    me.staff = null;
    me.perms = new Set();
    showAuth('mfa');
    $('#mfaCode').value = '';
    $('#mfaQr').removeAttribute('src');
    $('#mfaSecret').textContent = '';
    $('#mfaSetup').hidden = true;
    const { data: factors, error: factorsError } = await sb.auth.mfa.listFactors();
    if (factorsError) throw factorsError;
    mfaFactorId = factors.totp.find((f) => f.status === 'verified')?.id || null;
    if (!mfaFactorId) {
      // A reload during enrollment leaves an unverified factor. Remove only
      // those abandoned factors; never remove a verified authenticator here.
      for (const factor of factors.all.filter((f) => f.factor_type === 'totp' && f.status === 'unverified')) {
        const { error } = await sb.auth.mfa.unenroll({ factorId: factor.id });
        if (error) throw error;
      }
      const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Doggy Ji staff' });
      if (error) throw error;
      mfaFactorId = data.id;
      // Supabase supplies an SVG; render in an img, never inject SVG as HTML.
      $('#mfaQr').src = data.totp.qr_code.startsWith('data:image/')
        ? data.totp.qr_code : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data.totp.qr_code)}`;
      $('#mfaSecret').textContent = data.totp.secret;
      $('#mfaSetup').hidden = false;
      $('#mfaNote').textContent = 'Add Doggy Ji to your authenticator app, then enter its six-digit code.';
    } else {
      $('#mfaNote').textContent = 'Enter the six-digit code from your authenticator app.';
    }
    $('#mfaCode').focus();
    return false;
  }

  $('#mfaForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter || $('#mfaForm button[type=submit]');
    const code = $('#mfaCode').value.trim();
    if (!mfaFactorId || !/^[0-9]{6}$/.test(code)) return;
    button.disabled = true;
    try {
      const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: mfaFactorId, code });
      if (error) throw error;
      $('#mfaCode').value = '';
      $('#mfaSecret').textContent = '';
      $('#mfaQr').removeAttribute('src');
      await enter(true);
    } catch (error) {
      toast(error.message || 'Could not verify the code. Try again.', 'error');
    } finally {
      button.disabled = false;
    }
  });
  $('#mfaSignOut').addEventListener('click', () => signOut());

  $('#signInForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.submitter || $('#signInForm button[type=submit]');
    btn.disabled = true;
    try {
      const { error } = await sb.auth.signInWithPassword({
        email: $('#signInEmail').value.trim().toLowerCase(),
        password: $('#signInPassword').value,
      });
      if (error) {
        // Not distinguishing "no such account" from "wrong password": that
        // difference would tell an attacker which emails are staff.
        toast(/banned/i.test(error.message) ? 'This account is suspended.' : 'Incorrect email or password.', 'error');
        return;
      }
      $('#signInPassword').value = '';
      await enter(true);
    } catch (_) {
      toast('Could not sign in. Check your connection and try again.', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Forgot password, by code. The project's "Reset password" email carries a
  // 6-digit code ({{ .Token }}), the same email the mobile app uses, so there is
  // no link to follow: step 1 sends the code, step 2 checks it (which signs the
  // person in for recovery) and opens the set-password form.
  let forgotCodeSent = false;

  function resetForgotForm() {
    forgotCodeSent = false;
    $('#forgotEmail').readOnly = false;
    $('#forgotCodeField').hidden = true;
    $('#forgotCode').value = '';
    $('#forgotCode').required = false;
    $('#forgotSubmit').textContent = 'Send code';
    $('#forgotNote').textContent = 'Enter your staff email. If it belongs to an account, we email you a 6-digit code to set a new password.';
  }

  $('#forgotForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.submitter || $('#forgotSubmit');
    const email = $('#forgotEmail').value.trim().toLowerCase();
    btn.disabled = true;
    try {
      if (!forgotCodeSent) {
        const { error } = await sb.auth.resetPasswordForEmail(email);
        if (error && /rate|seconds/i.test(error.message)) {
          toast('Too many requests. Wait a minute and try again.', 'warning');
          return;
        }
        // Same answer whether or not the email has an account.
        forgotCodeSent = true;
        $('#forgotEmail').readOnly = true;
        $('#forgotCodeField').hidden = false;
        $('#forgotCode').required = true;
        $('#forgotSubmit').textContent = 'Verify code';
        $('#forgotNote').textContent = `If ${email} belongs to an account, a 6-digit code is on its way.`;
        $('#forgotCode').focus();
        return;
      }
      const token = $('#forgotCode').value.trim();
      if (!/^[0-9]{6}$/.test(token)) { toast('Enter the 6-digit code from the email.', 'warning'); return; }
      const { error } = await sb.auth.verifyOtp({ email, token, type: 'recovery' });
      if (error) {
        toast(/rate|seconds/i.test(error.message)
          ? 'Too many tries. Wait a minute and try again.'
          : 'That code is wrong or has expired.', 'error');
        return;
      }
      showAuth('set-password', 'recovery');
    } catch (_) {
      toast('Could not reach the server. Check your connection and try again.', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('#setPasswordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const a = $('#newPassword').value;
    const b = $('#newPassword2').value;
    if (a.length < 10) { toast('Use at least 10 characters.', 'warning'); return; }
    if (a !== b) { toast('The two passwords do not match.', 'warning'); return; }
    const btn = e.submitter || $('#setPasswordForm button[type=submit]');
    btn.disabled = true;
    let error = null;
    if (setPasswordReason === 'temp') {
      // Through the server, which sets the password and clears the
      // temporary-password flag together; then a fresh session carries it.
      try {
        await act('self.set_password', 'self', { password: a });
        await sb.auth.refreshSession();
      } catch (e) {
        error = e;
      }
    } else {
      ({ error } = await sb.auth.updateUser({ password: a }));
    }
    btn.disabled = false;
    if (error) { toast(error.message || 'Could not save the password.', 'error'); return; }
    $('#newPassword').value = '';
    $('#newPassword2').value = '';
    history.replaceState(null, '', location.pathname);
    toast('Password saved.', 'success');
    await enter(true);
  });

  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') {
      me.staff = null; me.perms = new Set();
      $('#mfaSecret').textContent = '';
      $('#mfaQr').removeAttribute('src');
      showAuth('signin');
    }
    if (event === 'PASSWORD_RECOVERY') showAuth('set-password', 'recovery');
  });

  async function signOut() {
    // Before signing out: the record needs this session.
    await auditClient('session.signed_out');
    await sb.auth.signOut().catch(() => {});
    me.staff = null;
    me.perms = new Set();
    closeModal();
    history.replaceState(null, '', location.pathname);
    showAuth('signin');
  }

  // ── Modal ──────────────────────────────────────────────────────────────────
  let modalHandlers = {};
  let modalOpener = null;

  function openModal({ title, subtitle = '', body, foot = '', wide = false, handlers = {} }) {
    if (!$('#modalRoot').firstElementChild) modalOpener = document.activeElement;
    modalHandlers = handlers;
    $('#modalRoot').innerHTML = `
      <div class="modal-backdrop" data-backdrop>
        <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="portalModalTitle" tabindex="-1">
          <div class="modal-head">
            <div><h2 id="portalModalTitle">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>
            <button class="icon-btn close" data-action="close-modal" aria-label="Close">✕</button>
          </div>
          <div class="modal-body">${body}</div>
          ${foot ? `<div class="modal-foot">${foot}</div>` : ''}
        </div>
      </div>`;
    const first = $('#modalRoot .modal-body input, #modalRoot .modal-body select, #modalRoot .modal-body textarea');
    (first || $('#modalRoot .modal')).focus();
    return $('#modalRoot .modal');
  }

  function closeModal() {
    $('#modalRoot').innerHTML = '';
    if (modalOpener?.isConnected) modalOpener.focus();
    modalOpener = null;
    modalHandlers = {};
    stopSupportPoll();
  }

  $('#modalRoot').addEventListener('mousedown', (e) => {
    if (e.target.matches('[data-backdrop]')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    const modal = $('#modalRoot .modal');
    if (modal && e.key === 'Tab') {
      const controls = [...modal.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')]
        .filter(el => !el.disabled && el.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      if (!first || !modal.contains(document.activeElement) ||
          (e.shiftKey && [modal, first].includes(document.activeElement)) ||
          (!e.shiftKey && document.activeElement === last)) {
        e.preventDefault();
        ((e.shiftKey ? last : first) || modal).focus();
      }
    }
    if (e.key === 'Escape' && $('#modalRoot').innerHTML) closeModal();
  });

  /**
   * Asks for confirmation, optionally with a text field. Resolves with the
   * text ('' when there is no field) or null when cancelled.
   */
  function confirmBox({ title, message, confirmLabel = 'Confirm', tone = 'primary', field = null }) {
    return new Promise((resolve) => {
      // The window this was asked from (an order, a report, a request). Cancel
      // brings it back; it used to close it too, and staff lost their place.
      const root = $('#modalRoot');
      const parent = root.firstElementChild
        ? { node: root.firstElementChild, handlers: modalHandlers, opener: modalOpener } : null;
      let done = false;
      let observer = null;
      const restoreParent = () => {
        root.replaceChildren(parent.node);
        modalHandlers = parent.handlers;
        modalOpener = parent.opener;
        (root.querySelector('.modal') || root).focus();
      };
      const finish = (v) => {
        if (done) return;
        done = true;
        observer?.disconnect();
        if (v == null && parent) restoreParent(); else closeModal();
        resolve(v);
      };
      openModal({
        title,
        body: `<p style="margin-bottom:${field ? 14 : 0}px">${esc(message)}</p>${field ? `
          <div class="field"><label for="confirmField">${esc(field.label)}${field.required ? ' *' : ''}</label>
          <textarea class="textarea" id="confirmField" placeholder="${esc(field.placeholder || '')}">${esc(field.value || '')}</textarea></div>` : ''}`,
        foot: `<button class="btn btn-ghost" data-action="m" data-id="cancel">Cancel</button>
               <button class="btn btn-${tone}" data-action="m" data-id="ok">${esc(confirmLabel)}</button>`,
        handlers: {
          cancel: () => finish(null),
          ok: () => {
            const v = field ? $('#confirmField').value.trim() : '';
            if (field?.required && !v) { toast(`${field.label} is required.`, 'warning'); return; }
            finish(v);
          },
        },
      });
      // Closed with ✕, Escape or a click outside: the same as Cancel.
      observer = new MutationObserver(() => {
        if (!root.firstElementChild && !done) {
          done = true;
          observer.disconnect();
          if (parent) restoreParent();
          resolve(null);
        }
      });
      observer.observe(root, { childList: true });
    });
  }

  /** Runs fn with the button disabled, toasting a thrown error. */
  async function busy(btn, fn) {
    if (btn) btn.disabled = true;
    try {
      return await fn();
    } catch (e) {
      toast(e.message || 'Something went wrong.', 'error');
      return undefined;
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  // ── Views registry and router ──────────────────────────────────────────────
  const state = {
    reports: { page: 0, status: 'open' },
    users: { filter: 'all', q: '', page: 0 },
    providers: { page: 0, status: 'pending' },
    bookings: { page: 0, status: 'all', q: '' },
    directory: { page: 0, kind: 'blood_banks', status: 'pending', q: '' },
    stores: { page: 0, status: 'shown', q: '' },
    blood: { page: 0, tab: 'requests', status: 'active', q: '' },
    lost: { page: 0, status: 'open' },
    content: { tab: 'reviews', q: '', page: 0 },
    announce: { page: 0, finished: false },
    promote: { page: 0 },
    cities: { service: 'all' },
    birthdays: { tab: '7' },
    orders: { q: '', source: 'all', page: 0, size: 100, range: 'all', from: '', to: '', status: '', sort: 'new' },
    support: { status: 'open', q: '', sort: 'new', page: 0 },
    audit: { result: 'all', q: '', from: '', to: '', page: 0 },
  };

  const VIEWS = [
    { id: 'dashboard', label: 'Dashboard', icon: '📊', section: 'Overview', perms: ['dashboard.view'],
      title: 'Dashboard', subtitle: 'What needs attention across the app' },
    { id: 'reports', label: 'User reports', icon: '🚩', section: 'Trust & safety', perms: ['reports.view', 'reports.manage'],
      title: 'User reports', subtitle: 'Reports filed from chats, profiles and Pet Match',
      count: () => countOf('user_reports', (b) => b.eq('status', 'open')) },
    { id: 'users', label: 'Users', icon: '👤', section: 'Trust & safety', perms: ['users.view', 'users.manage'],
      title: 'Users', subtitle: 'App accounts, their pets and their history' },
    { id: 'lost', label: 'Lost pets', icon: '🔎', section: 'Trust & safety', perms: ['reports.view', 'reports.manage'],
      title: 'Lost pets', subtitle: 'Lost & Found alerts published in each city',
      count: () => countOf('lost_pet_alerts', (b) => b.eq('status', 'open').gt('created_at', new Date(Date.now() - LOST_LIVE_MS).toISOString())), soft: true },
    { id: 'content', label: 'Content review', icon: '🧹', section: 'Trust & safety', perms: ['reports.view', 'reports.manage'],
      title: 'Content review', subtitle: 'Reviews, Pet Moments, Pet Match pets and donor listings: remove one item without suspending the account' },
    { id: 'providers', label: 'Service providers', icon: '🛡️', section: 'Services', perms: ['providers.view'],
      title: 'Service providers', subtitle: 'Applications, KYC documents and verification',
      count: () => countOf('service_providers', (b) => b.eq('verification_status', 'pending')) },
    { id: 'bookings', label: 'Bookings', icon: '📅', section: 'Services', perms: ['bookings.view', 'bookings.manage'],
      title: 'Bookings', subtitle: 'Service bookings made in the app',
      count: () => countOf('service_bookings', (b) => b.eq('status', 'pending')), soft: true },
    { id: 'directory', label: 'Clinics & blood banks', icon: '🏥', section: 'Services', perms: ['clinics.view', 'clinics.approve'],
      title: 'Clinics & blood banks', subtitle: 'Listings submitted by users, waiting for review',
      count: async () => {
        const [a, b] = await Promise.all([
          countOf('vet_clinics', (x) => x.eq('verification_status', 'pending')),
          countOf('blood_banks', (x) => x.eq('verification_status', 'pending')),
        ]);
        return (a ?? 0) + (b ?? 0);
      } },
    { id: 'stores', label: 'Stores', icon: '🏪', section: 'Services', perms: ['stores.manage'],
      title: 'Stores', subtitle: 'Shops that sell Doggy Ji products, shown in the app’s Store Finder' },
    { id: 'cities', label: 'City requests', icon: '📍', section: 'Services', perms: ['clinics.view', 'clinics.approve', 'notifications.send', 'stores.manage'],
      title: 'City requests', subtitle: 'Where people tapped “Tell me when” for stores, blood banks and pet care',
      count: () => countOf('service_interest', (b) => b.is('notified_at', null)), soft: true },
    { id: 'blood', label: 'Blood SOS', icon: '🩸', section: 'Emergency', perms: ['blood.view', 'blood.manage', 'blood.contact'],
      title: 'Blood SOS', subtitle: 'Emergency requests, donor responses and call requests',
      count: async () => {
        const [reqs, calls] = await Promise.all([
          countOf('blood_requests', (b) => b.eq('status', 'active').gt('expires_at', new Date().toISOString())),
          can('blood.contact', 'blood.manage') ? countOf('donor_contact_escalations', (b) => b.eq('status', 'open')) : 0,
        ]);
        return (reqs ?? 0) + (calls ?? 0);
      } },
    { id: 'support', label: 'Support', icon: '💬', section: 'Doggy Ji chat', perms: ['support.manage'],
      title: 'Support', subtitle: 'Customers writing to Doggy Ji from the app',
      count: () => countOf('support_threads', (b) => b.eq('status', 'open')) },
    { id: 'faq', label: 'Help answers', icon: '❓', section: 'Doggy Ji chat', perms: ['support.manage'],
      title: 'Help answers', subtitle: 'The App help questions customers see in the Doggy Ji chat' },
    { id: 'promote', label: 'Promotions', icon: '🏷️', section: 'Doggy Ji chat', perms: ['notifications.send'],
      title: 'Promotions', subtitle: 'Offers and products, posted in everyone’s Doggy Ji chat' },
    { id: 'banners', label: 'Home banners', icon: '🖼️', section: 'Content', perms: ['banners.manage'],
      title: 'Home banners', subtitle: 'The carousel at the top of the app’s home screen' },
    { id: 'popups', label: 'Pop-ups', icon: '🪧', section: 'Content', perms: ['banners.manage'],
      title: 'Pop-ups', subtitle: 'A sale or event picture shown once when the app opens' },
    { id: 'announce', label: 'Notifications', icon: '📣', section: 'Content', perms: ['notifications.send'],
      title: 'Notifications', subtitle: 'Send an announcement: a push notification plus a message in the app’s inbox' },
    { id: 'birthdays', label: 'Pet birthdays', icon: '🎂', section: 'Content', perms: ['notifications.send'],
      title: 'Pet birthdays', subtitle: 'Pets with a birthday coming up: send their owners a birthday discount code',
      // Pets in the next 7 days who can still get an offer.
      count: async () => (await q(sb.rpc('portal_upcoming_birthdays', { p_days: 7 })))
        .filter((r) => !r.offer_code && !r.suspended && r.offers_on).length,
      soft: true },
    { id: 'orders', label: 'Orders', icon: '📦', section: 'Content', perms: ['orders.view', 'orders.manage'],
      title: 'Orders', subtitle: 'Shop orders synced from Shopify (read-only here)' },
    { id: 'staff', label: 'Staff & roles', icon: '👥', section: 'Administration', perms: ['employees.view', 'employees.manage'],
      title: 'Staff & roles', subtitle: 'Who can use this portal, and what each role may do' },
    { id: 'appupdates', label: 'App updates', icon: '⬆️', section: 'Administration', perms: ['app_updates.manage'],
      title: 'App updates', subtitle: 'Which app versions are asked to update, and which must' },
    { id: 'audit', label: 'Audit log', icon: '📜', section: 'Administration', perms: ['audit.view'],
      title: 'Audit log', subtitle: 'Every staff action, recorded server-side and append-only' },
  ];

  const allowed = (v) => v.perms.some((p) => me.perms.has(p));
  const firstView = () => (VIEWS.find(allowed) || VIEWS[0]).id;

  function buildNav() {
    let html = '';
    let section = '';
    for (const v of VIEWS.filter(allowed)) {
      if (v.section !== section) {
        section = v.section;
        html += `<div class="nav-section">${esc(section)}</div>`;
      }
      html += `<a class="nav-link" href="#/${v.id}" data-view="${v.id}"><span class="ico">${v.icon}</span><span>${esc(v.label)}</span><span class="nav-count ${v.soft ? 'soft' : ''}" id="count-${v.id}" hidden></span></a>`;
    }
    $('#nav').innerHTML = html || '<p class="note" style="padding:12px">Your role has no sections yet.</p>';
  }

  async function refreshCounts() {
    await Promise.all(VIEWS.filter((v) => v.count && allowed(v)).map(async (v) => {
      const n = await v.count().catch(() => null);
      const el = document.getElementById(`count-${v.id}`);
      if (!el) return;
      el.hidden = !n;
      el.textContent = n ?? '';
    }));
  }

  let currentView = null;
  let renderToken = 0;

  async function route() {
    if (!me.staff) return;
    const id = (location.hash.match(/^#\/([\w-]+)/) || [])[1];
    let view = VIEWS.find((v) => v.id === id);
    if (!view || !allowed(view)) {
      location.replace(`#/${firstView()}`);
      return;
    }
    const queue = new URLSearchParams(location.hash.split('?')[1]).get('queue');
    if (queue === 'refunds' && id === 'orders') Object.assign(state.orders, { status: 'refund_due', source: 'all', range: 'all', q: '', page: 0 });
    if (queue === 'cancels' && id === 'orders') Object.assign(state.orders, { status: 'cancel_pending', source: 'all', range: 'all', q: '', page: 0 });
    if (queue === 'calls' && id === 'blood') Object.assign(state.blood, { tab: 'calls', status: 'open', page: 0 });
    if (queue === 'sos' && id === 'blood') Object.assign(state.blood, { tab: 'requests', status: 'active', page: 0 });
    if (queue === 'pending' && ['bookings','providers'].includes(id)) Object.assign(state[id], { status: 'pending', page: 0 });
    if (['docs', 'approved'].includes(queue) && id === 'providers') Object.assign(state.providers, { status: queue, page: 0 });
    if (['confirmed', 'completed', 'cancelled'].includes(queue) && id === 'bookings') Object.assign(state.bookings, { status: queue, page: 0 });
    if (queue === 'open' && id === 'reports') Object.assign(state.reports, {status: 'open', page: 0});
    currentView = view;
    document.body.classList.remove('nav-open');
    document.querySelectorAll('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.view === view.id));
    $('#pageTitle').textContent = view.title;
    $('#pageSubtitle').textContent = view.subtitle;
    document.title = `${view.title} · DoggyJi Admin`;
    await renderCurrent();
  }

  let renderedView = null;

  async function renderCurrent() {
    if (!currentView) return;
    const token = ++renderToken;
    const root = $('#view');
    // Refreshing the same page (after an action, a filter or a search) keeps
    // what is on screen, dimmed, and the scroll position. It used to swap in
    // the loading skeleton, which jumped the page back to the top.
    const again = renderedView === currentView.id && root.firstElementChild;
    const scrollY = again ? window.scrollY : 0;
    if (again) { root.classList.add('is-refreshing'); root.setAttribute('aria-busy', 'true'); } else root.innerHTML = loadingHtml;
    try {
      const html = await RENDER[currentView.id]();
      if (token !== renderToken) return; // a newer render started meanwhile
      root.innerHTML = html;
      renderedView = currentView.id;
      AFTER[currentView.id]?.();
      if (again) window.scrollTo(0, scrollY);
    } catch (e) {
      console.error(e);
      if (token === renderToken) { root.innerHTML = errorHtml(e); renderedView = null; }
    } finally {
      if (token === renderToken) { root.classList.remove('is-refreshing'); root.removeAttribute('aria-busy'); }
    }
  }

  window.addEventListener('hashchange', route);
  setInterval(() => { if (me.staff && !document.hidden) refreshCounts(); }, 60000);

  // ── Global click delegation ────────────────────────────────────────────────
  const ACTIONS = {
    'toggle-password': (id, el) => {
      const input = document.getElementById(id);
      input.type = input.type === 'password' ? 'text' : 'password';
      el.textContent = input.type === 'password' ? 'Show' : 'Hide';
    },
    'show-auth': (mode) => showAuth(mode),
    'open-nav': () => document.body.classList.add('nav-open'),
    'close-nav': () => document.body.classList.remove('nav-open'),
    refresh: () => { renderCurrent(); refreshCounts(); },
    'toggle-theme': () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('doggyji_admin_theme', next); } catch (_) {}
      themeIcon();
      if (currentView?.id === 'dashboard') renderCurrent();
    },
    'sign-out': () => signOut(),
    'close-modal': () => closeModal(),
    m: (id, el) => modalHandlers[id]?.(el),
    filter: (id) => {
      const [view, key, value] = id.split('|');
      state[view][key] = value;
      if ('page' in state[view]) state[view].page = 0;
      if (view === 'directory' && key === 'kind') state.directory.status = 'pending';
    if (view === 'blood' && key === 'tab') state.blood.q = '';
    if (view === 'content' && key === 'tab') state.content.q = '';
      if (view === 'blood' && key === 'tab') state.blood.status = value === 'requests' ? 'active' : 'open';
      renderCurrent();
    },
    page: (id) => {
      const [view, n] = id.split('|');
      state[view].page = Math.max(0, Number(n) || 0);
      renderCurrent().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    },
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const fn = ACTIONS[el.dataset.action];
    if (!fn) return;
    e.preventDefault();
    fn(el.dataset.id, el, e);
  });

  function themeIcon() {
    $('#themeBtn').textContent = document.documentElement.dataset.theme === 'dark' ? '☀️' : '🌙';
  }

  const RENDER = {};
  const AFTER = {};

  // ════════════════════════════════════════════════════════════════════════════
  // Dashboard
  // ════════════════════════════════════════════════════════════════════════════
  let activityChart = null;

  /**
   * Providers already decided on (approved, or turned down) who have a
   * document waiting, such as a police certificate sent later from their
   * dashboard. Applications still pending are counted as such, not here.
   * Null when it can't be read.
   */
  async function providersWithWaitingDocs() {
    const { data, error } = await sb.from('provider_documents').select('provider_id').eq('status', 'pending').limit(1000);
    if (error) return null;
    const ids = [...new Set((data || []).map((d) => d.provider_id))];
    if (!ids.length) return [];
    const { data: decided, error: e2 } = await sb.from('service_providers').select('id')
      .in('id', ids).neq('verification_status', 'pending');
    return e2 ? null : (decided || []).map((p) => p.id);
  }

  RENDER.dashboard = async () => {
    const now = new Date().toISOString();
    const week = new Date(Date.now() - 7 * 864e5).toISOString();
    const jobs = {};
    if (can('reports.view', 'reports.manage')) jobs.reports = countOf('user_reports', (b) => b.eq('status', 'open'));
    if (can('providers.view')) jobs.providers = countOf('service_providers', (b) => b.eq('verification_status', 'pending'));
    if (can('providers.documents.view')) jobs.docs = providersWithWaitingDocs().then((ids) => (ids == null ? null : ids.length));
    if (can('providers.view')) {
      jobs.newProviders = countOf('service_providers', (b) => b.eq('verification_status', 'approved').gte('reviewed_at', week));
    }
    if (can('reports.view', 'reports.manage')) {
      jobs.bookingReports = countOf('user_reports', (b) => b.eq('status', 'open').not('booking_id', 'is', null));
      jobs.lost = countOf('lost_pet_alerts', (b) => b.eq('status', 'open')
        .gte('created_at', new Date(Date.now() - LOST_LIVE_MS).toISOString()));
    }
    if (can('clinics.view', 'clinics.approve', 'notifications.send', 'stores.manage')) {
      jobs.cities = countOf('service_interest', (b) => b.is('notified_at', null));
    }
    if (can('notifications.send')) {
      // Real birthdays in the next 7 days that can still get an offer.
      jobs.birthdays = sb.rpc('portal_upcoming_birthdays', { p_days: 7 })
        .then(({ data, error }) => (error ? null : (data || []).filter((r) => !birthdayBlock(r)).length));
    }
    if (can('clinics.view', 'clinics.approve')) {
      jobs.clinics = countOf('vet_clinics', (b) => b.eq('verification_status', 'pending'));
      jobs.banks = countOf('blood_banks', (b) => b.eq('verification_status', 'pending'));
    }
    if (can('blood.view', 'blood.manage', 'blood.contact')) {
      jobs.sos = countOf('blood_requests', (b) => b.eq('status', 'active').gt('expires_at', now));
    }
    if (can('blood.contact', 'blood.manage')) jobs.calls = countOf('donor_contact_escalations', (b) => b.eq('status', 'open'));
    if (can('bookings.view', 'bookings.manage')) {
      jobs.bookings = countOf('service_bookings', (b) => b.eq('status', 'pending'));
      // Pet Services, last 7 days.
      jobs.booked = countOf('service_bookings', (b) => b.gte('created_at', week));
      jobs.done = countOf('service_bookings', (b) => b.eq('status', 'completed').gte('updated_at', week));
      jobs.cancelled = countOf('service_bookings', (b) => b.eq('status', 'cancelled').gte('updated_at', week));
      jobs.providerCancels = countOf('service_bookings', (b) => b.eq('cancel_reason', 'provider_cancelled').gte('updated_at', week));
    }
    if (can('users.view', 'users.manage')) {
      jobs.users = countOf('profiles');
      jobs.newUsers = countOf('profiles', (b) => b.gte('created_at', week));
    }
    if (can('orders.view', 'orders.manage')) {
      jobs.orders = countOf('orders', (b) => b.gte('placed_at', week));
      // Sales in rupees: what the Orders page adds up, not cancelled.
      jobs.sales = sb.rpc('portal_order_summary', { p_from: week })
        .then(({ data, error }) => (error ? null : Number(data?.[0]?.value ?? 0)));
      jobs.refunds = countOf('orders', (b) => b.eq('cancel_refund_due', true));
      // A cancellation Shopify hasn't confirmed in 15 minutes is stuck: the
      // customer can't ask again until staff check it with Shopify.
      jobs.stuckCancels = countOf('orders', (b) => b.not('cancel_requested_at', 'is', null).eq('status', 'placed')
        .lt('cancel_requested_at', new Date(Date.now() - CANCEL_STALE_MS).toISOString()));
    }
    if (can('support.manage')) {
      jobs.support = countOf('support_threads', (b) => b.eq('status', 'open'));
      // How long the longest-waiting customer has waited: '' none, null unknown.
      jobs.supportOldest = (async () => {
        const { data, error } = await sb.from('support_threads').select('last_message_at')
          .eq('status', 'open').order('last_message_at', { ascending: true }).limit(1);
        return error ? null : (data?.[0]?.last_message_at ?? '');
      })();
    }

    const keys = Object.keys(jobs);
    const values = await Promise.all(Object.values(jobs));
    const n = Object.fromEntries(keys.map((k, i) => [k, values[i]]));
    const show = (k) => k in n;
    const num = (k) => (n[k] == null ? '—' : n[k]);

    const metric = (k, label, icon, href, sub, tone) => (show(k)
      ? `<a class="metric ${n[k] > 0 && tone ? tone : ''}" href="#/${href}"><span class="metric-label">${icon} ${esc(label)}</span><span class="metric-value">${esc(num(k))}</span><span class="metric-sub">${esc(sub)}</span></a>`
      : '');

    const listings = show('clinics') ? (n.clinics == null || n.banks == null ? null : n.clinics + n.banks) : null;
    const metrics = [
      metric('sos', 'Active SOS', '🩸', 'blood?queue=sos', 'Open, not expired', 'alert'),
      metric('calls', 'Call requests', '📞', 'blood?queue=calls', 'Waiting for the team', 'alert'),
      metric('reports', 'Open reports', '🚩', 'reports?queue=open', 'Not reviewed yet', 'warn'),
      metric('providers', 'Pending providers', '🛡️', 'providers?queue=pending', 'Awaiting verification', 'warn'),
      metric('docs', 'Documents to check', '📄', 'providers?queue=docs', 'From approved providers', 'warn'),
      show('clinics') ? `<a class="metric ${listings > 0 ? 'warn' : ''}" href="#/directory"><span class="metric-label">🏥 Pending listings</span><span class="metric-value">${esc(listings ?? '—')}</span><span class="metric-sub">Clinics and blood banks</span></a>` : '',
      metric('support', 'Awaiting our reply', '💬', 'support', n.supportOldest ? `Longest wait: ${ago(n.supportOldest).replace(' ago', '')}` : 'Customers writing to Doggy Ji', 'alert'),
      metric('bookings', 'Pending bookings', '📅', 'bookings?queue=pending', 'Not confirmed yet', ''),
      metric('users', 'Users', '👤', 'users', show('newUsers') ? `+${num('newUsers')} in the last 7 days` : '', ''),
      metric('orders', 'Orders (7 days)', '📦', 'orders', 'From Shopify', ''),
      show('sales') ? `<a class="metric" href="#/orders"><span class="metric-label">💰 Sales (7 days)</span><span class="metric-value">${esc(n.sales == null ? '—' : money(n.sales))}</span><span class="metric-sub">Orders not cancelled</span></a>` : '',
      metric('lost', 'Lost pets', '🔎', 'lost', 'Owners still searching', ''),
      metric('birthdays', 'Birthdays this week', '🎂', 'birthdays', 'Can still get an offer', ''),
      metric('cities', 'City requests', '📍', 'cities', 'People waiting to hear', ''),
    ].join('');

    const attention = [
      ['sos', '🩸', 'Active blood SOS requests', 'blood?queue=sos'],
      ['calls', '📞', 'Donor call requests to handle', 'blood?queue=calls'],
      ['reports', '🚩', 'User reports to review', 'reports?queue=open'],
      ['providers', '🛡️', 'Provider applications to verify', 'providers?queue=pending'],
      ['docs', '📄', 'Providers with a document to check (such as a police certificate)', 'providers?queue=docs'],
      ['bookingReports', '📅', 'Reports about a booking', 'reports?queue=open'],
      ['support', '💬', 'Customers waiting for a support reply', 'support'],
      ['refunds', '💸', 'Orders cancelled in the app, waiting for a refund', 'orders?queue=refunds'],
      ['stuckCancels', '⏳', 'Cancellations Shopify hasn\'t confirmed: check them with Shopify', 'orders?queue=cancels'],
      ['birthdays', '🎂', 'Pet birthdays this week without an offer', 'birthdays'],
      ['cities', '📍', 'People waiting to hear when a service reaches their city', 'cities'],
      ['lost', '🔎', 'Lost pets still being searched for', 'lost'],
    ].filter(([k]) => n[k] > 0);
    if (listings > 0) attention.push(['listings', '🏥', 'Clinic / blood bank listings to review', 'directory']);

    // A count that could not be read is not zero: say so instead of an all-clear.
    const CHECKED = { sos: 'blood SOS', calls: 'call requests', reports: 'reports', providers: 'providers', docs: 'provider documents', bookingReports: 'booking reports', clinics: 'clinic listings', banks: 'blood bank listings', support: 'support', refunds: 'refunds due', stuckCancels: 'unconfirmed cancellations', birthdays: 'pet birthdays', cities: 'city requests', lost: 'lost pets' };
    const unchecked = Object.keys(CHECKED).filter((k) => k in n && n[k] == null).map((k) => CHECKED[k]);
    const uncheckedHtml = unchecked.length
      ? `<p class="note" style="margin:0 16px 14px">⚠️ Could not check: ${esc(unchecked.join(', '))}. This list may be incomplete. Press Refresh to try again.</p>`
      : '';

    const attentionHtml = (attention.length
      ? `<ul class="attention">${attention.map(([k, icon, label, href]) =>
        `<li><a href="#/${href}"><span>${icon}</span><span>${esc(label)}</span><span class="n">${esc(k === 'listings' ? listings : n[k])}</span></a></li>`).join('')}</ul>`
      : (unchecked.length ? '' : '<div class="all-clear">✅ Nothing is waiting on the team right now.</div>')) + uncheckedHtml;

    let recent = '';
    if (can('audit.view')) {
      const { data } = await sb.from('admin_audit_logs').select('event_name, actor, created_at, result')
        .order('created_at', { ascending: false }).limit(6);
      recent = `<div class="card"><div class="card-head"><div><h3>Recent staff activity</h3></div><a class="btn btn-ghost btn-sm" href="#/audit">Audit log →</a></div>
        ${(data || []).length ? `<div class="list-rows" style="margin:12px 16px 16px">${data.map((a) => `
          <div class="list-row"><div class="grow"><div class="cell-main mono">${esc(a.event_name)}</div>
          <div class="cell-sub">${esc(a.actor?.name || a.actor?.email || 'System')} · ${esc(ago(a.created_at))}</div></div>
          ${a.result === 'SUCCESS' ? '' : badge(a.result === 'DENIED' ? 'Denied' : 'Failed', a.result === 'DENIED' ? 'red' : 'amber')}</div>`).join('')}</div>`
    : '<div class="all-clear">No staff activity yet.</div>'}</div>`;
    }

    // The chart draws sign-ups, SOS requests and reports; a role that can
    // read none of them would get an empty chart.
    const chart = can('users.view', 'users.manage', 'blood.view', 'blood.manage', 'blood.contact', 'reports.view', 'reports.manage', 'orders.view', 'orders.manage', 'bookings.view', 'bookings.manage')
      ? `<div class="card"><div class="card-head"><div><h3>Activity, last 14 days</h3><p>Per day, for what your role can see. Tap a name in the legend to hide or show its line.</p></div></div>
          <div class="chart-box"><canvas id="activityChart"></canvas></div></div>`
      : '';

    // Pet Services, last 7 days: what is moving, and providers letting people down.
    const services = show('booked')
      ? `<div class="card card-pad dash-services"><div class="card-head" style="padding:0 0 10px"><div><h3>Pet Services, last 7 days</h3></div>
          <a class="btn btn-ghost btn-sm" href="#/bookings">Bookings →</a></div>
          <div class="mini-stats">
            ${[['booked', 'New bookings', 'bookings'], ['done', 'Completed', 'bookings?queue=completed'],
    ['cancelled', 'Cancelled', 'bookings?queue=cancelled'], ['providerCancels', 'Cancelled by the provider', 'bookings?queue=cancelled'],
    ...(show('newProviders') ? [['newProviders', 'New providers approved', 'providers?queue=approved']] : [])]
    .map(([k, label, href]) => `<a class="mini-stat ${k === 'providerCancels' && n[k] > 0 ? 'warn' : ''}" href="#/${href}"><span class="mini-value">${esc(num(k))}</span><span class="mini-label">${esc(label)}</span></a>`).join('')}
          </div></div>`
      : '';

    let operations = '';
    if (can('audit.view')) {
      try {
        const health = await act('operations.status', 'queues', {});
        const names = { notification_outbox: 'Notification delivery', account_erasure_jobs: 'Account cleanup', message_schedules: 'Scheduled announcements' };
        operations = `<div class="card card-pad"><h3>Background work</h3>${Object.entries(health).map(([key, counts]) =>
          `<p><strong>${esc(names[key] || key)}</strong>: ${Object.entries(counts).map(([status, count]) => `${esc(count)} ${esc(status)}`).join(' · ')}</p>`).join('')}
          <p class="note">Failed items need operator review. Pending work should decrease after the minute worker runs. These are queue counts, not confirmation that a phone displayed a message.</p></div>`;
      } catch (_) {
        operations = '<div class="card card-pad" role="alert">Background work status could not be loaded. Check the worker and database setup.</div>';
      }
    }
    return `
      <div class="metrics">${metrics || ''}</div>${services}${operations}
      <div class="${chart ? 'grid-2' : ''}">
        ${chart}
        <div class="stack">
          <div class="card"><div class="card-head"><div><h3>Needs attention</h3></div></div>${attentionHtml}</div>
          ${recent}
        </div>
      </div>`;
  };

  AFTER.dashboard = async () => {
    const canvas = document.getElementById('activityChart');
    if (!canvas || !window.Chart) return;
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - 13);
    const days = [...Array(14)].map((_, i) => {
      const d = new Date(since);
      d.setDate(since.getDate() + i);
      return d;
    });
    const key = d => [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
    const unavailable = [];
    const series = async (table, color, label, allowedNow) => {
      if (!allowedNow) return null;
      const { data, error } = await sb.rpc('portal_activity', {
        p_table: table, p_since: since.toISOString(), p_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      if (error) { unavailable.push(label); return null; }
      const byDay = Object.fromEntries(data.map(row => [row.day, row.total]));
      // Monotone: whole-number daily counts must not overshoot between points.
      return { label, data: days.map((d) => byDay[key(d)] || 0), borderColor: color, backgroundColor: color, cubicInterpolationMode: 'monotone', pointRadius: 2 };
    };
    const datasets = (await Promise.all([
      series('profiles', '#23C1C3', 'New users', can('users.view', 'users.manage')),
      series('blood_requests', '#EF4444', 'SOS requests', can('blood.view', 'blood.manage', 'blood.contact')),
      series('user_reports', '#F5A524', 'Reports', can('reports.view', 'reports.manage')),
      series('pets', '#8B5CF6', 'Pets added', can('users.view', 'users.manage')),
      series('service_bookings', '#3B82F6', 'Bookings', can('bookings.view', 'bookings.manage')),
      series('orders', '#10B981', 'Orders', can('orders.view', 'orders.manage')),
    ])).filter(Boolean);
    if (!canvas.isConnected) return;
    if (unavailable.length) {
      const message = document.createElement('p');
      message.setAttribute('role', 'status');
      message.className = 'note';
      message.textContent = 'Activity unavailable: ' + unavailable.join(', ') + '. Refresh to retry.';
      canvas.parentElement.before(message);
    }
    const dark = document.documentElement.dataset.theme === 'dark';
    const tick = dark ? '#A3B1C6' : '#475569';
    const grid = dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)';
    activityChart?.destroy();
    activityChart = new window.Chart(canvas, {
      type: 'line',
      data: { labels: days.map((d) => `${d.getDate()} ${MONTHS[d.getMonth()]}`), datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: tick, boxWidth: 12, font: { family: 'Montserrat' } } } },
        scales: {
          x: { grid: { color: grid }, ticks: { color: tick, maxRotation: 0, autoSkip: true } },
          y: { grid: { color: grid }, ticks: { color: tick, precision: 0 }, beginAtZero: true },
        },
      },
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // User reports
  // ════════════════════════════════════════════════════════════════════════════
  let reportRows = [];
  let reportPeople = {};

  RENDER.reports = async () => {
    const { rows, counts, pager } = await queuePage('user_reports', 'reports', ['all', 'open', 'reviewing', 'actioned', 'dismissed']);
    reportRows = rows;
    reportPeople = await profilesFor(rows.flatMap((r) => [r.reporter_id, r.reported_id]));
    const s = state.reports.status;
    const list = rows;
    const tabs = tabsHtml('reports', 'status',
      [['open', 'Open'], ['reviewing', 'Reviewing'], ['actioned', 'Action taken'], ['dismissed', 'Dismissed'], ['all', 'All']], s, counts);

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
        <th>Reported user</th><th>Reason</th><th class="hide-sm">Reported by</th><th>Filed</th><th>Status</th><th></th></tr></thead><tbody>
        ${list.map((r) => `<tr>
          <td>${personCell(reportPeople[r.reported_id], r.reported_id)}</td>
          <td><div class="cell-main">${esc(titleCase(r.reason))}${r.booking_id ? ` ${badge('Booking', 'blue')}` : ''}</div>${r.details ? `<div class="cell-sub cell-clip">${esc(r.details)}</div>` : ''}</td>
          <td class="hide-sm">${personCell(reportPeople[r.reporter_id], r.reporter_id)}</td>
          <td class="nowrap" title="${esc(fmtDateTime(r.created_at))}">${esc(ago(r.created_at))}</td>
          <td>${statusBadge(r.status)}</td>
          <td class="actions"><button class="btn btn-outline btn-sm" data-action="open-report" data-id="${esc(r.id)}">Review</button></td>
        </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🚩', s === 'open' ? 'No open reports' : 'Nothing here', s === 'open' ? 'Reports people file from chats, profiles and Pet Match show up here.' : 'No reports with this status.');

    return `<div class="toolbar">${tabs}</div><div class="card">${table}</div>${pager}`;
  };

  ACTIONS['open-report'] = async (id) => {
    const r = reportRows.find((x) => x.id === id);
    if (!r) return;
    const reported = reportPeople[r.reported_id];
    const reporter = reportPeople[r.reporter_id];
    const prior = await countOf('user_reports', (b) => b.eq('reported_id', r.reported_id));
    const suspended = can('users.view', 'users.manage')
      ? (await sb.from('user_suspensions').select('user_id').eq('user_id', r.reported_id).maybeSingle()).data
      : null;
    const manage = can('reports.manage');
    const closed = r.status === 'actioned' || r.status === 'dismissed';

    openModal({
      title: `Report: ${titleCase(r.reason)}`,
      subtitle: `Filed ${fmtDateTime(r.created_at)}`,
      wide: true,
      body: `
        <div class="detail-grid">
          <div class="detail"><div class="k">Reported user</div><div class="v">${personCell(reported, r.reported_id)}</div></div>
          <div class="detail"><div class="k">Reported by</div><div class="v">${personCell(reporter, r.reporter_id)}</div></div>
          <div class="detail"><div class="k">Status</div><div class="v">${statusBadge(r.status)} ${suspended ? badge('Account suspended', 'red') : ''}</div></div>
          <div class="detail"><div class="k">Reports against this user</div><div class="v">${esc(prior ?? '—')}</div></div>
          ${r.chat_id ? `<div class="detail full"><div class="k">From chat</div><div class="v mono">${esc(r.chat_id)}</div></div>` : ''}
          ${r.booking_id ? `<div class="detail full"><div class="k">About a booking</div><div class="v">${can('bookings.view', 'bookings.manage') ? '<button class="btn btn-outline btn-sm" data-action="m" data-id="booking">Open the booking</button>' : esc(shortId(r.booking_id))}</div></div>` : ''}
          <div class="detail full"><div class="k">What they said</div><div class="quote">${esc(r.details || 'No details given.')}</div></div>
          ${r.reviewed_at ? `<div class="detail full"><div class="k">Reviewed</div><div class="v">${esc(r.reviewed_by || '')} · ${esc(fmtDateTime(r.reviewed_at))}${r.resolution ? `<div class="quote" style="margin-top:6px">${esc(r.resolution)}</div>` : ''}</div></div>` : ''}
        </div>
        ${manage && !closed ? `<div class="field" style="margin-top:16px"><label for="resolution">Resolution note</label>
          <textarea class="textarea" id="resolution" placeholder="What was decided and why. Required for Action taken."></textarea>
          <span class="hint">Staff only. When you close the report (Action taken or Dismiss), the person who reported is told it was reviewed, never what was done.</span></div>` : ''}`,
      foot: `
        ${can('users.view', 'users.manage') && r.reported_id !== 'deleted-user' ? `<button class="btn btn-ghost left" data-action="m" data-id="user">View user</button>` : ''}
        ${can('users.manage') && !suspended && r.reported_id !== 'deleted-user' ? `<button class="btn btn-danger-outline" data-action="m" data-id="suspend">Suspend user</button>` : ''}
        ${manage && r.status === 'open' ? `<button class="btn btn-outline" data-action="m" data-id="reviewing">Mark reviewing</button>` : ''}
        ${manage && !closed ? `<button class="btn btn-outline" data-action="m" data-id="dismiss">Dismiss</button>
                               <button class="btn btn-primary" data-action="m" data-id="actioned">Action taken</button>` : ''}
        ${manage && closed ? `<button class="btn btn-outline" data-action="m" data-id="reopen">Reopen</button>` : ''}`,
      handlers: {
        user: () => { closeModal(); openUser(r.reported_id); },
        booking: () => { closeModal(); ACTIONS['open-booking'](r.booking_id); },
        suspend: async (btn) => {
          const reason = await confirmBox({
            title: 'Suspend this account?',
            message: 'They are signed out and cannot sign in. Their pets leave Pet Match and the donor directory. You can restore the account later.',
            confirmLabel: 'Suspend', tone: 'danger',
            field: { label: 'Reason', required: true, placeholder: 'Shown to staff in the audit log', value: `Report: ${titleCase(r.reason)}` },
          });
          if (reason == null) return;
          await busy(btn, async () => {
            // One call: the server suspends and then closes this report. Two
            // calls left the report open when the second one failed.
            const result = await act('user.suspend', r.reported_id, { reason, report_id: r.id });
            const closed = result?.report?.closed;
            toast(closed ? 'Account suspended and report closed.' : 'Account suspended. Close the report with Action taken.', closed ? 'success' : 'warning');
            closeModal();
            renderCurrent(); refreshCounts();
          });
        },
        reviewing: (btn) => updateReport(btn, r, 'reviewing'),
        dismiss: (btn) => updateReport(btn, r, 'dismissed'),
        actioned: (btn) => updateReport(btn, r, 'actioned', true),
        reopen: (btn) => updateReport(btn, r, 'open'),
      },
    });
  };

  async function updateReport(btn, r, status, needNote = false) {
    const note = $('#resolution')?.value.trim() || null;
    if (needNote && !note) { toast('Write a resolution note first.', 'warning'); return; }
    await busy(btn, async () => {
      await act('report.update', r.id, { status, resolution: note ?? r.resolution ?? null });
      closeModal();
      toast('Report updated.', 'success');
      renderCurrent(); refreshCounts();
    });
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Lost pets (Lost & Found alerts)
  // ════════════════════════════════════════════════════════════════════════════
  let lostRows = [];
  let lostPeople = {};

  const lostShown = (r) => (r.status === 'open' && Date.now() - new Date(r.created_at).getTime() > LOST_LIVE_MS ? 'expired' : r.status);

  RENDER.lost = async () => {
    const { rows, counts, pager } = await queuePage('lost_pet_alerts', 'lost', ['all', 'open', 'found', 'closed', 'expired'], 'status', '*', (query, status) => {
      const cutoff = new Date(Date.now() - LOST_LIVE_MS).toISOString();
      if (status === 'expired') return query.eq('status', 'open').lt('created_at', cutoff);
      if (status === 'open') return query.eq('status', 'open').gte('created_at', cutoff);
      return query.eq('status', status);
    });
    lostRows = rows;
    lostPeople = await profilesFor(rows.map((r) => r.user_id));
    const s = state.lost.status;
    const list = rows;

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Pet</th><th>Last seen</th><th class="hide-sm">Owner</th><th>Alerted</th><th>Reported</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((r) => `<tr>
        <td><div class="cell-main">${esc(r.pet_name)}</div><div class="cell-sub">${esc([titleCase(r.species || ''), r.breed].filter(Boolean).join(' · '))}</div></td>
        <td><div>${esc(r.last_seen_area)}</div><div class="cell-sub">${esc(r.city)}</div></td>
        <td class="hide-sm">${personCell(lostPeople[r.user_id], r.user_id)}</td>
        <td>${esc(r.alerted_count)} people</td>
        <td class="nowrap" title="${esc(fmtDateTime(r.created_at))}">${esc(ago(r.created_at))}</td>
        <td>${statusBadge(lostShown(r))}</td>
        <td class="actions"><button class="btn btn-outline btn-sm" data-action="open-lost" data-id="${esc(r.id)}">Details</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🔎', s === 'open' ? 'No open alerts' : 'Nothing here', 'Pets reported lost in the app appear here.');

    return `<div class="toolbar">${tabsHtml('lost', 'status', [['open', 'Open'], ['found', 'Found'], ['closed', 'Closed'], ['expired', 'Expired'], ['all', 'All']], s, counts)}</div>
      <div class="card">${table}</div>${pager}
      <p class="note">An alert is shown in the app for 14 days. Close one that is fake, offensive or a duplicate; the owner can report again (3 reports per account in 30 days).</p>`;
  };

  ACTIONS['open-lost'] = async (id) => {
    const r = lostRows.find((x) => x.id === id);
    if (!r) return;
    const owner = lostPeople[r.user_id];
    openModal({
      title: `Lost: ${r.pet_name}`,
      subtitle: `Reported ${fmtDateTime(r.created_at)} · ${r.alerted_count} people alerted`,
      wide: true,
      body: `
        <div class="detail-grid">
          ${r.photo_url && /^https:\/\//.test(r.photo_url) ? `<div class="detail full"><img src="${esc(r.photo_url)}" alt="" style="max-width:200px;border-radius:12px"></div>` : ''}
          <div class="detail"><div class="k">Owner</div><div class="v">${personCell(owner, r.user_id)}</div></div>
          <div class="detail"><div class="k">Status</div><div class="v">${statusBadge(lostShown(r))}</div></div>
          <div class="detail"><div class="k">Last seen</div><div class="v">${esc(r.last_seen_area)}, ${esc(r.city)}</div></div>
          <div class="detail"><div class="k">Pet</div><div class="v">${esc([titleCase(r.species || ''), r.breed].filter(Boolean).join(' · ') || '—')}</div></div>
          <div class="detail full"><div class="k">Details</div><div class="quote">${esc(r.details || 'None given.')}</div></div>
          ${r.closed_reason ? `<div class="detail full"><div class="k">Closed</div><div class="v">${esc(r.closed_reason)}${r.closed_at ? ` · ${esc(fmtDateTime(r.closed_at))}` : ''}</div></div>` : ''}
        </div>`,
      foot: `
        ${can('users.view', 'users.manage') ? '<button class="btn btn-ghost left" data-action="m" data-id="user">View owner</button>' : ''}
        ${can('reports.manage') && r.status === 'open' ? '<button class="btn btn-danger-outline" data-action="m" data-id="close">Close alert</button>' : ''}`,
      handlers: {
        user: () => { closeModal(); openUser(r.user_id); },
        close: async (btn) => {
          const reason = await confirmBox({ title: 'Close this alert?', message: 'It leaves Lost & Found for everyone. Use this for fake, offensive or duplicate alerts. The owner gets a notification with your reason.', confirmLabel: 'Close alert', tone: 'danger', field: { label: 'Reason (the owner sees this)', required: true } });
          if (reason == null) return;
          await busy(btn, async () => {
            await act('lost_pet.close', r.id, { reason });
            closeModal();
            toast('Alert closed.', 'success');
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Content review: one item at a time
  // ════════════════════════════════════════════════════════════════════════════
  // What each remove button does: the admin-action name, what to call the item,
  // and what the confirmation says.
  const CONTENT_ACTIONS = {
    'review.remove': { title: 'Remove this review?', message: 'It is deleted and the provider’s rating is worked out again. The customer is told, and could review the booking again.', confirm: 'Remove review', done: 'Review removed.' },
    'moment.remove': { title: 'Remove this Pet Moment?', message: 'The post and its picture are deleted. The person is told.', confirm: 'Remove Pet Moment', done: 'Pet Moment removed.' },
    'donor.remove': { title: 'Remove this donor listing?', message: 'The pet leaves the blood donor directory. The owner is told, and could register again.', confirm: 'Remove listing', done: 'Donor listing removed.' },
    'pet.hide': { title: 'Hide this pet from Pet Match?', message: 'Nobody sees the pet in Pet Match, and the owner cannot switch it back on until you lift the hold. The owner is told why.', confirm: 'Hide pet', done: 'Pet hidden from Pet Match.' },
    'pet.unhide': { title: 'Lift the hold on this pet?', message: 'The owner can show the pet on Pet Match again (they choose when). The owner is told.', confirm: 'Lift hold', done: 'Hold lifted.', noReason: true },
  };

  const thumb = (url) => {
    const src = safeUrl(url);
    return src ? `<img src="${esc(src)}" alt="" loading="lazy" style="width:56px;height:56px;object-fit:cover;border-radius:10px">` : '<span class="avatar">🐾</span>';
  };
  const contentButton = (action, id, label, outline = 'btn-danger-outline') => (can('reports.manage') || (action === 'donor.remove' && can('blood.manage'))
    ? `<button class="btn ${outline} btn-sm" data-action="content-act" data-id="${esc(`${action}|${id}`)}">${esc(label)}</button>` : '');

  RENDER.content = async () => {
    // Shown to everyone who can remove a donor listing (as admin-action allows).
    const canDonors = can('reports.manage', 'blood.manage');
    const tabs = [['reviews', 'Reviews'], ['moments', 'Pet Moments'], ['pets', 'Pet Match pets'], ...(canDonors ? [['donors', 'Donor listings']] : [])];
    const tab = tabs.some(([t]) => t === state.content.tab) ? state.content.tab : 'reviews';
    const term = searchTerm(state.content.q);
    const page = state.content.page || 0;
    // Every item can be reached a page at a time, and searched; the list
    // used to stop at the newest 300 with no way past them.
    const paged = async (query, columns) => pageOf(term ? query.or(ilikeAny(columns, term)) : query, page);
    let table = '';
    let total = 0;

    if (tab === 'reviews') {
      const res = await paged(sb.from('provider_reviews').select('id, provider_id, user_id, rating, comment, created_at', { count: 'exact' })
        .order('created_at', { ascending: false }).order('id'), ['comment']);
      const rows = res.rows; total = res.total;
      const people = await profilesFor(rows.map((r) => r.user_id));
      const providers = {};
      const ids = [...new Set(rows.map((r) => r.provider_id).filter(Boolean))];
      if (ids.length) {
        const { data } = await sb.from('service_providers').select('id, full_name, city').in('id', ids);
        (data || []).forEach((x) => { providers[x.id] = x; });
      }
      table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
        <th>Provider</th><th>Rating</th><th>What they wrote</th><th class="hide-sm">By</th><th>When</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr>
          <td><div class="cell-main">${esc(providers[r.provider_id]?.full_name || 'Provider')}</div><div class="cell-sub">${esc(providers[r.provider_id]?.city || '')}</div></td>
          <td class="nowrap">${esc('★'.repeat(Math.max(0, Math.min(5, Number(r.rating) || 0))))} <span class="cell-sub">${esc(r.rating)}/5</span></td>
          <td>${r.comment ? `<div class="quote">${esc(r.comment)}</div>` : '<span class="cell-sub">No comment</span>'}</td>
          <td class="hide-sm">${personCell(people[r.user_id], r.user_id)}</td>
          <td class="nowrap" title="${esc(fmtDateTime(r.created_at))}">${esc(ago(r.created_at))}</td>
          <td class="actions">${contentButton('review.remove', r.id, 'Remove')}</td></tr>`).join('')}</tbody></table></div>`
        : emptyHtml('⭐', 'No reviews yet', 'Reviews customers leave for providers appear here.');
    }

    if (tab === 'moments') {
      const res = await paged(sb.from('moments').select('id, user_id, photo_url, caption, created_at', { count: 'exact' })
        .order('created_at', { ascending: false }).order('id'), ['caption']);
      const rows = res.rows; total = res.total;
      const people = await profilesFor(rows.map((r) => r.user_id));
      table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
        <th>Picture</th><th>Caption</th><th>By</th><th>When</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr>
          <td>${safeUrl(r.photo_url) ? `<a href="${esc(safeUrl(r.photo_url))}" target="_blank" rel="noopener noreferrer">${thumb(r.photo_url)}</a>` : thumb(null)}</td>
          <td>${r.caption ? esc(r.caption) : '<span class="cell-sub">No caption</span>'}</td>
          <td>${personCell(people[r.user_id], r.user_id)}</td>
          <td class="nowrap" title="${esc(fmtDateTime(r.created_at))}">${esc(ago(r.created_at))}</td>
          <td class="actions">${contentButton('moment.remove', r.id, 'Remove')}</td></tr>`).join('')}</tbody></table></div>`
        : emptyHtml('📸', 'No Pet Moments yet', 'Photos people post on their profile appear here.');
    }

    if (tab === 'pets') {
      const [res, hides] = await Promise.all([
        paged(sb.from('pet_matches').select('pet_id, user_id, name, species, breed, owner_city, avatar_url, bio, is_pet_match_enabled, updated_at', { count: 'exact' })
          .order('updated_at', { ascending: false }).order('pet_id'), ['name', 'breed', 'owner_city', 'bio']),
        q(sb.from('pet_match_staff_hides').select('pet_id, reason')),
      ]);
      const rows = res.rows; total = res.total;
      const held = Object.fromEntries(hides.map((h) => [h.pet_id, h.reason]));
      const people = await profilesFor(rows.map((r) => r.user_id));
      table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
        <th>Pet</th><th>About</th><th class="hide-sm">Owner</th><th>On Pet Match</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr>
          <td><div class="who">${thumb(r.avatar_url)}<div><div class="cell-main">${esc(r.name || 'Pet')}</div><div class="cell-sub">${esc([titleCase(r.species || ''), r.breed, r.owner_city].filter(Boolean).join(' · '))}</div></div></div></td>
          <td>${r.bio ? esc(r.bio) : '<span class="cell-sub">No description</span>'}</td>
          <td class="hide-sm">${personCell(people[r.user_id], r.user_id)}</td>
          <td>${r.pet_id in held ? `${badge('Hidden by staff', 'red')}<div class="cell-sub">${esc(held[r.pet_id])}</div>` : (r.is_pet_match_enabled ? badge('Visible', 'green') : badge('Hidden by owner', 'slate'))}</td>
          <td class="actions">${r.pet_id in held ? contentButton('pet.unhide', r.pet_id, 'Lift hold', 'btn-outline') : contentButton('pet.hide', r.pet_id, 'Hide')}</td></tr>`).join('')}</tbody></table></div>`
        : emptyHtml('🐾', 'No pets on Pet Match yet', 'Every pet added in the app appears here.');
    }

    if (tab === 'donors') {
      const res = await paged(sb.from('blood_donors').select('id, user_id, pet_name, species, breed, blood_group, city, is_available, created_at', { count: 'exact' })
        .order('created_at', { ascending: false }).order('id'), ['pet_name', 'breed', 'blood_group', 'city']);
      const rows = res.rows; total = res.total;
      const people = await profilesFor(rows.map((r) => r.user_id));
      table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
        <th>Pet</th><th>Blood group</th><th>City</th><th class="hide-sm">Owner</th><th>Listed</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr>
          <td><div class="cell-main">${esc(r.pet_name || 'Pet')}</div><div class="cell-sub">${esc([titleCase(r.species || ''), r.breed].filter(Boolean).join(' · '))}</div></td>
          <td>${esc(r.blood_group || '—')}</td>
          <td>${esc(r.city || '—')}</td>
          <td class="hide-sm">${personCell(people[r.user_id], r.user_id)}</td>
          <td class="nowrap" title="${esc(fmtDateTime(r.created_at))}">${esc(ago(r.created_at))}${r.is_available ? '' : '<div class="cell-sub">Not available now</div>'}</td>
          <td class="actions">${contentButton('donor.remove', r.id, 'Remove')}</td></tr>`).join('')}</tbody></table></div>`
        : emptyHtml('🩸', 'No donor listings yet', 'Pets registered as blood donors appear here.');
    }

    const searchFor = { reviews: 'Search what they wrote', moments: 'Search captions', pets: 'Search name, breed, city or description', donors: 'Search pet, blood group or city' }[tab];
    return `<div class="toolbar">${tabsHtml('content', 'tab', tabs, tab)}<span class="grow"></span>${searchBox('content', searchFor)}</div>
      <div class="card">${term && !total ? emptyHtml('🔎', 'Nothing matches', 'Try other words.') : table}</div>${pagerHtml('content', page, total)}
      <p class="note">Newest first. Removing one item needs a reason, tells its owner, and is written to the audit log. For someone who keeps posting things like this, suspend the account from Users.</p>`;
  };
  AFTER.content = () => wireSearch('content');

  ACTIONS['content-act'] = async (id, el) => {
    const [action, target] = id.split('|');
    const c = CONTENT_ACTIONS[action];
    if (!c) return;
    const reason = await confirmBox({
      title: c.title, message: c.message, confirmLabel: c.confirm, tone: c.noReason ? 'primary' : 'danger',
      field: c.noReason ? null : { label: 'Reason (the owner sees this)', required: true, placeholder: 'e.g. Not a real review of this booking' },
    });
    if (reason == null) return;
    await busy(el, async () => {
      await act(action, target, c.noReason ? {} : { reason });
      toast(c.done, 'success');
      renderCurrent();
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // City requests: "Tell me when"
  // ════════════════════════════════════════════════════════════════════════════
  const INTEREST = {
    stores: { label: 'Doggy Ji stores', one: 'store', table: 'stores', status: 'is_active' },
    clinics: { label: 'Vet clinics', one: 'vet clinic', table: 'vet_clinics', status: 'verification_status' },
    blood_banks: { label: 'Blood banks', one: 'blood bank', table: 'blood_banks', status: 'verification_status' },
    pet_services: { label: 'Pet care providers', one: 'pet care provider', table: 'service_providers', status: 'verification_status' },
  };
  let cityGroups = [];

  RENDER.cities = async () => {
    cityGroups = [];
    const batchSize = 200;
    for (let offset = 0; ; offset += batchSize) {
      const batch = await q(sb.rpc('portal_city_totals').order('waiting', { ascending: false })
        .order('asked', { ascending: false }).order('service').order('city').range(offset, offset + batchSize - 1));
      cityGroups.push(...batch);
      if (batch.length < batchSize) break;
    }
    const counts = { all: cityGroups.length };
    cityGroups.forEach((g) => { counts[g.service] = (counts[g.service] || 0) + 1; });
    const s = state.cities.service;
    const list = s === 'all' ? cityGroups : cityGroups.filter((g) => g.service === s);

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>City</th><th>Waiting for</th><th>People asked</th><th>Still to tell</th><th>Listed there now</th><th class="hide-sm">Last asked</th><th></th></tr></thead><tbody>
      ${list.map((g) => `<tr>
        <td><div class="cell-main">${esc(g.city)}</div></td>
        <td>${esc(INTEREST[g.service]?.label || g.service)}</td>
        <td>${esc(g.asked)}</td>
        <td>${g.waiting ? badge(String(g.waiting), 'amber') : badge('All told', 'green')}</td>
        <td>${g.listed ? badge(String(g.listed), 'green') : '<span class="cell-sub">None yet</span>'}</td>
        <td class="hide-sm nowrap" title="${esc(fmtDateTime(g.last))}">${esc(ago(g.last))}</td>
        <td class="actions">${can('notifications.send') && g.waiting ? `<button class="btn btn-outline btn-sm" data-action="city-notify" data-id="${esc(cityGroups.indexOf(g))}">Tell them…</button>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('📍', 'No requests yet', 'When someone taps “Tell me when” on an empty store, blood bank or pet care screen, their city appears here.');

    return `<div class="toolbar">${tabsHtml('cities', 'service', [['all', 'All'], ['stores', 'Stores'], ['blood_banks', 'Blood banks'], ['pet_services', 'Pet care'], ['clinics', 'Vet clinics (builds up to 9)']], s, counts)}</div>
      <div class="card">${table}</div>
      <p class="note">The app promises these people “we’ll tell you”. Add or approve a listing in that city first, then press <strong>Tell them</strong>: each person gets one notification and an inbox message, once.</p>`;
  };

  ACTIONS['city-notify'] = (id) => {
    const g = cityGroups[Number(id)];
    const t = g && INTEREST[g.service];
    if (!g || !t) return;
    const service = g.service;
    openModal({
      title: `Tell ${g.waiting} ${g.waiting === 1 ? 'person' : 'people'} in ${g.city}`,
      subtitle: `They asked about ${t.label.toLowerCase()}`,
      body: `
        ${g.listed ? '' : `<p class="note" role="alert" style="margin-bottom:14px">⚠️ No approved ${esc(t.one)} is listed in ${esc(g.city)} yet. They would open an empty screen. Add one first.</p>`}
        <div class="field"><label for="cnTitle">Title *</label><input class="input" id="cnTitle" maxlength="80" value="${esc(`${t.label} are now in ${g.city} 🐾`)}"></div>
        <div class="field"><label for="cnBody">Message *</label><textarea class="textarea" id="cnBody" maxlength="300">${esc(`You asked us to tell you. Open Doggy Ji to see the ${t.label.toLowerCase()} listed in ${g.city}.`)}</textarea></div>`,
      foot: `<button class="btn btn-ghost" data-action="close-modal">Cancel</button>
             <button class="btn btn-primary" data-action="m" data-id="send">Send to ${esc(g.waiting)}</button>`,
      handlers: {
        send: async (btn) => {
          const title = $('#cnTitle').value.trim();
          const body = $('#cnBody').value.trim();
          if (!title || !body) { toast('Write a title and a message.', 'warning'); return; }
          await busy(btn, async () => {
            const r = (await act('interest.notify', 'city', { service, city: g.city, title, body })) || {};
            closeModal();
            toast(`${r.notified ?? 0} ${r.notified === 1 ? 'person' : 'people'} told.`, 'success');
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Pet birthdays: a birthday discount code for the owners
  // ════════════════════════════════════════════════════════════════════════════
  // Only real birthdays (picked in the app) are listed. The app already sends a
  // greeting 5 days before and on the day; this offer is extra, once per pet
  // per birthday (admin_send_birthday_offers, 20261205110000).
  let birthdayRows = [];
  const birthdayPicked = new Set();
  const BIRTHDAY_TABS = [['7', 'Next 7 days'], ['14', 'Next 14 days'], ['30', 'Next 30 days'], ['sent', 'Sent']];
  const BIRTHDAY_TITLE = '🎁 A birthday gift for {pet}';
  const BIRTHDAY_BODY = '{pet} turns {age} soon! Celebrate with a treat from Doggy Ji: use code {code} at checkout for your birthday discount.';
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  /** "Wed 9 Dec" for a 'YYYY-MM-DD' date, with no time-zone shift. */
  function dayLabel(s) {
    const [y, m, d] = String(s || '').split('-').map(Number);
    if (!y || !m || !d) return '—';
    return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
  }
  const birthdayWhen = (days) => (days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `In ${days} days`);

  /** Why a pet can't get an offer now, or '' when it can. */
  const birthdayBlock = (r) => (r.offer_code ? 'sent' : r.suspended ? 'suspended' : !r.offers_on ? 'off' : '');

  /** {pet}, {age} and {code} filled in, as the server does. */
  const fillBirthday = (text, r, code) => String(text)
    .replaceAll('{pet}', () => r.pet_name)
    .replaceAll('{age}', () => String(r.turning))
    .replaceAll('{code}', () => code);

  function birthdayStatus(r) {
    switch (birthdayBlock(r)) {
      case 'sent': return `<span title="${esc(`${r.offer_sent_by || 'Staff'}, ${fmtDateTime(r.offer_sent_at)}`)}">${badge(`Sent ${r.offer_code}`, 'green')}</span>`;
      case 'suspended': return badge('Suspended', 'red');
      case 'off': return `<span title="The owner turned off News &amp; announcements">${badge('Offers off', 'slate')}</span>`;
      default: return '<span class="cell-sub">Not sent</span>';
    }
  }

  RENDER.birthdays = async () => {
    const tab = state.birthdays.tab;
    if (tab === 'sent') return birthdaysSentHtml();
    birthdayRows = await q(sb.rpc('portal_upcoming_birthdays', { p_days: Number(tab) || 7 }));
    // Keep only ticks for pets still on the list that can still get one.
    const open = new Set(birthdayRows.filter((r) => !birthdayBlock(r)).map((r) => r.pet_id));
    [...birthdayPicked].forEach((id) => { if (!open.has(id)) birthdayPicked.delete(id); });
    const sendable = birthdayRows.filter((r) => !birthdayBlock(r)).length;

    const table = birthdayRows.length ? `<div class="table-wrap"><table class="table" id="bdTable"><thead><tr>
      <th style="width:36px"><input type="checkbox" id="bdAll" aria-label="Choose every pet that can get an offer" ${sendable ? '' : 'disabled'}></th>
      <th>Pet</th><th>Owner</th><th>Birthday</th><th>Turns</th><th>Offer</th></tr></thead><tbody>
      ${birthdayRows.map((r) => `<tr>
        <td><input type="checkbox" class="bd-pick" data-pet="${esc(r.pet_id)}" aria-label="${esc(`Choose ${r.pet_name}`)}"
          ${birthdayPicked.has(r.pet_id) ? 'checked' : ''} ${birthdayBlock(r) ? 'disabled' : ''}></td>
        <td><div class="cell-main">${esc(r.pet_name)}</div><div class="cell-sub">${esc([titleCase(r.species), r.breed].filter(Boolean).join(' · '))}</div></td>
        <td><div>${esc(r.owner_name || 'No name')}</div><div class="cell-sub">${esc(r.owner_city || '')}</div></td>
        <td class="nowrap"><div>${esc(dayLabel(r.birthday))}</div><div class="cell-sub">${esc(birthdayWhen(r.days_until))}</div></td>
        <td>${esc(r.turning)}</td>
        <td>${birthdayStatus(r)}</td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🎂', 'No birthdays in these days', 'Only birthdays owners picked in the app appear here. A pet whose age was typed in has a guessed date and is never listed.');

    return `<div class="toolbar">${tabsHtml('birthdays', 'tab', BIRTHDAY_TABS, tab, { [tab]: birthdayRows.length })}
        <span class="grow"></span>
        <button class="btn btn-primary" id="bdSend" data-action="birthday-send" ${birthdayPicked.size ? '' : 'disabled'}>${birthdayPicked.size ? `Send birthday offer to ${esc(birthdayPicked.size)}` : 'Send birthday offer'}</button>
      </div>
      <div class="card">${table}</div>
      <p class="note">Create the discount code in Shopify first (Discounts → Create discount), then tick pets and press <strong>Send birthday offer</strong>. Each owner gets a notification and an inbox message with the code and a <strong>Copy code</strong> button; it opens the Shop. Each pet gets one offer per birthday. Owners who turned off News &amp; announcements, and suspended accounts, can't be chosen. The app also sends its own greeting 5 days before and on the day.</p>`;
  };

  async function birthdaysSentHtml() {
    const rows = await q(sb.rpc('portal_birthday_offers', { p_limit: 200 }));
    const table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Pet</th><th>Owner</th><th>Birthday</th><th>Code</th><th class="hide-sm">Sent by</th><th>Sent</th></tr></thead><tbody>
      ${rows.map((r) => `<tr>
        <td><div class="cell-main">${esc(r.pet_name)}</div><div class="cell-sub">${esc(r.title)}</div></td>
        <td>${esc(r.owner_name || '—')}</td>
        <td class="nowrap">${esc(dayLabel(r.birthday))}</td>
        <td><code>${esc(r.code)}</code></td>
        <td class="hide-sm">${esc(r.sent_by || '—')}</td>
        <td class="nowrap" title="${esc(fmtDateTime(r.sent_at))}">${esc(ago(r.sent_at))}</td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🎁', 'No offers sent yet', 'Offers sent from the Next 7, 14 or 30 days lists appear here.');
    return `<div class="toolbar">${tabsHtml('birthdays', 'tab', BIRTHDAY_TABS, 'sent', { sent: rows.length })}</div>
      <div class="card">${table}</div>`;
  }

  function syncBirthdayPicks() {
    const n = birthdayPicked.size;
    const btn = document.getElementById('bdSend');
    if (btn) {
      btn.disabled = !n;
      btn.textContent = n ? `Send birthday offer to ${n}` : 'Send birthday offer';
    }
    const all = document.getElementById('bdAll');
    const boxes = [...document.querySelectorAll('#bdTable input.bd-pick:not(:disabled)')];
    if (all) {
      all.checked = boxes.length > 0 && boxes.every((c) => c.checked);
      all.indeterminate = !all.checked && boxes.some((c) => c.checked);
    }
  }

  // Checkboxes are wired here, not with data-action: the click dispatcher
  // calls preventDefault, which would stop them ticking.
  AFTER.birthdays = () => {
    const table = document.getElementById('bdTable');
    if (!table) return;
    const pick = (box, on) => {
      box.checked = on;
      if (on) birthdayPicked.add(box.dataset.pet);
      else birthdayPicked.delete(box.dataset.pet);
    };
    table.addEventListener('change', (e) => {
      const box = e.target;
      if (box.id === 'bdAll') {
        table.querySelectorAll('input.bd-pick:not(:disabled)').forEach((c) => pick(c, box.checked));
      } else if (box.classList.contains('bd-pick')) {
        pick(box, box.checked);
      } else {
        return;
      }
      syncBirthdayPicks();
    });
    syncBirthdayPicks();
  };

  ACTIONS['birthday-send'] = () => {
    const chosen = birthdayRows.filter((r) => birthdayPicked.has(r.pet_id) && !birthdayBlock(r));
    if (!chosen.length) { toast('Tick at least one pet.', 'warning'); return; }
    const owners = new Set(chosen.map((r) => r.user_id)).size;
    const sample = chosen[0];
    openModal({
      title: `Birthday offer for ${chosen.length} ${chosen.length === 1 ? 'pet' : 'pets'}`,
      subtitle: `${owners} ${owners === 1 ? 'owner gets' : 'owners get'} a notification and an inbox message`,
      body: `
        <div class="field"><label for="bdCode">Discount code, exactly as in Shopify *</label>
          <input class="input" id="bdCode" maxlength="40" placeholder="e.g. BDAY10" autocomplete="off" spellcheck="false" style="text-transform:uppercase"></div>
        <div class="field"><label for="bdTitle">Title *</label><input class="input" id="bdTitle" maxlength="120" value="${esc(BIRTHDAY_TITLE)}"></div>
        <div class="field"><label for="bdBody">Message *</label><textarea class="textarea" id="bdBody" maxlength="400">${esc(BIRTHDAY_BODY)}</textarea>
          <p class="note">{pet}, {age} and {code} become each pet’s name, the age it turns and the code. The message must show {code}.</p></div>
        <div class="field"><label>What ${esc(sample.owner_name || 'the owner')} sees for ${esc(sample.pet_name)}</label>
          <div class="card" id="bdPreview" style="padding:12px 14px" aria-live="polite"></div></div>
        <label class="check"><input type="checkbox" id="bdMade"> The code is active in Shopify and works for these customers</label>`,
      foot: `<button class="btn btn-ghost" data-action="close-modal">Cancel</button>
             <button class="btn btn-primary" data-action="m" data-id="send">Send to ${esc(chosen.length)}</button>`,
      handlers: {
        send: async (btn) => {
          const code = $('#bdCode').value.trim().toUpperCase();
          const title = $('#bdTitle').value.trim();
          const body = $('#bdBody').value.trim();
          if (!/^[A-Z0-9_-]{3,40}$/.test(code)) { toast('Enter the code as it is in Shopify: 3 to 40 letters, digits, - or _.', 'warning'); return; }
          if (!title || !body) { toast('Write a title and a message.', 'warning'); return; }
          if (!body.includes('{code}')) { toast('Put {code} in the message, so it shows the code.', 'warning'); return; }
          if (!$('#bdMade').checked) { toast('Create the code in Shopify first, then tick the box.', 'warning'); return; }
          await busy(btn, async () => {
            const r = (await act('birthday.send', code, { pet_ids: chosen.map((x) => x.pet_id), code, title, body })) || {};
            closeModal();
            birthdayPicked.clear();
            toast(`${r.sent ?? 0} sent${r.skipped ? `, ${r.skipped} skipped (already sent, offers off or suspended)` : ''}.`, 'success');
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
    const preview = () => {
      const code = $('#bdCode').value.trim().toUpperCase() || 'CODE';
      $('#bdPreview').innerHTML = `<div class="cell-main">${esc(fillBirthday($('#bdTitle').value, sample, code))}</div>
        <div class="cell-sub" style="white-space:pre-wrap;margin-top:4px">${esc(fillBirthday($('#bdBody').value, sample, code))}</div>`;
    };
    ['bdCode', 'bdTitle', 'bdBody'].forEach((f) => document.getElementById(f).addEventListener('input', preview));
    preview();
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Users
  // ════════════════════════════════════════════════════════════════════════════
  RENDER.users = async () => {
    const { filter, q: search } = state.users;
    const suspensions = await q(sb.from('user_suspensions').select('*'));
    const suspended = Object.fromEntries(suspensions.map((s) => [s.user_id, s]));

    let query = sb.from('profiles').select('id, full_name, username, email, phone, avatar_url, city, created_at', { count: 'exact' })
      .order('created_at', { ascending: false });
    const term = search.replace(/[,()%*]/g, ' ').trim();
    if (term) query = query.or(['full_name', 'username', 'email', 'phone'].map((c) => `${c}.ilike.%${term}%`).join(','));
    if (filter === 'suspended') query = query.in('id', suspensions.length ? suspensions.map((s) => s.user_id) : ['-']);
    const { rows, total } = await pageOf(query, state.users.page || 0);

    const toolbar = `<div class="toolbar">
      ${tabsHtml('users', 'filter', [['all', 'All'], ['suspended', 'Suspended']], filter, { suspended: suspensions.length })}
      <span class="grow"></span>
      <input class="input search" id="userSearch" placeholder="Search name, @username, email or phone" value="${esc(search)}">
    </div>`;

    const table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>User</th><th class="hide-sm">Contact</th><th>City</th><th>Joined</th><th>Status</th><th></th></tr></thead><tbody>
      ${rows.map((u) => `<tr>
        <td>${personCell(u, u.id)}</td>
        <td class="hide-sm"><div>${esc(u.email || '—')}</div><div class="cell-sub">${esc(u.phone || '')}</div></td>
        <td>${esc(u.city || '—')}</td>
        <td class="nowrap">${esc(fmtDate(u.created_at))}</td>
        <td>${suspended[u.id] ? badge('Suspended', 'red') : badge('Active', 'green')}</td>
        <td class="actions"><button class="btn btn-outline btn-sm" data-action="open-user" data-id="${esc(u.id)}">View</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('👤', term ? 'No matching users' : 'No users yet', term ? 'Try a different name, username, email or phone.' : 'People who sign up in the app appear here.');

    return `${toolbar}<div class="card">${table}</div>${pagerHtml('users', state.users.page || 0, total)}`;
  };

  AFTER.users = () => {
    const input = document.getElementById('userSearch');
    if (!input) return;
    input.addEventListener('input', debounce(() => {
      state.users.q = input.value;
      state.users.page = 0;
      renderCurrent().then(() => {
        const again = document.getElementById('userSearch');
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      });
    }, 400));
  };

  ACTIONS['open-user'] = (id) => openUser(id);

  async function openUser(id) {
    const [{ data: u }, { data: pets }, { data: susp }, against, filed, donors, providers, orders] = await Promise.all([
      sb.from('profiles').select('*').eq('id', id).maybeSingle(),
      sb.from('pets').select('id, name, species, breed, created_at').eq('user_id', id).limit(50),
      sb.from('user_suspensions').select('*').eq('user_id', id).maybeSingle(),
      countOf('user_reports', (b) => b.eq('reported_id', id)),
      countOf('user_reports', (b) => b.eq('reporter_id', id)),
      countOf('blood_donors', (b) => b.eq('user_id', id)),
      countOf('service_providers', (b) => b.eq('user_id', id)),
      can('orders.view', 'orders.manage') ? countOf('orders', (b) => b.eq('user_id', id)) : Promise.resolve(null),
    ]);
    if (!u) { toast('This user no longer exists.', 'warning'); return; }

    openModal({
      title: u.full_name || (u.username ? `@${u.username}` : 'User'),
      subtitle: `Joined ${fmtDate(u.created_at)} · ID ${u.id}`,
      wide: true,
      body: `
        ${susp ? `<div class="quote" style="border-left:3px solid var(--red);margin-bottom:14px"><strong>Suspended</strong> by ${esc(susp.suspended_by)} on ${esc(fmtDateTime(susp.created_at))}<br>${esc(susp.reason)}</div>` : ''}
        <div class="detail-grid">
          <div class="detail"><div class="k">Username</div><div class="v">${esc(u.username ? `@${u.username}` : '—')}</div></div>
          <div class="detail"><div class="k">City</div><div class="v">${esc(u.city || '—')}</div></div>
          <div class="detail"><div class="k">Email</div><div class="v">${u.email ? `<a href="mailto:${esc(u.email)}">${esc(u.email)}</a>` : '—'}</div></div>
          <div class="detail"><div class="k">Phone</div><div class="v">${u.phone ? `<a href="tel:${esc(u.phone)}">${esc(u.phone)}</a>` : '—'}</div></div>
          <div class="detail"><div class="k">Reports against / filed</div><div class="v">${esc(against ?? '—')} / ${esc(filed ?? '—')}</div></div>
          <div class="detail"><div class="k">Donor listings · Provider applications${orders != null ? ' · Orders' : ''}</div><div class="v">${esc(donors ?? '—')} · ${esc(providers ?? '—')}${orders != null ? ` · ${esc(orders)}` : ''}</div></div>
          ${u.bio ? `<div class="detail full"><div class="k">Bio</div><div class="quote">${esc(u.bio)}</div></div>` : ''}
        </div>
        <div class="section-title">Pets (${esc((pets || []).length)})</div>
        ${(pets || []).length ? `<div class="list-rows">${pets.map((p) => `<div class="list-row"><span>${p.species === 'cat' ? '🐱' : '🐶'}</span>
          <div class="grow"><div class="cell-main">${esc(p.name)}</div><div class="cell-sub">${esc(p.breed || titleCase(p.species))}</div></div>
          <span class="cell-sub">${esc(fmtDate(p.created_at))}</span></div>`).join('')}</div>` : '<p class="note" style="margin:0">No pets added.</p>'}`,
      foot: can('users.manage')
        ? `<button class="btn btn-ghost" data-action="m" data-id="erase" style="color:var(--red)">Delete account…</button>
          <button class="btn btn-ghost" data-action="m" data-id="export" style="margin-right:auto">Export data…</button>${
          susp ? '<button class="btn btn-primary" data-action="m" data-id="restore">Restore account</button>'
            : '<button class="btn btn-danger" data-action="m" data-id="suspend">Suspend account</button>'}`
        : '',
      handlers: {
        export: async (btn) => {
          const reason = await confirmBox({
            title: 'Export a copy of this person’s data?',
            message: 'Downloads their own records (profile, pets, listings, bookings, reviews, orders) as a file, for when they ask for a copy. Chats are left out: they are other people’s data too. The export is written to the audit log.',
            confirmLabel: 'Export',
            field: { label: 'Reason', required: true, placeholder: 'e.g. The person asked for a copy by email on 11 Nov' },
          });
          if (reason == null) return;
          await busy(btn, async () => {
            const r = (await act('user.export', id, { reason })) || {};
            if (!r.export) throw new Error('Nothing came back to download.');
            download(`doggyji-user-${id}.json`, JSON.stringify(r.export, null, 2));
            toast('Copy downloaded. Send it only to the person themselves.', 'success');
          });
        },
        erase: async (btn) => {
          const who = u.full_name || (u.username ? `@${u.username}` : 'this person');
          const reason = await confirmBox({
            title: `Delete ${who}’s account for good?`,
            message: 'Their login, profile, pets, chats, bookings, donor listings and photos are erased and cannot be brought back. Orders stay with Shopify. To stop someone for now, use Suspend instead.',
            confirmLabel: 'Continue', tone: 'danger',
            field: { label: 'Reason', required: true, placeholder: 'e.g. The person asked us to delete their account' },
          });
          if (reason == null) return;
          const typed = await confirmBox({
            title: 'Type DELETE to confirm',
            message: `This erases ${who}’s account now.`,
            confirmLabel: 'Delete account', tone: 'danger',
            field: { label: 'Type DELETE', required: true, placeholder: 'DELETE' },
          });
          if (typed == null) return;
          if (typed !== 'DELETE') { toast('Not deleted: type DELETE in capitals to confirm.', 'warning'); return; }
          await busy(btn, async () => {
            const r = (await act('user.delete', id, { reason, confirm: 'DELETE' })) || {};
            closeModal();
            toast(r.login_deletion === 'needs manual cleanup'
              ? 'Account data erased, but the login could not be removed. Tell the developer.'
              : 'Account deleted.', r.login_deletion === 'needs manual cleanup' ? 'warning' : 'success');
            renderCurrent();
          });
        },
        suspend: async (btn) => {
          const reason = await confirmBox({
            title: 'Suspend this account?',
            message: 'They are signed out and cannot sign in. Their pets leave Pet Match and the donor directory.',
            confirmLabel: 'Suspend', tone: 'danger',
            field: { label: 'Reason', required: true, placeholder: 'Why this account is suspended' },
          });
          if (reason == null) return;
          await busy(btn, async () => {
            await act('user.suspend', id, { reason });
            toast('Account suspended.', 'success');
            renderCurrent();
          });
        },
        restore: async (btn) => {
          const ok = await confirmBox({ title: 'Restore this account?', message: 'They can sign in again. The Pet Match listings and donor availability that were on before the suspension come back.', confirmLabel: 'Restore' });
          if (ok == null) return;
          await busy(btn, async () => {
            await act('user.unsuspend', id);
            toast('Account restored.', 'success');
            renderCurrent();
          });
        },
      },
    });
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Service providers
  // ════════════════════════════════════════════════════════════════════════════
  let providerRows = [];
  let providerPeople = {};

  RENDER.providers = async () => {
    // "Documents to check": providers already decided on with a document
    // waiting (6 Dec 2026), e.g. a police certificate sent later.
    const canDocs = can('providers.documents.view');
    if (!canDocs && state.providers.status === 'docs') state.providers.status = 'pending';
    const docIds = canDocs ? (await providersWithWaitingDocs()) || [] : [];
    const { rows, counts, pager } = await queuePage('service_providers', 'providers',
      ['all', 'pending', 'approved', 'rejected', ...(canDocs ? ['docs'] : [])], 'verification_status', '*',
      (query, status) => (status === 'docs'
        ? query.in('id', docIds.length ? docIds : ['00000000-0000-0000-0000-000000000000'])
        : query.eq('verification_status', status)));
    providerRows = rows;
    providerPeople = await profilesFor(rows.map((p) => p.user_id));
    const s = state.providers.status;
    const list = rows;
    const tabs = tabsHtml('providers', 'status', [['pending', 'Pending'], ...(canDocs ? [['docs', 'Documents to check']] : []),
      ['approved', 'Approved'], ['rejected', 'Rejected'], ['all', 'All']], s, counts);

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Provider</th><th>City</th><th>Services</th><th class="hide-sm">Experience</th><th>Status</th><th class="hide-sm">Applied</th><th></th></tr></thead><tbody>
      ${list.map((p) => `<tr>
        <td>${personCell({ full_name: p.full_name, avatar_url: p.photo_url }, p.user_id, providerPeople[p.user_id]?.email || '')}</td>
        <td>${esc(p.city || '—')}${p.area ? `<div class="cell-sub">${esc(p.area)}</div>` : ''}</td>
        <td><div class="cell-clip">${esc((p.service_types || []).map(titleCase).join(', ') || '—')}</div></td>
        <td class="hide-sm">${esc(p.years_experience ?? 0)} yrs</td>
        <td>${statusBadge(p.verification_status)}</td>
        <td class="hide-sm nowrap">${esc(fmtDate(p.created_at))}</td>
        <td class="actions"><button class="btn btn-outline btn-sm" data-action="open-provider" data-id="${esc(p.id)}">Review</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🛡️', s === 'pending' ? 'No applications waiting' : s === 'docs' ? 'No documents waiting' : 'Nothing here',
        s === 'docs' ? 'Approved providers can send a police certificate from their dashboard; it shows here to check.' : 'Service providers apply from the app’s Pet Services section.');

    return `<div class="toolbar">${tabs}</div><div class="card">${table}</div>${pager}`;
  };

  ACTIONS['open-provider'] = async (id) => {
    const p = providerRows.find((x) => x.id === id);
    if (!p) return;
    const person = providerPeople[p.user_id];
    const canDocs = can('providers.documents.view');
    const docs = canDocs
      ? (await sb.from('provider_documents').select('*').eq('provider_id', p.id).order('created_at')).data || []
      : null;
    // Verifying needs approve, rejecting needs reject (as admin-action checks).
    const canVerifyDocs = can('providers.approve');
    const canRejectDocs = can('providers.reject');
    // What bookings are charged at (provider_services), not the old pricing
    // field the application form also fills: staff approved prices they had
    // not seen.
    const services = (await sb.from('provider_services').select('service_type, price_rate, unit, is_active')
      .eq('provider_id', p.id).order('service_type')).data || [];
    const pricesHtml = services.length
      ? services.map((x) => `${esc(titleCase(x.service_type))}: <b>${esc(money(x.price_rate))}</b> ${esc(x.unit || '')}${x.is_active ? '' : ` ${badge('Off', 'slate')}`}`).join('<br>')
      : '—';
    // A photo is required before approval (5 Dec 2026); admin-action refuses
    // without one, so the button is replaced by what to do instead.
    const photo = safeUrl(p.photo_url);
    // Schedule, time off, UPI ID and cancellations (5 Dec 2026, item Y).
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const [timeOff, payment, providerCancels] = await Promise.all([
      sb.from('provider_time_off').select('start_date, end_date').eq('provider_id', p.id).gte('end_date', today).order('start_date').then((r) => r.data || []),
      sb.from('provider_payment_details').select('upi_id').eq('provider_id', p.id).maybeSingle().then((r) => r.data),
      countOf('service_bookings', (b) => b.eq('provider_id', p.id).eq('cancel_reason', 'provider_cancelled')),
    ]);
    const WEEKDAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const workDays = (p.work_days || []).length === 7 ? 'Every day' : (p.work_days || []).map((d) => WEEKDAYS[d] || '').join(', ');
    const gallery = (p.gallery_urls || []).map(safeUrl).filter(Boolean);
    const canRemovePhotos = can('reports.manage', 'providers.suspend');
    const trust = [
      p.verification_status === 'approved' ? badge('Verified', 'green') : '',
      p.police_verified ? badge('Police verified', 'teal') : '',
      p.safety_quiz_passed ? badge('Safety quiz passed', 'teal') : '',
      ...(p.badges || []).map((b) => badge(PROVIDER_BADGE_NAMES[b] || titleCase(b), 'purple')),
    ].filter(Boolean).join(' ');

    openModal({
      title: p.full_name || 'Provider',
      subtitle: `Applied ${fmtDate(p.created_at)} · ${titleCase(p.verification_status)}`,
      wide: true,
      body: `
        <div class="detail-grid">
          <div class="detail full"><div class="k">Profile photo</div><div class="v">${photo
            ? `<a href="${esc(photo)}" target="_blank" rel="noopener noreferrer"><img src="${esc(photo)}" alt="Profile photo of ${esc(p.full_name || 'the provider')}" style="width:96px;height:96px;object-fit:cover;border-radius:50%"></a>`
            : `${badge('No photo', 'red')} <span class="note">They must add one before you can approve. Use Request changes.</span>`}</div></div>
          <div class="detail"><div class="k">City / area</div><div class="v">${esc(p.city || '—')}${p.area ? `, ${esc(p.area)}` : ''}</div></div>
          <div class="detail"><div class="k">Experience</div><div class="v">${esc(p.years_experience ?? 0)} years · ${esc(p.completed_jobs ?? 0)} jobs · ★ ${esc(p.rating ?? 0)}</div></div>
          <div class="detail"><div class="k">Email</div><div class="v">${esc(person?.email || '—')}</div></div>
          <div class="detail"><div class="k">Phone</div><div class="v">${esc(person?.phone || '—')}</div></div>
          <div class="detail"><div class="k">Services</div><div class="v">${esc((p.service_types || []).map(titleCase).join(', ') || '—')}</div></div>
          <div class="detail"><div class="k">Pets accepted</div><div class="v">${esc((p.pets_accepted || []).map(titleCase).join(', ') || '—')}</div></div>
          <div class="detail"><div class="k">Trust badges</div><div class="v">${trust || '—'}${p.claimed_police_verified && !p.police_verified ? `<div class="cell-sub">Says they have a police certificate: verify it below to show the badge.</div>` : ''}</div></div>
          <div class="detail"><div class="k">Prices (what bookings charge)</div><div class="v">${pricesHtml}</div></div>
          <div class="detail"><div class="k">Works</div><div class="v">${esc(workDays || '—')}<div class="cell-sub">${esc((p.time_slots || []).join(', '))}</div><div class="cell-sub">Daycare and boarding: up to ${esc(p.daily_capacity ?? 1)} pets a day</div></div></div>
          <div class="detail"><div class="k">Time off ahead</div><div class="v">${timeOff.length ? timeOff.map((t) => esc(t.start_date === t.end_date ? fmtDate(t.start_date) : `${fmtDate(t.start_date)} – ${fmtDate(t.end_date)}`)).join('<br>') : '—'}</div></div>
          <div class="detail"><div class="k">UPI ID (shown to customers once confirmed)</div><div class="v mono">${esc(payment?.upi_id || '—')}</div></div>
          <div class="detail"><div class="k">Bookings they cancelled</div><div class="v">${esc(providerCancels ?? '—')}</div></div>
          ${gallery.length ? `<div class="detail full"><div class="k">Gallery (public)</div><div class="v" style="display:flex;flex-wrap:wrap;gap:8px">${gallery.map((u, i) => `<div style="text-align:center">
            <a href="${esc(u)}" target="_blank" rel="noopener noreferrer"><img src="${esc(u)}" alt="Gallery photo ${i + 1}" style="width:96px;height:96px;object-fit:cover;border-radius:8px"></a>
            ${canRemovePhotos ? `<div><button class="btn btn-ghost btn-sm" data-action="m" data-id="${esc(`gal-rm:${i}`)}">Remove</button></div>` : ''}</div>`).join('')}</div></div>` : ''}
          ${p.bio ? `<div class="detail full"><div class="k">Bio</div><div class="quote">${esc(p.bio)}</div></div>` : ''}
          ${p.rejection_reason ? `<div class="detail full"><div class="k">${p.verification_status === 'pending' ? 'Changes asked for' : 'Reason given'}</div><div class="quote">${esc(p.rejection_reason)}</div></div>` : ''}
        </div>
        <div class="section-title">KYC documents</div>
        ${docs == null ? '<p class="note" style="margin:0">Your role cannot open identity documents.</p>'
    : docs.length ? `<div class="list-rows">${docs.map((d) => `<div class="list-row">
            <span>📄</span><div class="grow"><div class="cell-main">${esc(titleCase(d.document_type))}</div>
            <div class="cell-sub">${esc(d.file_name || '')} · uploaded ${esc(fmtDate(d.created_at))}${d.rejection_reason ? ` · ${esc(d.rejection_reason)}` : ''}</div></div>
            ${statusBadge(d.status)}
            <button class="btn btn-outline btn-sm" data-action="m" data-id="${esc(`doc-view:${d.id}`)}">Open</button>
            ${canVerifyDocs && d.status !== 'verified' ? `<button class="btn btn-ghost btn-sm" data-action="m" data-id="${esc(`doc-ok:${d.id}`)}">Verify</button>` : ''}
            ${canRejectDocs && d.status !== 'rejected' ? `<button class="btn btn-ghost btn-sm" data-action="m" data-id="${esc(`doc-no:${d.id}`)}">Reject</button>` : ''}
          </div>`).join('')}</div>`
      : '<p class="note" style="margin:0">No documents uploaded.</p>'}
        <p class="note">Opening a document creates a link that works for 2 minutes and is recorded in the audit log.</p>`,
      foot: `
        ${can('providers.suspend') && p.verification_status === 'approved' ? '<button class="btn btn-danger-outline left" data-action="m" data-id="suspend">Suspend</button>' : ''}
        ${can('providers.approve') && p.verification_status === 'approved' ? '<button class="btn btn-outline" data-action="m" data-id="badges">Badges</button>' : ''}
        ${can('providers.reject') && p.verification_status !== 'rejected' ? '<button class="btn btn-outline" data-action="m" data-id="reject">Reject</button>' : ''}
        ${can('providers.request_changes') && p.verification_status !== 'pending' ? '<button class="btn btn-outline" data-action="m" data-id="changes">Back to pending</button>' : ''}
        ${can('providers.request_changes') && p.verification_status === 'pending' ? '<button class="btn btn-outline" data-action="m" data-id="changes">Request changes</button>' : ''}
        ${can('providers.approve') && p.verification_status !== 'approved' && photo ? '<button class="btn btn-success" data-action="m" data-id="approve">Approve</button>' : ''}`,
      handlers: new Proxy({
        approve: (btn) => decideProvider(btn, p, 'provider.approve', 'Approve this provider?', 'They appear in the app as a verified provider, and get a notification.', false),
        reject: (btn) => decideProvider(btn, p, 'provider.reject', 'Reject this application?', 'They will not appear in the app. They get a notification with your reason, and can apply again after 5 days.', true),
        changes: (btn) => decideProvider(btn, p, 'provider.request_changes', 'Ask for changes?', 'The application goes back to pending. They get a notification with what you write here, and see it on their application until you decide.', true),
        suspend: (btn) => decideProvider(btn, p, 'provider.suspend', 'Suspend this provider?', 'They are removed from the app’s provider directory and cannot apply again unless you approve them. They get a notification with your reason.', true),
        badges: () => editProviderBadges(p),
      }, {
        get(target, key) {
          if (key in target) return target[key];
          const [kind, docId] = String(key).split(':');
          if (kind === 'gal-rm') return (btn) => removeGalleryPhoto(btn, p, gallery[Number(docId)]);
          if (kind === 'doc-view') return () => openDocument(docId);
          if (kind === 'doc-ok') return (btn) => setDocument(btn, docId, 'verified', p.id);
          if (kind === 'doc-no') return (btn) => setDocument(btn, docId, 'rejected', p.id);
          return undefined;
        },
      }),
    });
  };

  // Badges staff award by hand (admin-action PROVIDER_BADGES). "Verified"
  // comes from approval and "Police verified" from a verified police certificate.
  const PROVIDER_BADGE_NAMES = { pro: 'Pro', firstAidCertified: 'First Aid' };

  function editProviderBadges(p) {
    const has = new Set(p.badges || []);
    openModal({
      title: 'Badges',
      subtitle: p.full_name || 'Provider',
      body: `${Object.entries(PROVIDER_BADGE_NAMES).map(([key, label]) => `<label class="check-row" style="display:flex;gap:8px;align-items:center;margin-bottom:8px">
          <input type="checkbox" data-badge="${esc(key)}" ${has.has(key) ? 'checked' : ''}> ${esc(label)}</label>`).join('')}
        <p class="note" style="margin:0">Pet parents see these on the provider’s profile. Give Pro for a proven record, First Aid when you have seen a pet first-aid certificate. The provider is told about a new badge. Police verified follows their police certificate below.</p>`,
      foot: '<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">Save</button>',
      handlers: {
        save: async (btn) => {
          const badges = [...document.querySelectorAll('[data-badge]')].filter((x) => x.checked).map((x) => x.dataset.badge);
          await busy(btn, async () => {
            await act('provider.badges.set', p.id, { badges });
            toast('Badges saved.', 'success');
            closeModal(); renderCurrent();
          });
        },
      },
    });
  }

  async function removeGalleryPhoto(btn, p, url) {
    if (!url) return;
    const reason = await confirmBox({
      title: 'Remove this photo?', message: 'It comes off the provider’s public profile, and they are told why.',
      confirmLabel: 'Remove', tone: 'danger', field: { label: 'Reason', required: true, placeholder: 'e.g. Shows a person’s face; not their space' },
    });
    if (reason == null) return;
    await busy(btn, async () => {
      await act('provider.gallery.remove', p.id, { url, reason });
      toast('Photo removed. The provider was told.', 'success');
      closeModal(); renderCurrent();
    });
  }

  async function decideProvider(btn, p, action, title, message, needReason) {
    const reason = await confirmBox({
      title, message, confirmLabel: 'Confirm', tone: action === 'provider.approve' ? 'success' : 'danger',
      field: {
        label: action === 'provider.request_changes' ? 'What should they change?' : needReason ? 'Reason' : 'Note to them (optional)',
        required: needReason,
        placeholder: action === 'provider.request_changes' ? 'e.g. Upload a clear photo of your ID card' : 'Sent to the provider, and recorded in the audit log',
      },
    });
    if (reason == null) return;
    await busy(btn, async () => {
      const r = await act(action, p.id, { reason: reason || null });
      toast(r?.notified ? 'Provider updated and notified.' : 'Provider updated. They could not be notified.', r?.notified ? 'success' : 'warning');
      renderCurrent(); refreshCounts();
    });
  }

  async function openDocument(docId) {
    // Opened before the request so the browser does not block it as a popup.
    const win = window.open('about:blank', '_blank');
    try {
      const result = await act('provider.document.url', docId);
      if (win) { win.opener = null; win.location.href = result.url; } else window.location.assign(result.url);
    } catch (e) {
      win?.close();
      toast(e.message, 'error');
    }
  }

  async function setDocument(btn, docId, status, providerId) {
    const reason = status === 'rejected'
      ? await confirmBox({ title: 'Reject this document?', message: 'Say what is wrong so the provider can fix it.', confirmLabel: 'Reject', tone: 'danger', field: { label: 'Reason', required: true } })
      : '';
    if (reason == null) return;
    await busy(btn, async () => {
      const r = await act('provider.document.set_status', docId, { status, reason: reason || null });
      toast(r?.police_verified === true ? 'Certificate verified. The provider now shows Police verified.'
        : r?.police_verified === false ? 'Certificate rejected. The provider does not show Police verified.'
          : 'Document updated.', 'success');
      renderCurrent();
      closeModal();
      ACTIONS['open-provider'](providerId);
    });
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Bookings
  // ════════════════════════════════════════════════════════════════════════════
  let bookingRows = [];

  RENDER.bookings = async () => {
    // Search: the customer (name, username, email or phone) or the provider's name.
    const term = searchTerm(state.bookings.q);
    let search = null;
    if (term) {
      const [customers, providers] = await Promise.all([
        profileIdsMatching(term),
        sb.from('service_providers').select('id').ilike('full_name', `%${term}%`).limit(200).then((r) => (r.data || []).map((x) => x.id)),
      ]);
      const parts = [];
      if (customers.length) parts.push(`customer_id.in.(${customers.map((x) => `"${x}"`).join(',')})`);
      if (providers.length) parts.push(`provider_id.in.(${providers.join(',')})`);
      // Nobody matches: an impossible filter, so the list is empty.
      search = (q2) => (parts.length ? q2.or(parts.join(',')) : q2.eq('id', '00000000-0000-0000-0000-000000000000'));
    }
    const { rows, counts, pager } = await queuePage('service_bookings', 'bookings', ['all', 'pending', 'confirmed', 'completed', 'cancelled'], 'status', '*, service_providers!provider_id ( full_name )', null, search);
    bookingRows = rows;
    const people = await profilesFor(rows.map((b) => b.customer_id));
    const petIds = [...new Set(rows.map((b) => b.pet_id).filter(Boolean))];
    const pets = {};
    if (petIds.length) {
      const { data } = await sb.from('pets').select('id, name').in('id', petIds);
      (data || []).forEach((p) => { pets[p.id] = p.name; });
    }
    const s = state.bookings.status;
    const list = rows;
    const tabs = tabsHtml('bookings', 'status',
      [['all', 'All'], ['pending', 'Pending'], ['confirmed', 'Confirmed'], ['completed', 'Completed'], ['cancelled', 'Cancelled']], s, counts);

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>When</th><th>Customer</th><th>Provider</th><th>Service</th><th>Price</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((b) => `<tr>
        <td class="nowrap"><div class="cell-main">${esc(fmtDate(b.booking_date))}</div><div class="cell-sub">${esc(b.time_slot || '')}</div></td>
        <td>${personCell(people[b.customer_id], b.customer_id, bookingPetNames(b, pets) ? `for ${bookingPetNames(b, pets)}` : undefined)}</td>
        <td>${esc(b.service_providers?.full_name || `Provider ${shortId(b.provider_id)}`)}</td>
        <td>${esc(titleCase(b.service_type))}</td>
        <td>${esc(money(b.total_price))}<div class="cell-sub">${esc(b.payment_status === 'paid' ? `Paid${b.payment_method ? ` (${b.payment_method === 'upi' ? 'UPI' : b.payment_method})` : ''}` : titleCase(b.payment_status || ''))}</div></td>
        <td>${statusBadge(b.status)}</td>
        <td class="actions"><button class="btn btn-ghost btn-sm" data-action="open-booking" data-id="${esc(b.id)}">Details</button>${can('bookings.manage') && bookingMoves(b).length ? ` <button class="btn btn-outline btn-sm" data-action="edit-booking" data-id="${esc(b.id)}">Change status</button>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('📅', term ? 'No matching bookings' : 'No bookings', term ? 'Try another name, email or phone.' : 'Bookings made in the app’s Pet Services section appear here.');

    return `<div class="toolbar">${tabs}<span class="grow"></span>${searchBox('bookings', 'Search customer or provider')}</div><div class="card">${table}</div>${pager}`;
  };
  AFTER.bookings = () => wireSearch('bookings');

  /** The pets on a booking: its own copy (pet_info), else the pets table. */
  function bookingPetNames(b, pets = {}) {
    const fromInfo = Array.isArray(b.pet_info) ? b.pet_info.map((x) => x?.name).filter(Boolean) : [];
    if (fromInfo.length) return fromInfo.join(', ');
    return b.pet_id ? (pets[b.pet_id] || 'a pet') : '';
  }

  const BOOKING_END_REASONS = {
    expired: 'Expired: the provider didn’t reply in time',
    provider_unavailable: 'The provider left or was suspended',
    customer_unavailable: 'The customer’s account closed',
    service_removed: 'The provider stopped offering it',
    provider_cancelled: 'Cancelled by the provider',
    rescheduled: 'Moved by the customer to new days',
  };

  /** One booking in full: pets, address, days, payment, why it ended. Opened
   *  from Bookings and from a report about a booking (disputes). */
  ACTIONS['open-booking'] = async (id) => {
    const { data: b, error } = await sb.from('service_bookings')
      .select('*, service_providers!provider_id ( full_name, user_id )').eq('id', id).maybeSingle();
    if (error || !b) { toast(error ? error.message : 'That booking no longer exists.', 'error'); return; }
    if (!bookingRows.some((x) => x.id === b.id)) bookingRows.push(b);
    const people = await profilesFor([b.customer_id, b.service_providers?.user_id].filter(Boolean));
    const customer = people[b.customer_id];
    const pets = Array.isArray(b.pet_info) ? b.pet_info : [];
    const days = (b.service_days || []).map((d) => fmtDate(d)).join(', ');
    const petLine = (x) => [x.species === 'cat' ? 'Cat' : 'Dog', x.breed, x.gender, x.age_years != null ? `${x.age_years} yrs` : '',
      x.weight_kg != null ? `${x.weight_kg} kg` : '', x.vaccinated ? 'vaccinated' : '', x.neutered ? 'neutered' : '',
      x.on_medication ? 'on medication' : '', (x.allergies || []).length ? `allergies: ${x.allergies.join(', ')}` : '']
      .filter(Boolean).join(' · ');
    const reports = await countOf('user_reports', (q) => q.eq('booking_id', b.id));
    openModal({
      title: `${titleCase(b.service_type)} · ${fmtDate(b.booking_date)}`,
      subtitle: `${b.status} · requested ${fmtDateTime(b.created_at)}`,
      wide: true,
      body: `<div class="detail-grid">
          <div class="detail"><div class="k">Customer</div><div class="v">${personCell(customer, b.customer_id)}</div></div>
          <div class="detail"><div class="k">Provider</div><div class="v">${personCell(people[b.service_providers?.user_id] || { full_name: b.service_providers?.full_name }, b.service_providers?.user_id || '')}</div></div>
          <div class="detail"><div class="k">Days (${esc(b.quantity)})</div><div class="v">${esc(days || fmtDate(b.booking_date))}<div class="cell-sub">${esc(b.time_slot || '')}</div></div></div>
          <div class="detail"><div class="k">Price</div><div class="v">${esc(money(b.total_price))}<div class="cell-sub">${esc(b.payment_status === 'paid' ? `Marked paid${b.payment_method ? ` by ${b.payment_method === 'upi' ? 'UPI' : b.payment_method}` : ''}${b.paid_at ? ` on ${fmtDateTime(b.paid_at)}` : ''}` : 'Not marked paid')}</div></div></div>
          <div class="detail full"><div class="k">Pets (${esc(b.pet_count ?? 1)})</div><div class="v">${pets.length ? pets.map((x) => `<div><b>${esc(x.name || 'Pet')}</b> <span class="cell-sub">${esc(petLine(x))}</span></div>`).join('') : esc(bookingPetNames(b) || '—')}</div></div>
          ${b.service_address ? `<div class="detail full"><div class="k">Address</div><div class="quote">${esc(b.service_address)}</div></div>` : ''}
          ${b.notes ? `<div class="detail full"><div class="k">Notes from the customer</div><div class="quote">${esc(b.notes)}</div></div>` : ''}
          ${b.status === 'cancelled' ? `<div class="detail full"><div class="k">Why it ended</div><div class="v">${esc(BOOKING_END_REASONS[b.cancel_reason] || 'Cancelled or declined by a person')}${b.cancel_note ? `<div class="quote" style="margin-top:6px">${esc(b.cancel_note)}</div>` : ''}</div></div>` : ''}
          ${b.rescheduled_from ? `<div class="detail full"><div class="k">Moved from</div><div class="v"><button class="btn btn-ghost btn-sm" data-action="m" data-id="from">Open the earlier booking</button></div></div>` : ''}
          <div class="detail"><div class="k">Reports about this booking</div><div class="v">${esc(reports ?? '—')}</div></div>
        </div>
        <p class="note" style="margin:0">Payment for services is arranged between the customer and the provider; Doggy Ji takes no money. For a dispute, read the report, message both sides from Support, and change the status here if needed.</p>`,
      foot: `<button class="btn btn-ghost" data-action="close-modal">Close</button>${can('bookings.manage') && bookingMoves(b).length ? '<button class="btn btn-primary" data-action="m" data-id="edit">Change status</button>' : ''}`,
      handlers: {
        edit: () => { closeModal(); ACTIONS['edit-booking'](b.id); },
        from: () => { closeModal(); ACTIONS['open-booking'](b.rescheduled_from); },
      },
    });
  };

  /**
   * What staff may change a booking to, mirroring admin-action: confirm only a
   * pending request (when the provider agreed), cancel anything not finished,
   * mark done only a confirmed booking from its date. Finished bookings can't
   * be changed.
   */
  function bookingMoves(b) {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    if (b.status === 'pending') return [['confirmed', 'Confirmed (the provider agreed)'], ['cancelled', 'Cancelled']];
    if (b.status === 'confirmed') {
      const moves = [['cancelled', 'Cancelled']];
      if (String(b.booking_date) <= today) moves.unshift(['completed', 'Completed (done)']);
      return moves;
    }
    return [];
  }

  ACTIONS['edit-booking'] = (id) => {
    const b = bookingRows.find((x) => x.id === id);
    if (!b) return;
    const moves = bookingMoves(b);
    if (!moves.length) return;
    openModal({
      title: 'Change booking status',
      subtitle: `${titleCase(b.service_type)} on ${fmtDate(b.booking_date)} · currently ${b.status}`,
      body: `
        <div class="field"><label for="bkStatus">New status</label>
          <select class="select" id="bkStatus">${moves
    .map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('')}</select></div>
        <div class="field"><label for="bkReason">Reason *</label>
          <textarea class="textarea" id="bkReason" placeholder="e.g. Customer asked to cancel by phone; provider agreed by phone"></textarea></div>
        <p class="note" style="margin:0">The customer and the provider are notified in the app. Confirm only when the provider has agreed. Refunds are not handled here: payment for services is arranged outside the app.</p>`,
      foot: '<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">Save</button>',
      handlers: {
        save: async (btn) => {
          const status = $('#bkStatus').value;
          const reason = $('#bkReason').value.trim();
          if (!reason) { toast('A reason is required.', 'warning'); return; }
          if (status === b.status) { closeModal(); return; }
          await busy(btn, async () => {
            const r = await act('booking.set_status', b.id, { status, reason });
            closeModal();
            const n = r && r.notified;
            toast(n && n.error
              ? `Booking updated. ${n.error}`
              : `Booking updated. Customer and provider notified${n && n.pushed ? ` (${n.pushed} push${n.pushed === 1 ? '' : 'es'})` : ''}.`,
            n && n.error ? 'warning' : 'success');
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Clinics & blood banks
  // ════════════════════════════════════════════════════════════════════════════
  let directoryRows = [];

  /**
   * Where to check a clinic or blood bank on Google Maps before approving it:
   * the link the submitter gave, else their coordinates, else a search for the
   * name and address (listings sent before the link was stored).
   */
  function mapsLinkHtml(r) {
    const saved = typeof r.maps_url === 'string' && /^https:\/\//i.test(r.maps_url) ? r.maps_url : '';
    const coords = r.lat != null && r.lng != null ? `${r.lat},${r.lng}` : '';
    const href = saved
      || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(coords || [r.name, r.address, r.city].filter(Boolean).join(', '))}`;
    const label = saved ? '📍 Open the Maps link they gave' : coords ? '📍 Open their location' : '📍 Search on Maps (no link given)';
    return `<div class="cell-sub"><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a></div>`;
  }

  RENDER.directory = async () => {
    const { kind, status } = state.directory;
    const term = searchTerm(state.directory.q);
    const { rows, counts, pager } = await queuePage(kind, 'directory', ['all', 'pending', 'approved', 'rejected'], 'verification_status', '*', null,
      term ? (q2) => q2.or(ilikeAny(['name', 'city', 'address', 'phone'], term)) : null);
    directoryRows = rows;
    const people = await profilesFor(rows.map((r) => r.submitted_by));
    const list = rows;
    const isClinic = kind === 'vet_clinics';
    const approve = can('clinics.approve');
    // Waiting on each tab, so a clinic sent from an older build isn't missed.
    const waiting = Object.fromEntries(await Promise.all(['blood_banks', 'vet_clinics'].map(async (t) =>
      [t, (await countOf(t, (b) => b.eq('verification_status', 'pending'))) || null])));

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Name</th><th>City</th><th class="hide-sm">Phone</th><th>${isClinic ? 'Specialties / hours' : 'Blood types'}</th><th class="hide-sm">Submitted by</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((r) => `<tr>
        <td><div class="cell-main">${esc(r.name)}</div><div class="cell-sub cell-clip">${esc(r.address || '')}</div>${mapsLinkHtml(r)}</td>
        <td>${esc(r.city || '—')}</td>
        <td class="hide-sm nowrap">${r.phone ? `<a href="tel:${esc(r.phone)}">${esc(r.phone)}</a>` : '—'}</td>
        <td><div class="cell-clip">${isClinic
    ? esc([(r.specialties || []).join(', '), r.operating_hours].filter(Boolean).join(' · ') || '—')
    : esc(`${(r.available_blood_types || []).join(', ') || '—'}${r.is_24_hours ? ' · 24 hours' : ''}`)}</div></td>
        <td class="hide-sm">${r.submitted_by ? personCell(people[r.submitted_by], r.submitted_by) : '<span class="cell-sub">Team</span>'}</td>
        <td>${statusBadge(r.verification_status)}</td>
        <td class="actions">${approve ? `
          ${r.verification_status !== 'approved' ? `<button class="btn btn-success btn-sm" data-action="set-listing" data-id="${esc(`${r.id}|approved`)}">Approve</button>` : ''}
          ${r.verification_status !== 'rejected' ? `<button class="btn btn-outline btn-sm" data-action="set-listing" data-id="${esc(`${r.id}|rejected`)}">Reject</button>` : ''}
          <button class="btn btn-ghost btn-sm" data-action="edit-listing" data-id="${esc(r.id)}">Edit</button>
          <button class="btn btn-ghost btn-sm" data-action="delete-listing" data-id="${esc(r.id)}">Remove</button>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🏥', status === 'pending' ? 'Nothing waiting for review' : 'Nothing here', 'Users submit blood banks from the Blood Bank screen. Clinics came from Vet Finder, which only builds up to 9 have.');

    return `<div class="toolbar">
        ${tabsHtml('directory', 'kind', [['blood_banks', 'Blood banks'], ['vet_clinics', 'Vet clinics (builds up to 9)']], kind, waiting)}
        <span class="grow"></span>
        ${tabsHtml('directory', 'status', [['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['all', 'All']], status, counts)}
        ${approve ? `<button class="btn btn-primary" data-action="edit-listing" data-id="new">+ Add ${isClinic ? 'clinic' : 'blood bank'}</button>` : ''}
      </div><div class="toolbar">${searchBox('directory', 'Search name, city, address or phone')}</div><div class="card">${table}</div>${pager}
      <p class="note">Approved listings are shown to everyone in the app; pending and rejected ones only to the person who submitted them. Listings added here are approved straight away.${isClinic ? ' Build 10 and later show Store Finder instead of clinics: add shops under <strong>Stores</strong>.' : ''}</p>`;
  };

  AFTER.directory = () => wireSearch('directory');

  // The app's lists (vet_specialties.dart, blood_types.dart, Cities.popular):
  // the app filters on exact values, so the form offers only these.
  const VET_SPECIALTIES = ['General', 'Emergency', 'Dental', 'Grooming', '24hr', 'Surgery', 'Vaccination'];
  const BANK_BLOOD_TYPES = ['DEA 1.1+', 'DEA 1.1-', 'DEA 1.2', 'DEA 3', 'DEA 4', 'DEA 5', 'DEA 7', 'A', 'B', 'AB'];
  const APP_CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune', 'Kolkata', 'Ahmedabad', 'Jaipur', 'Chandigarh', 'Kochi', 'Goa'];
  // Same rule as the tables' maps_url check.
  const MAPS_URL_RE = /^https:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|(www\.)?google\.[a-z.]{2,10}\/maps|maps\.google\.[a-z.]{2,10})(\/|\?)/i;

  /** "12.97, 77.59" (or the @lat,lng in a long Maps link) → [lat, lng], else null. */
  function parseLatLng(text) {
    const m = String(text || '').match(/(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)/);
    if (!m) return null;
    const lat = Number(m[1]); const lng = Number(m[2]);
    return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null;
  }

  ACTIONS['edit-listing'] = (id) => {
    const kind = state.directory.kind;
    const isClinic = kind === 'vet_clinics';
    const what = isClinic ? 'clinic' : 'blood bank';
    const r = id === 'new' ? { specialties: [], available_blood_types: [] } : directoryRows.find((x) => x.id === id);
    if (!r) return;
    const checks = (name, options, chosen) => `<div class="check-grid">${options.map((o) => `
      <label class="check"><input type="checkbox" name="${esc(name)}" value="${esc(o)}" ${(chosen || []).includes(o) ? 'checked' : ''}> ${esc(o)}</label>`).join('')}</div>`;
    const where = r.lat != null && r.lng != null ? `${r.lat}, ${r.lng}` : '';

    openModal({
      title: id === 'new' ? `Add a ${what}` : `Edit ${r.name}`,
      subtitle: id === 'new' ? 'Shown in the app straight away.' : '',
      wide: true,
      body: `
        <div class="field-row">
          <div class="field"><label for="lsName">Name *</label><input class="input" id="lsName" maxlength="120" value="${esc(r.name || '')}"></div>
          <div class="field"><label for="lsCity">City *</label><input class="input" id="lsCity" maxlength="80" list="lsCities" value="${esc(r.city || '')}">
            <datalist id="lsCities">${APP_CITIES.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
            <span class="hint">Use the app’s spelling, e.g. Bengaluru, so it appears under that city.</span></div>
        </div>
        <div class="field"><label for="lsAddress">Address${isClinic ? ' *' : ''}</label><input class="input" id="lsAddress" maxlength="300" value="${esc(r.address || '')}"></div>
        <div class="field-row">
          <div class="field"><label for="lsPhone">Phone</label><input class="input" id="lsPhone" maxlength="30" value="${esc(r.phone || '')}" placeholder="+91 …"></div>
          ${isClinic ? `<div class="field"><label for="lsHours">Opening hours</label><input class="input" id="lsHours" maxlength="120" value="${esc(r.operating_hours || '')}" placeholder="Mon–Sat 9 am – 8 pm"></div>`
    : `<div class="field" style="justify-content:flex-end"><label class="check"><input type="checkbox" id="ls24" ${r.is_24_hours ? 'checked' : ''}> Open 24 hours</label></div>`}
        </div>
        <div class="field-row">
          <div class="field"><label for="lsMaps">Google Maps link</label><input class="input" id="lsMaps" maxlength="500" value="${esc(r.maps_url || '')}" placeholder="https://maps.app.goo.gl/…"></div>
          <div class="field"><label for="lsWhere">Location (latitude, longitude)</label><input class="input" id="lsWhere" value="${esc(where)}" placeholder="12.9716, 77.5946">
            <span class="hint">In Google Maps, long-press the place and copy the numbers. Used for “nearest first”.</span></div>
        </div>
        <div class="field"><label>${isClinic ? 'Specialties *' : 'Blood types in stock'}</label>
          ${isClinic ? checks('lsSpec', VET_SPECIALTIES, r.specialties) : checks('lsBlood', BANK_BLOOD_TYPES, r.available_blood_types)}</div>
        ${!isClinic && id !== 'new' ? `<label class="check"><input type="checkbox" id="lsChecked"> I checked the stock with the bank today</label>
          <div class="hint">Stock last updated ${esc(fmtDate(r.stock_updated_at))}. Changing the blood types updates it anyway.</div>` : ''}`,
      foot: `<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">${id === 'new' ? `Add ${what}` : 'Save changes'}</button>`,
      handlers: {
        save: async (btn) => {
          const val = (sel) => $(sel).value.trim();
          const picked = (name) => [...document.querySelectorAll(`#modalRoot input[name="${name}"]:checked`)].map((x) => x.value);
          const whereText = val('#lsWhere');
          const ll = whereText ? parseLatLng(whereText) : null;
          const listing = {
            name: val('#lsName'), city: val('#lsCity'), address: val('#lsAddress'), phone: val('#lsPhone'),
            maps_url: val('#lsMaps'), lat: ll ? ll[0] : null, lng: ll ? ll[1] : null,
          };
          if (isClinic) {
            listing.operating_hours = val('#lsHours');
            listing.specialties = picked('lsSpec');
          } else {
            listing.is_24_hours = $('#ls24').checked;
            listing.available_blood_types = picked('lsBlood');
            listing.stock_checked = Boolean(document.getElementById('lsChecked')?.checked);
          }
          if (!listing.name || !listing.city) { toast('Add a name and a city.', 'warning'); return; }
          if (isClinic && !listing.address) { toast('Add the clinic’s address.', 'warning'); return; }
          if (isClinic && !listing.specialties.length) { toast('Choose at least one specialty.', 'warning'); return; }
          if (listing.maps_url && !MAPS_URL_RE.test(listing.maps_url)) { toast('The Maps link must be a Google Maps link (https://maps.app.goo.gl/…).', 'warning'); return; }
          if (whereText && !ll) { toast('Location should look like 12.9716, 77.5946.', 'warning'); return; }
          await busy(btn, async () => {
            await act('directory.save', id, { kind, listing });
            closeModal();
            toast(id === 'new' ? `${titleCase(what)} added.` : 'Changes saved.', 'success');
            if (id === 'new') state.directory.status = 'approved';
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Stores: the shops in the app's Store Finder (stores, 20261214100000)
  // ════════════════════════════════════════════════════════════════════════════
  let storeRows = [];

  RENDER.stores = async () => {
    const { status } = state.stores;
    const term = searchTerm(state.stores.q);
    const { rows, counts, pager } = await queuePage('stores', 'stores', ['shown', 'hidden', 'all'], 'is_active', '*',
      (q2, s) => q2.eq('is_active', s === 'shown'),
      term ? (q2) => q2.or(ilikeAny(['name', 'city', 'address', 'phone'], term)) : null);
    storeRows = rows;

    const table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Store</th><th>City</th><th class="hide-sm">Phone</th><th class="hide-sm">Opening hours</th><th>Map position</th><th>In the app</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr>
        <td><div class="cell-main">${esc(r.name)}</div><div class="cell-sub cell-clip">${esc(r.address)}</div>${mapsLinkHtml(r)}</td>
        <td>${esc(r.city)}</td>
        <td class="hide-sm nowrap">${r.phone ? `<a href="tel:${esc(r.phone)}">${esc(r.phone)}</a>` : '—'}</td>
        <td class="hide-sm">${esc(r.operating_hours || '—')}</td>
        <td>${r.lat != null ? badge('Set', 'green') : badge('Missing', 'amber')}</td>
        <td>${r.is_active ? badge('Shown', 'green') : badge('Hidden', 'slate')}</td>
        <td class="actions">
          <button class="btn btn-ghost btn-sm" data-action="edit-store" data-id="${esc(r.id)}">Edit</button>
          <button class="btn btn-outline btn-sm" data-action="show-store" data-id="${esc(`${r.id}|${r.is_active ? 'hide' : 'show'}`)}">${r.is_active ? 'Hide' : 'Show'}</button>
          <button class="btn btn-ghost btn-sm" data-action="delete-store" data-id="${esc(r.id)}">Remove</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🏪', term ? 'No matching stores' : status === 'hidden' ? 'No hidden stores' : 'No stores yet',
        term ? 'Try a name, city, address or phone.' : 'Add the shops that sell Doggy Ji. Until then the app says “Updating soon” and offers “Tell me when” and the online shop.');

    return `<div class="toolbar">
        ${tabsHtml('stores', 'status', [['shown', 'Shown'], ['hidden', 'Hidden'], ['all', 'All']], status, counts)}
        <span class="grow"></span>
        <button class="btn btn-primary" data-action="edit-store" data-id="new">+ Add store</button>
      </div><div class="toolbar">${searchBox('stores', 'Search name, city, address or phone')}</div><div class="card">${table}</div>${pager}
      <p class="note">Shown in the app straight away, nearest first. A store with no map position is still listed, but after the others and with no distance. Store Finder is in build 10 and later.</p>`;
  };

  AFTER.stores = () => wireSearch('stores');

  ACTIONS['edit-store'] = (id) => {
    const r = id === 'new' ? { is_active: true } : storeRows.find((x) => x.id === id);
    if (!r) return;
    const where = r.lat != null && r.lng != null ? `${r.lat}, ${r.lng}` : '';
    openModal({
      title: id === 'new' ? 'Add a store' : `Edit ${r.name}`,
      subtitle: id === 'new' ? 'A shop that sells Doggy Ji products.' : '',
      wide: true,
      body: `
        <div class="field-row">
          <div class="field"><label for="stName">Shop name *</label><input class="input" id="stName" maxlength="120" value="${esc(r.name || '')}"></div>
          <div class="field"><label for="stCity">City *</label><input class="input" id="stCity" maxlength="80" list="stCities" value="${esc(r.city || '')}">
            <datalist id="stCities">${APP_CITIES.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></div>
        </div>
        <div class="field"><label for="stAddress">Address *</label><input class="input" id="stAddress" maxlength="300" value="${esc(r.address || '')}" placeholder="Shop number, street, area, PIN code"></div>
        <div class="field-row">
          <div class="field"><label for="stPhone">Phone</label><input class="input" id="stPhone" maxlength="30" value="${esc(r.phone || '')}" placeholder="+91 …"></div>
          <div class="field"><label for="stHours">Opening hours</label><input class="input" id="stHours" maxlength="120" value="${esc(r.operating_hours || '')}" placeholder="Mon–Sat 10 am – 8 pm"></div>
        </div>
        <div class="field-row">
          <div class="field"><label for="stMaps">Google Maps link</label><input class="input" id="stMaps" maxlength="500" value="${esc(r.maps_url || '')}" placeholder="https://maps.app.goo.gl/…">
            <span class="hint">In Google Maps: Share → Copy link. “Directions” in the app opens it.</span></div>
          <div class="field"><label for="stWhere">Map position (latitude, longitude)</label><input class="input" id="stWhere" value="${esc(where)}" placeholder="12.9716, 77.5946">
            <span class="hint">In Google Maps on a computer, right-click the shop and click the two numbers to copy them. Needed for “nearest first”.</span></div>
        </div>
        <label class="check"><input type="checkbox" id="stShown" ${r.is_active ? 'checked' : ''}> Show in the app</label>`,
      foot: `<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">${id === 'new' ? 'Add store' : 'Save changes'}</button>`,
      handlers: {
        save: async (btn) => {
          const val = (sel) => $(sel).value.trim();
          const whereText = val('#stWhere');
          const ll = whereText ? parseLatLng(whereText) : null;
          if (whereText && !ll) { toast('The map position should look like 12.9716, 77.5946.', 'warning'); return; }
          const store = {
            name: val('#stName'), city: val('#stCity'), address: val('#stAddress'), phone: val('#stPhone'),
            operating_hours: val('#stHours'), maps_url: val('#stMaps'),
            lat: ll ? ll[0] : null, lng: ll ? ll[1] : null, is_active: $('#stShown').checked,
          };
          if (!store.name || !store.city || !store.address) { toast('Add the shop’s name, city and address.', 'warning'); return; }
          if (store.maps_url && !MAPS_URL_RE.test(store.maps_url)) { toast('The Maps link must be a Google Maps link (https://maps.app.goo.gl/…).', 'warning'); return; }
          await busy(btn, async () => {
            await act('store.save', id, { store });
            closeModal();
            toast(id === 'new' ? 'Store added.' : 'Changes saved.', 'success');
            if (id === 'new') Object.assign(state.stores, { status: store.is_active ? 'shown' : 'hidden', page: 0, q: '' });
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  ACTIONS['show-store'] = async (id, btn) => {
    const [rowId, what] = id.split('|');
    await busy(btn, async () => {
      await act('store.set_shown', rowId, { shown: what === 'show' });
      toast(what === 'show' ? 'Shown in the app.' : 'Hidden from the app.', 'success');
      renderCurrent();
    });
  };

  ACTIONS['delete-store'] = async (id, btn) => {
    const r = storeRows.find((x) => x.id === id);
    if (!r) return;
    const ok = await confirmBox({
      title: `Remove “${r.name}”?`,
      message: 'It is deleted for good and disappears from the app. To take it off for now, use Hide instead.',
      confirmLabel: 'Remove', tone: 'danger',
    });
    if (ok == null || ok === false) return;
    await busy(btn, async () => {
      await act('store.delete', id);
      toast('Store removed.', 'success');
      renderCurrent();
    });
  };

  ACTIONS['delete-listing'] = async (id, btn) => {
    const r = directoryRows.find((x) => x.id === id);
    if (!r) return;
    const reason = await confirmBox({
      title: `Remove “${r.name}”?`,
      message: `It is deleted for good and disappears from the app. To hide it for now instead, use Reject.${r.submitted_by ? ' The person who sent it in is told, with your reason.' : ''}`,
      confirmLabel: 'Remove', tone: 'danger',
      field: { label: 'Reason', required: true, placeholder: 'e.g. The clinic has closed' },
    });
    if (reason == null) return;
    await busy(btn, async () => {
      await act('directory.delete', id, { kind: state.directory.kind, reason });
      toast('Listing removed.', 'success');
      renderCurrent(); refreshCounts();
    });
  };

  ACTIONS['set-listing'] = async (id, btn) => {
    const [rowId, status] = id.split('|');
    const r = directoryRows.find((x) => x.id === rowId);
    if (!r) return;
    const told = r.submitted_by ? ' The person who sent it in gets a notification.' : '';
    const reason = await confirmBox({
      title: `${status === 'approved' ? 'Approve' : 'Reject'} “${r.name}”?`,
      message: (status === 'approved' ? 'It becomes visible to everyone in the app.' : 'It is hidden from the app.') + told,
      confirmLabel: status === 'approved' ? 'Approve' : 'Reject',
      tone: status === 'approved' ? 'success' : 'danger',
      field: status === 'approved'
        ? { label: 'Note to them (optional)', required: false, placeholder: 'e.g. Thanks, we added the phone number too' }
        : { label: 'Reason', required: true, placeholder: 'e.g. We could not find this clinic on Maps' },
    });
    if (reason == null) return;
    await busy(btn, async () => {
      await act('directory.set_status', rowId, { kind: state.directory.kind, status, reason: reason || null });
      toast('Listing updated.', 'success');
      renderCurrent(); refreshCounts();
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Blood SOS
  // ════════════════════════════════════════════════════════════════════════════
  let bloodRows = [];
  let bloodAlerts = {};
  let unavailableResponses = new Set();
  let responsesCheckedAt = {};
  let bloodPeople = {};
  let escalationRows = [];

  const isExpired = (r) => r.status === 'active' && r.expires_at && new Date(r.expires_at) < new Date();

  RENDER.blood = async () => {
    const canCalls = can('blood.contact', 'blood.manage');
    const tab = state.blood.tab;
    const tabs = tabsHtml('blood', 'tab', [['requests', 'SOS requests'], ...(canCalls ? [['calls', 'Call requests'], ['donors', 'Donors']] : [])], tab);
    let body = '';
    if (tab === 'calls' && canCalls) body = await renderCalls();
    else if (tab === 'donors' && canCalls) body = await renderDonors();
    else body = await renderRequests();
    return `<div class="toolbar">${tabs}</div>${body}`;
  };

  async function renderRequests() {
    const token = renderToken;
    const { rows, counts, pager } = await queuePage('blood_requests', 'blood', ['all', 'active', 'fulfilled', 'expired', 'closed'], 'status', '*', (query, status) => {
      const now = new Date().toISOString();
      if (status === 'expired') return query.or(`status.eq.expired,and(status.eq.active,expires_at.lt.${now})`);
      if (status === 'active') return query.eq('status', 'active').or(`expires_at.is.null,expires_at.gte.${now}`);
      return query.eq('status', status);
    });
    const previousAlerts = bloodAlerts;
    const previousTimes = responsesCheckedAt;
    const nextAlerts = {}, checkedAt = {};
    const unavailable = new Set();
    const ids = rows.map(r => r.id);
    if (ids.length) {
      try {
        const chunk = 200;
        for (let offset = 0; ; offset += chunk) {
          const batch = await q(sb.from('blood_request_alerts').select('request_id, status, donor_id, donor_user_id, responded_at')
            .in('request_id', ids).order('id').range(offset, offset + chunk - 1));
          for (const alert of batch) (nextAlerts[alert.request_id] ||= []).push(alert);
          if (batch.length < chunk) break;
        }
        const now = new Date().toISOString();
        for (const id of ids) checkedAt[id] = now;
      } catch (_) {
        for (const id of ids) {
          unavailable.add(id);
          nextAlerts[id] = previousAlerts[id] || [];
          checkedAt[id] = previousTimes[id];
        }
      }
    }
    const people = await profilesFor(rows.map(r => r.requester_id));
    if (token !== renderToken) return '';
    bloodRows = rows;
    bloodPeople = people;
    bloodAlerts = nextAlerts;
    responsesCheckedAt = checkedAt;
    unavailableResponses = unavailable;
    const shown = (r) => (isExpired(r) ? 'expired' : r.status);
    const s = state.blood.status;
    const list = rows;

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Patient</th><th>Hospital</th><th>Urgency</th><th>Raised</th><th>Donors</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((r) => {
    const alerts = bloodAlerts[r.id] || [];
    const accepted = alerts.filter((a) => a.status === 'accepted').length;
    return `<tr>
        <td><div class="cell-main">${esc(r.pet_name)} <span class="badge b-red">${esc(r.blood_group)}</span></div><div class="cell-sub">${esc(titleCase(r.species))}</div></td>
        <td><div>${esc(r.hospital_name)}</div><div class="cell-sub">${esc(r.hospital_city)}</div></td>
        <td>${badge(titleCase(r.urgency_level || 'critical'), r.urgency_level === 'routine' ? 'slate' : r.urgency_level === 'urgent' ? 'amber' : 'red')}</td>
        <td class="nowrap" title="${esc(fmtDateTime(r.created_at))}">${esc(ago(r.created_at))}</td>
        <td>${unavailableResponses.has(r.id) ? '<span role="status">Responses unavailable</span> <button class="btn btn-outline btn-sm" data-action="refresh">Retry</button>' : `${esc(alerts.length)} alerted<div class="cell-sub">${accepted ? `<span style="color:var(--green);font-weight:700">${esc(accepted)} accepted</span>` : 'none accepted'}</div>`}</td>
        <td>${statusBadge(shown(r))}</td>
        <td class="actions"><button class="btn btn-outline btn-sm" data-action="open-sos" data-id="${esc(r.id)}">Details</button></td>
      </tr>`;
  }).join('')}</tbody></table></div>`
      : emptyHtml('🩸', s === 'active' ? 'No active SOS requests' : 'Nothing here', 'Emergency blood requests raised in the app appear here.');

    return `<div class="toolbar">${tabsHtml('blood', 'status', [['active', 'Active'], ['fulfilled', 'Fulfilled'], ['expired', 'Expired'], ['closed', 'Closed'], ['all', 'All']], s, counts)}</div>
      <div class="card">${table}</div>${pager}`;
  }

  ACTIONS['open-sos'] = async (id) => {
    const r = bloodRows.find((x) => x.id === id);
    if (!r) return;
    const alerts = bloodAlerts[r.id] || [];
    const canContact = can('blood.contact');
    const donorIds = alerts.map((a) => a.donor_id).filter(Boolean);
    const donors = {};
    if (donorIds.length && can('blood.contact', 'blood.manage')) {
      const { data } = await sb.from('blood_donors')
        .select(`id, pet_name, blood_group, city${canContact ? ', emergency_contact' : ''}`).in('id', donorIds);
      (data || []).forEach((d) => { donors[d.id] = d; });
    }
    const requester = bloodPeople[r.requester_id];
    openModal({
      title: `${r.pet_name} needs ${r.blood_group}`,
      subtitle: `Raised ${fmtDateTime(r.created_at)} · expires ${fmtDateTime(r.expires_at)}`,
      wide: true,
      body: `
        <div class="detail-grid">
          <div class="detail"><div class="k">Hospital</div><div class="v">${esc(r.hospital_name)}, ${esc(r.hospital_city)}</div></div>
          <div class="detail"><div class="k">Hospital phone</div><div class="v">${r.hospital_contact ? `<a href="tel:${esc(r.hospital_contact)}">${esc(r.hospital_contact)}</a>` : '—'}</div></div>
          <div class="detail"><div class="k">Requested by</div><div class="v">${personCell(requester, r.requester_id)}</div></div>
          ${canContact ? `<div class="detail"><div class="k">Requester phone</div><div class="v">${requester?.phone ? `<a href="tel:${esc(requester.phone)}">${esc(requester.phone)}</a>` : '—'}</div></div>` : ''}
          <div class="detail"><div class="k">Urgency</div><div class="v">${esc(titleCase(r.urgency_level))}</div></div>
          <div class="detail"><div class="k">Status</div><div class="v">${statusBadge(isExpired(r) ? 'expired' : r.status)}</div></div>
        </div>
        <div class="section-title">${unavailableResponses.has(id) ? ('Responses unavailable' + (responsesCheckedAt[id] ? ' · last checked ' + fmtDateTime(responsesCheckedAt[id]) : '')) : `Donors alerted (${esc(alerts.length)})`}</div>
        ${alerts.length ? `<div class="list-rows">${alerts.map((a) => {
    const d = donors[a.donor_id];
    return `<div class="list-row"><span>🐾</span><div class="grow"><div class="cell-main">${esc(d?.pet_name || 'Donor')}</div>
          <div class="cell-sub">${esc(d ? `${d.blood_group} · ${d.city}` : '')}${a.responded_at ? ` · answered ${esc(ago(a.responded_at))}` : ''}</div></div>
          ${canContact && d?.emergency_contact ? `<a class="btn btn-ghost btn-sm" href="tel:${esc(d.emergency_contact)}">📞 ${esc(d.emergency_contact)}</a>` : ''}
          ${statusBadge(a.status)}</div>`;
  }).join('')}</div>` : unavailableResponses.has(id) ? '<p>Close and refresh to retry.</p>' : '<p class="note" style="margin:0">No donors were alerted. There may have been no eligible donor nearby.</p>'}`,
      foot: can('blood.manage') && r.status === 'active'
        ? '<button class="btn btn-danger-outline" data-action="m" data-id="close">Close request</button>' : '',
      handlers: {
        close: async (btn) => {
          const ok = await confirmBox({ title: 'Close this request?', message: 'Donors stop seeing it. Use this for duplicates, tests, or when the family says it is resolved. The family gets a notification with your reason.', confirmLabel: 'Close request', tone: 'danger', field: { label: 'Reason (the family sees this)', required: true } });
          if (ok == null) return;
          await busy(btn, async () => {
            await act('blood_request.close', r.id, { reason: ok });
            toast('Request closed.', 'success');
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  async function renderCalls() {
    const { rows, counts, pager } = await queuePage('donor_contact_escalations', 'blood', ['all', 'open', 'contacted', 'done'], 'status', '*', (query, status) =>
      status === 'done' ? query.in('status', ['closed', 'donor_declined', 'unreachable']) : query.eq('status', status));
    escalationRows = rows;
    const reqIds = [...new Set(rows.map((r) => r.request_id).filter(Boolean))];
    const donorIds = [...new Set(rows.map((r) => r.donor_id).filter(Boolean))];
    const requests = {};
    const donors = {};
    if (reqIds.length) (await sb.from('blood_requests').select('id, pet_name, blood_group, hospital_name, hospital_city, status').in('id', reqIds)).data?.forEach((x) => { requests[x.id] = x; });
    if (donorIds.length) (await sb.from('blood_donors').select(`id, pet_name, blood_group, city${can('blood.contact') ? ', emergency_contact' : ''}`).in('id', donorIds)).data?.forEach((x) => { donors[x.id] = x; });
    const people = await profilesFor(rows.flatMap((r) => [r.requester_id, r.donor_user_id]));
    rows.forEach((r) => { r._req = requests[r.request_id]; r._donor = donors[r.donor_id]; r._requester = people[r.requester_id]; r._owner = people[r.donor_user_id]; });

    const s = state.blood.status;
    const list = rows;

    const table = list.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Asked</th><th>For</th><th>Donor to call</th><th>Requester</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((r) => `<tr>
        <td class="nowrap" title="${esc(fmtDateTime(r.created_at))}">${esc(ago(r.created_at))}</td>
        <td>${r._req ? `<div class="cell-main">${esc(r._req.pet_name)} <span class="badge b-red">${esc(r._req.blood_group)}</span></div><div class="cell-sub">${esc(r._req.hospital_name)}, ${esc(r._req.hospital_city)}</div>` : '<span class="cell-sub">Request removed</span>'}</td>
        <td><div class="cell-main">${esc(r._donor?.pet_name || 'Donor')}</div><div class="cell-sub">${r._donor?.emergency_contact ? `<a href="tel:${esc(r._donor.emergency_contact)}">📞 ${esc(r._donor.emergency_contact)}</a>` : esc(r._owner?.full_name || '')}</div></td>
        <td>${personCell(r._requester, r.requester_id, (can('blood.contact') && r._requester?.phone) || undefined)}</td>
        <td>${statusBadge(r.status)}${r.staff_note ? `<div class="cell-sub cell-clip">${esc(r.staff_note)}</div>` : ''}</td>
        <td class="actions"><button class="btn btn-outline btn-sm" data-action="edit-call" data-id="${esc(r.id)}">Update</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('📞', s === 'open' ? 'No call requests waiting' : 'Nothing here', 'When a requester cannot reach a donor in the app, they can ask the team to call. Those requests land here.');

    return `<div class="toolbar">${tabsHtml('blood', 'status', [['open', 'Open'], ['contacted', 'Contacted'], ['done', 'Done'], ['all', 'All']], s, counts)}</div>
      <div class="card">${table}</div>${pager}
      ${can('blood.contact') ? '' : '<p class="note">Phone numbers are shown only to roles with the blood.contact permission.</p>'}`;
  }

  ACTIONS['edit-call'] = (id) => {
    const r = escalationRows.find((x) => x.id === id);
    if (!r) return;
    openModal({
      title: 'Update call request',
      subtitle: r._req ? `${r._req.pet_name} · ${r._req.blood_group} · ${r._req.hospital_name}` : '',
      body: `
        ${r.note ? `<div class="field"><label>Requester’s note</label><div class="quote">${esc(r.note)}</div></div>` : ''}
        <div class="field"><label for="callStatus">Outcome</label>
          <select class="select" id="callStatus">${[['open', 'Open — not called yet'], ['contacted', 'Contacted — donor is helping'], ['donor_declined', 'Donor declined'], ['unreachable', 'Could not reach donor'], ['closed', 'Closed']]
    .map(([v, l]) => `<option value="${v}" ${v === r.status ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
        <div class="field"><label for="callNote">Staff note</label>
          <textarea class="textarea" id="callNote" placeholder="Who you spoke to, what was agreed">${esc(r.staff_note || '')}</textarea></div>
        ${r.handled_by ? `<p class="note" style="margin:0">Last updated by ${esc(r.handled_by)} ${esc(ago(r.handled_at))}.</p>` : ''}`,
      foot: '<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">Save</button>',
      handlers: {
        save: async (btn) => {
          await busy(btn, async () => {
            await act('escalation.update', r.id, { status: $('#callStatus').value, staff_note: $('#callNote').value.trim() || null });
            closeModal();
            toast('Call request updated.', 'success');
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  async function renderDonors() {
    const contact = can('blood.contact');
    const term = searchTerm(state.blood.q);
    let query = sb.from('blood_donors')
      .select(`id, pet_name, species, breed, blood_group, city, area, is_available, last_donation_at, user_id, created_at${contact ? ', emergency_contact' : ''}`, { count: 'exact' });
    if (term) query = query.or(ilikeAny(['pet_name', 'breed', 'blood_group', 'city', 'area'], term));
    // Every donor can be reached a page at a time (it used to stop at 500).
    const { rows, total } = await pageOf(query.order('created_at', { ascending: false }).order('id'), state.blood.page || 0);
    const people = await profilesFor(rows.map((d) => d.user_id));
    const resting = (d) => d.last_donation_at && (Date.now() - new Date(d.last_donation_at)) < 90 * 864e5;
    const table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Donor</th><th>Blood group</th><th>City</th><th>Availability</th><th class="hide-sm">Owner</th>${contact ? '<th>Contact</th>' : ''}</tr></thead><tbody>
      ${rows.map((d) => `<tr>
        <td><div class="cell-main">${esc(d.pet_name)}</div><div class="cell-sub">${esc(d.breed || titleCase(d.species))}</div></td>
        <td><span class="badge b-red">${esc(d.blood_group)}</span></td>
        <td>${esc(d.city)}${d.area ? `<div class="cell-sub">${esc(d.area)}</div>` : ''}</td>
        <td>${resting(d) ? `${badge('Resting', 'amber')}<div class="cell-sub">until ${esc(fmtDate(new Date(new Date(d.last_donation_at).getTime() + 90 * 864e5)))}</div>` : d.is_available ? badge('Available', 'green') : badge('Paused', 'slate')}</td>
        <td class="hide-sm">${personCell(people[d.user_id], d.user_id)}</td>
        ${contact ? `<td>${d.emergency_contact ? `<a href="tel:${esc(d.emergency_contact)}">${esc(d.emergency_contact)}</a>` : '—'}</td>` : ''}
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🐾', term ? 'No matching donors' : 'No registered donors', term ? 'Try a pet name, blood group or city.' : 'Pets registered as blood donors in the app appear here.');
    return `<div class="toolbar">${searchBox('blood', 'Search pet, blood group or city')}</div><div class="card">${table}</div>${pagerHtml('blood', state.blood.page || 0, total)}`;
  }
  AFTER.blood = () => wireSearch('blood');

  // ════════════════════════════════════════════════════════════════════════════
  // "Opens" picker for banners and pop-ups: an app screen, a shop product, a web
  // page or nothing. Stores the same route_url string the app already reads
  // (an app path, opened with context.push, or an https:// link).
  // ════════════════════════════════════════════════════════════════════════════
  const LINK_SCREENS = [
    ['/shop', 'Shop'],
    ['/subscriptions', 'Subscriptions'],
    ['/lost-found', 'Lost & Found'],
    ['/pet-services', 'Pet Services'],
    ['/stores', 'Store Finder (build 10 and later)'],
    ['/blood-bank', 'Blood Bank'],
    ['/pet-match', 'Pet Match'],
    ['/my-pet', 'My pets'],
    ['/account/orders', 'My orders'],
    ['/doggyji', 'Doggy Ji chat'],
    ['/home', 'Home'],
  ];
  // Uses SHOP_ENDPOINT / SHOP_TOKEN (Promotions, below): the shop's public,
  // read-only catalog.
  let shopProductsCache = null;

  /**
   * The store's products as [numeric id, title], loaded once: every page of
   * 250 (Shopify's most per request), up to 5,000. It stopped at the first
   * 250, so later products could not be picked.
   */
  async function shopProducts() {
    if (shopProductsCache) return shopProductsCache;
    const nodes = [];
    let after = null;
    for (let i = 0; i < 20; i++) {
      const res = await fetch(SHOP_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Storefront-Access-Token': SHOP_TOKEN },
        body: JSON.stringify({
          query: `query($after: String) { products(first: 250, after: $after, sortKey: TITLE) {
            nodes { id title availableForSale } pageInfo { hasNextPage endCursor } } }`,
          variables: { after },
        }),
      });
      const body = await res.json();
      const page = body?.data?.products;
      if (!res.ok || !Array.isArray(page?.nodes)) throw new Error('Could not load the shop products.');
      nodes.push(...page.nodes);
      if (!page.pageInfo?.hasNextPage) break;
      after = page.pageInfo.endCursor;
    }
    // The app's product page is /shop/<numeric id> (gid://shopify/Product/123 → 123).
    shopProductsCache = nodes.map((n) => [String(n.id).split('/').pop(), n.title + (n.availableForSale ? '' : ' (sold out)')]);
    return shopProductsCache;
  }

  /** Which kind of link a stored route_url is. */
  function linkKind(v) {
    if (!v) return { kind: '' };
    if (LINK_SCREENS.some(([path]) => path === v)) return { kind: v };
    const m = /^\/shop\/(\d+)$/.exec(v);
    if (m) return { kind: '__product', product: m[1] };
    if (/^https:\/\//i.test(v)) return { kind: '__web', web: v };
    return { kind: '__other', other: v };
  }

  /** The picker's fields; `noneLabel` names the "opens nothing" choice. */
  function linkPickerHtml(prefix, value, noneLabel) {
    const k = linkKind(value);
    const o = (val, label) => `<option value="${esc(val)}" ${k.kind === val ? 'selected' : ''}>${esc(label)}</option>`;
    return `<select class="select" id="${prefix}Kind">
        ${o('', noneLabel)}
        <optgroup label="App screens">${LINK_SCREENS.map(([path, label]) => o(path, label)).join('')}</optgroup>
        <optgroup label="More">${o('__product', 'A product…')}${o('__web', 'A web page…')}${k.kind === '__other' ? o('__other', `Other: ${k.other}`) : ''}</optgroup>
      </select>
      <div id="${prefix}ProductWrap" ${k.kind === '__product' ? '' : 'hidden'} style="margin-top:8px">
        <input class="input" id="${prefix}ProductFind" placeholder="Search products">
        <select class="select" id="${prefix}Product" size="6" style="margin-top:6px;height:auto">
          ${k.product ? `<option value="${esc(k.product)}" selected>Product ${esc(k.product)}</option>` : ''}</select>
        <span class="hint" id="${prefix}ProductNote">Loading the shop's products…</span>
      </div>
      <input class="input" id="${prefix}Web" ${k.kind === '__web' ? '' : 'hidden'} style="margin-top:8px" placeholder="https://www.doggyji.com/…" value="${esc(k.web || '')}">
      <input type="hidden" id="${prefix}Other" value="${esc(k.other || '')}">`;
  }

  /** Shows the right extra field and loads products when needed. */
  function linkPickerWire(prefix, onChange = () => {}) {
    const kind = document.getElementById(`${prefix}Kind`);
    const wrap = document.getElementById(`${prefix}ProductWrap`);
    const web = document.getElementById(`${prefix}Web`);
    const list = document.getElementById(`${prefix}Product`);
    const find = document.getElementById(`${prefix}ProductFind`);
    const note = document.getElementById(`${prefix}ProductNote`);
    let all = [];
    const fill = () => {
      const q = find.value.trim().toLowerCase();
      const keep = list.value;
      const rows = all.filter(([, title]) => !q || title.toLowerCase().includes(q));
      list.innerHTML = rows.map(([id, title]) => `<option value="${esc(id)}" ${id === keep ? 'selected' : ''}>${esc(title)}</option>`).join('');
      note.textContent = rows.length ? `${rows.length} product${rows.length === 1 ? '' : 's'}. Pick one.` : 'No product matches.';
    };
    const load = async () => {
      if (all.length) return;
      try {
        all = await shopProducts();
        fill();
      } catch (e) {
        note.textContent = 'Could not load the shop products. Check the connection and pick "A product…" again.';
      }
    };
    const sync = () => {
      wrap.hidden = kind.value !== '__product';
      web.hidden = kind.value !== '__web';
      if (kind.value === '__product') load();
      onChange();
    };
    kind.addEventListener('change', sync);
    find.addEventListener('input', fill);
    list.addEventListener('change', onChange);
    web.addEventListener('input', onChange);
    if (kind.value === '__product') load();
  }

  /** The route_url to save, or an error message. */
  function linkPickerRead(prefix) {
    const kind = document.getElementById(`${prefix}Kind`).value;
    if (kind === '') return { value: null };
    if (kind === '__product') {
      const id = document.getElementById(`${prefix}Product`).value;
      return id ? { value: `/shop/${id}` } : { error: 'Pick a product, or choose another option under "Opens".' };
    }
    if (kind === '__web') {
      const url = document.getElementById(`${prefix}Web`).value.trim();
      return /^https:\/\/[^\s]+\.[^\s]+/i.test(url) ? { value: url } : { error: 'Enter a web address starting with https://' };
    }
    if (kind === '__other') return { value: document.getElementById(`${prefix}Other`).value || null };
    return { value: kind };
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Home banners
  // ════════════════════════════════════════════════════════════════════════════
  let bannerRows = [];

  function bannerState(b) {
    const now = Date.now();
    if (!b.is_active) return ['Draft', 'slate'];
    if (b.starts_at && new Date(b.starts_at) > now) return ['Scheduled', 'blue'];
    if (b.ends_at && new Date(b.ends_at) < now) return ['Ended', 'slate'];
    return ['Live', 'green'];
  }

  /**
   * A banner as the app draws it (promo_carousel.dart): the picture at 2 : 1
   * under a dark shade, white title and subtitle, and a button only when the
   * banner opens something. The app has no background or text colour of its
   * own: the portal used to offer both, and the app ignored them.
   */
  function bannerPreview(b) {
    const img = safeUrl(b.image_url);
    const opens = !!b.route_url;
    // No title or subtitle: the picture is shown as it is, without the dark
    // shade (the app does the same from build 8).
    const plain = !b.title && !b.subtitle;
    return `<div class="banner-preview${plain ? ' plain' : ''}">${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : ''}
      ${b.title ? `<h4>${esc(b.title)}</h4>` : ''}${b.subtitle ? `<p>${esc(b.subtitle)}</p>` : ''}
      ${b.cta_text && opens ? `<span class="cta">${esc(b.cta_text)}</span>` : ''}</div>`;
  }

  RENDER.banners = async () => {
    const rows = await q(sb.from('promo_banners').select('*').order('sort_order', { ascending: true }).order('created_at', { ascending: false }));
    bannerRows = rows;
    const live = rows.filter((b) => bannerState(b)[0] === 'Live').length;
    const grid = rows.length ? `<div class="banner-grid">${rows.map((b) => {
      const [label, tone] = bannerState(b);
      return `<div class="card banner-card">${bannerPreview(b)}
        <div class="banner-meta">${badge(label, tone)}<span class="cell-sub">#${esc(b.sort_order ?? 0)}${b.ends_at ? ` · until ${esc(fmtDate(b.ends_at))}` : ''}</span>
          <span class="actions"><button class="btn btn-outline btn-sm" data-action="edit-banner" data-id="${esc(b.id)}">Edit</button>
          <button class="btn btn-ghost btn-sm" data-action="delete-banner" data-id="${esc(b.id)}">Delete</button></span></div></div>`;
    }).join('')}</div>`
      : `<div class="card">${emptyHtml('🖼️', 'No banners', 'With no live banners the app shows no carousel at all. Add one to promote an offer or product.')}</div>`;
    return `<div class="toolbar"><p class="cell-sub grow">${esc(live)} live · lower numbers show first. Only offers that really exist in the shop should go here.</p>
      <button class="btn btn-primary" data-action="edit-banner" data-id="new">+ New banner</button></div>${grid}`;
  };

  const toLocalInput = (v) => {
    if (!v) return '';
    const d = new Date(v);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  ACTIONS['edit-banner'] = (id) => {
    const b = id === 'new'
      ? { title: '', subtitle: '', image_url: '', cta_text: 'Shop now', route_url: '/shop', sort_order: (bannerRows.length + 1) * 10, is_active: false }
      : { ...bannerRows.find((x) => x.id === id) };
    if (!b) return;

    const read = () => ({
      title: $('#bnTitle').value.trim(),
      subtitle: $('#bnSubtitle').value.trim() || null,
      image_url: $('#bnImage').value.trim(),
      route_url: linkPickerRead('bnRoute').value ?? null,
      // A button only on a banner that opens something (as the app draws it).
      cta_text: (linkPickerRead('bnRoute').value && $('#bnCta').value.trim()) || null,
      sort_order: Number($('#bnOrder').value) || 0,
      is_active: $('#bnActive').checked,
      starts_at: $('#bnStart').value ? new Date($('#bnStart').value).toISOString() : null,
      ends_at: $('#bnEnd').value ? new Date($('#bnEnd').value).toISOString() : null,
    });

    openModal({
      title: id === 'new' ? 'New banner' : 'Edit banner',
      wide: true,
      body: `
        <div id="bnPreview" class="banner-edit-preview">${bannerPreview(b)}</div>
        <div class="field-row">
          <div class="field"><label for="bnTitle">Title <span class="hint">(optional; leave empty when the picture has its own words)</span></label><input class="input" id="bnTitle" maxlength="60" value="${esc(b.title)}"></div>
          <div class="field"><label for="bnSubtitle">Subtitle</label><input class="input" id="bnSubtitle" maxlength="90" value="${esc(b.subtitle || '')}"></div>
        </div>
        <div class="field"><label for="bnFile">Image *</label>
          <div class="image-drop"><img id="bnThumb" src="${esc(safeUrl(b.image_url))}" alt="" ${safeUrl(b.image_url) ? '' : 'hidden'}>
            <div class="grow"><input type="file" id="bnFile" accept="image/png,image/jpeg,image/webp">
            <div class="hint">PNG, JPG or WebP, up to 2 MB. The app shows it at 2 : 1 (e.g. 1536 × 768), under the title in white (if there is one).</div></div></div>
          <input class="input" id="bnImage" placeholder="…or paste an https:// image URL" value="${esc(b.image_url || '')}" style="margin-top:8px"></div>
        <div class="field-row">
          <div class="field"><label for="bnRouteKind">Opens when tapped</label>${linkPickerHtml('bnRoute', b.route_url || '', 'Nothing (picture only)')}
            <span class="hint">Tapping anywhere on the banner opens it.</span></div>
          <div class="field"><label for="bnCta">Button text (optional)</label><input class="input" id="bnCta" maxlength="24" value="${esc(b.cta_text || '')}" ${b.route_url ? '' : 'disabled'}>
            <span class="hint" id="bnCtaHint">${b.route_url ? 'Leave empty for no button.' : 'A banner that opens nothing has no button.'}</span></div>
        </div>
        <div class="field-row">
          <div class="field"><label for="bnStart">Show from</label><input class="input" type="datetime-local" id="bnStart" value="${esc(toLocalInput(b.starts_at))}"></div>
          <div class="field"><label for="bnEnd">Show until</label><input class="input" type="datetime-local" id="bnEnd" value="${esc(toLocalInput(b.ends_at))}"></div>
        </div>
        <div class="field-row">
          <div class="field"><label for="bnOrder">Order</label><input class="input" type="number" id="bnOrder" value="${esc(b.sort_order ?? 0)}"></div>
          <div class="field" style="justify-content:flex-end"><label class="check"><input type="checkbox" id="bnActive" ${b.is_active ? 'checked' : ''}> Active (shown in the app)</label></div>
        </div>`,
      foot: '<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">Save banner</button>',
      handlers: {
        save: async (btn) => {
          const fields = read();
          const link = linkPickerRead('bnRoute');
          if (link.error) { toast(link.error, 'warning'); return; }
          if (!safeUrl(fields.image_url)) { toast('Add an image (upload one or paste an https:// URL).', 'warning'); return; }
          if (fields.starts_at && fields.ends_at && fields.ends_at <= fields.starts_at) { toast('“Show until” must be after “Show from”.', 'warning'); return; }
          await busy(btn, async () => {
            await act('banner.save', id, { banner: fields });
            closeModal();
            toast('Banner saved.', 'success');
            renderCurrent();
          });
        },
      },
    });

    const repaint = () => { $('#bnPreview').innerHTML = bannerPreview(read()); };
    linkPickerWire('bnRoute', () => {
      const opens = !!linkPickerRead('bnRoute').value;
      $('#bnCta').disabled = !opens;
      $('#bnCtaHint').textContent = opens ? 'Leave empty for no button.' : 'A banner that opens nothing has no button.';
      repaint();
    });
    ['bnTitle', 'bnSubtitle', 'bnCta', 'bnImage'].forEach((f) => document.getElementById(f).addEventListener('input', repaint));
    const setThumb = (url) => { $('#bnThumb').src = url; $('#bnThumb').hidden = !url; };
    $('#bnImage').addEventListener('change', () => setThumb(safeUrl($('#bnImage').value.trim())));
    $('#bnFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('Use a PNG, JPG or WebP image.', 'warning'); return; }
      if (file.size > 2 * 1024 * 1024) { toast('That image is over 2 MB. Please use a smaller one.', 'warning'); return; }
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[file.type];
      const path = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${ext}`;
      toast('Uploading image…');
      const { error } = await sb.storage.from('promo-banners').upload(path, file, { contentType: file.type, upsert: false });
      if (error) { toast('Could not upload the image.', 'error'); return; }
      // Record who uploaded it (the Storage policy already required
      // banners.manage for the upload itself).
      act('banner.image_uploaded', 'new', { path }).catch(() => {});
      const { data } = sb.storage.from('promo-banners').getPublicUrl(path);
      $('#bnImage').value = data.publicUrl;
      setThumb(data.publicUrl);
      repaint();
      toast('Image uploaded.', 'success');
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Pop-ups (app_popups): one picture shown once when the app opens
  // ════════════════════════════════════════════════════════════════════════════
  let popupRows = [];
  // Shown on the page and in the form; the app draws the picture at 9 : 16.
  const POPUP_SIZE_HINT = 'Phone-screen shape, 1080 × 1920 px (9 : 16). JPG or WebP, ideally under 800 KB (2 MB at most). '
    + 'Keep words and logos away from the edges and the top-right corner, where the ✕ sits.';

  // The ✕ marks where the app puts its close button. Only in the editor, and
  // labelled: on the list it looked like a delete button that did nothing.
  function popupPreview(p, { showClose = false } = {}) {
    const img = safeUrl(p.image_url);
    return `<div class="popup-preview">${img ? `<img src="${esc(img)}" alt="">` : '<span class="cell-sub">No picture yet</span>'}
      ${showClose ? '<span class="popup-x" aria-hidden="true" title="Where the app shows its close button">✕</span>' : ''}</div>
      ${showClose ? '<div class="hint" style="margin-top:6px">✕ shows where the app puts its close button. Keep text away from that corner.</div>' : ''}`;
  }

  RENDER.popups = async () => {
    const rows = await q(sb.from('app_popups').select('*').order('created_at', { ascending: false }));
    popupRows = rows;
    const live = rows.filter((p) => bannerState(p)[0] === 'Live');
    const grid = rows.length ? `<div class="popup-grid">${rows.map((p) => {
      const [label, tone] = bannerState(p);
      return `<div class="card popup-card">${popupPreview(p)}
        <div class="banner-meta"><div class="grow"><div class="cell-main">${esc(p.title)}</div>
          <div>${badge(label, tone)} <span class="cell-sub">${p.route_url ? `opens ${esc(p.route_url)}` : 'no link'}${p.ends_at ? ` · until ${esc(fmtDate(p.ends_at))}` : ''}</span></div></div>
          <span class="actions"><button class="btn btn-outline btn-sm" data-action="edit-popup" data-id="${esc(p.id)}">Edit</button>
          <button class="btn btn-ghost btn-sm" data-action="delete-popup" data-id="${esc(p.id)}">Delete</button></span></div></div>`;
    }).join('')}</div>`
      : `<div class="card">${emptyHtml('📣', 'No pop-ups', 'Add one for a sale or an event. Each person sees it once, the next time they open the app.')}</div>`;
    return `<div class="toolbar"><p class="cell-sub grow">${esc(live.length)} live${live.length > 1 ? ' · only the newest live one is shown' : ''} · each person sees a pop-up once.</p>
      <button class="btn btn-primary" data-action="edit-popup" data-id="new">+ New pop-up</button></div>
      <p class="note" style="margin-top:0">Picture size: ${esc(POPUP_SIZE_HINT)}</p>${grid}`;
  };

  ACTIONS['edit-popup'] = (id) => {
    const p = id === 'new'
      ? { title: '', image_url: '', route_url: '/shop', is_active: false }
      : { ...popupRows.find((x) => x.id === id) };
    if (!p) return;

    const read = () => ({
      title: $('#puTitle').value.trim(),
      image_url: $('#puImage').value.trim(),
      route_url: linkPickerRead('puRoute').value ?? null,
      is_active: $('#puActive').checked,
      starts_at: $('#puStart').value ? new Date($('#puStart').value).toISOString() : null,
      ends_at: $('#puEnd').value ? new Date($('#puEnd').value).toISOString() : null,
    });

    openModal({
      title: id === 'new' ? 'New pop-up' : 'Edit pop-up',
      wide: true,
      body: `
        <div class="popup-edit">
          <div id="puPreview">${popupPreview(p, { showClose: true })}</div>
          <div class="grow">
            <div class="field"><label for="puTitle">Title * <span class="hint">(for staff, and read aloud to blind users)</span></label>
              <input class="input" id="puTitle" maxlength="80" value="${esc(p.title)}" placeholder="e.g. Diwali sale: 20% off treats"></div>
            <div class="field"><label for="puFile">Picture *</label>
              <input type="file" id="puFile" accept="image/jpeg,image/webp,image/png">
              <div class="hint">${esc(POPUP_SIZE_HINT)}</div>
              <input class="input" id="puImage" placeholder="…or paste an https:// image URL" value="${esc(p.image_url || '')}" style="margin-top:8px"></div>
            <div class="field"><label for="puRouteKind">Opens when tapped</label>${linkPickerHtml('puRoute', p.route_url || '', 'Nothing (picture only)')}</div>
          </div>
        </div>
        <div class="field-row">
          <div class="field"><label for="puStart">Show from</label><input class="input" type="datetime-local" id="puStart" value="${esc(toLocalInput(p.starts_at))}"></div>
          <div class="field"><label for="puEnd">Show until</label><input class="input" type="datetime-local" id="puEnd" value="${esc(toLocalInput(p.ends_at))}"></div>
        </div>
        <label class="check"><input type="checkbox" id="puActive" ${p.is_active ? 'checked' : ''}> Active (shown in the app)</label>`,
      foot: '<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">Save pop-up</button>',
      handlers: {
        save: async (btn) => {
          const fields = read();
          const link = linkPickerRead('puRoute');
          if (link.error) { toast(link.error, 'warning'); return; }
          if (!fields.title) { toast('Add a title.', 'warning'); return; }
          if (!safeUrl(fields.image_url) || !/^https:\/\//i.test(fields.image_url)) { toast('Add a picture (upload one or paste an https:// URL).', 'warning'); return; }
          if (fields.route_url && !/^(\/[A-Za-z0-9]|https:\/\/)/.test(fields.route_url)) { toast('“Opens” must be an app screen such as /shop, or an https:// link.', 'warning'); return; }
          if (fields.starts_at && fields.ends_at && fields.ends_at <= fields.starts_at) { toast('“Show until” must be after “Show from”.', 'warning'); return; }
          await busy(btn, async () => {
            await act('popup.save', id, { popup: fields });
            closeModal();
            toast('Pop-up saved.', 'success');
            renderCurrent();
          });
        },
      },
    });

    const repaint = () => { $('#puPreview').innerHTML = popupPreview(read(), { showClose: true }); };
    $('#puImage').addEventListener('change', repaint);
    linkPickerWire('puRoute');
    $('#puFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('Use a JPG, WebP or PNG image.', 'warning'); return; }
      if (file.size > 2 * 1024 * 1024) { toast('That image is over 2 MB. Please use a smaller one.', 'warning'); return; }
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[file.type];
      const path = `popups/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${ext}`;
      toast('Uploading picture…');
      const { error } = await sb.storage.from('promo-banners').upload(path, file, { contentType: file.type, upsert: false });
      if (error) { toast('Could not upload the picture.', 'error'); return; }
      act('banner.image_uploaded', 'new', { path }).catch(() => {});
      const { data } = sb.storage.from('promo-banners').getPublicUrl(path);
      $('#puImage').value = data.publicUrl;
      repaint();
      // A gentle nudge when the shape is off: the app crops to 9 : 16.
      const probe = new Image();
      probe.onload = () => {
        const ratio = probe.naturalWidth / probe.naturalHeight;
        if (Math.abs(ratio - 0.5625) > 0.05) {
          toast(`Uploaded, but it is ${probe.naturalWidth} × ${probe.naturalHeight}. The app shows 9 : 16 (e.g. 1080 × 1920), so the edges will be cut.`, 'warning');
        } else {
          toast('Picture uploaded.', 'success');
        }
      };
      probe.src = data.publicUrl;
    });
  };

  ACTIONS['delete-popup'] = async (id, btn) => {
    const p = popupRows.find((x) => x.id === id);
    if (!p) return;
    const ok = await confirmBox({ title: `Delete “${p.title}”?`, message: 'It will not be shown again. To pause it instead, edit it and turn Active off.', confirmLabel: 'Delete', tone: 'danger' });
    if (ok == null) return;
    await busy(btn, async () => {
      await act('popup.delete', id);
      toast('Pop-up deleted.', 'success');
      renderCurrent();
    });
  };

  ACTIONS['delete-banner'] = async (id, btn) => {
    const b = bannerRows.find((x) => x.id === id);
    if (!b) return;
    const ok = await confirmBox({ title: `Delete “${b.title}”?`, message: 'It disappears from the app. This cannot be undone — to hide it for now, edit it and turn Active off instead.', confirmLabel: 'Delete', tone: 'danger' });
    if (ok == null) return;
    await busy(btn, async () => {
      await act('banner.delete', id);
      toast('Banner deleted.', 'success');
      renderCurrent();
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Notifications (announcements)
  // ════════════════════════════════════════════════════════════════════════════
  // Screens an announcement may open. The database (announcement_link_ok) and
  // the app accept only these.
  const ANNOUNCE_LINKS = [
    ['', 'Notifications inbox'],
    ['/home', 'Home'],
    ['/shop', 'Shop'],
    ['/stores', 'Store Finder (build 10 and later)'],
    ['/pet-match', 'Pet Match'],
    ['/pet-care', 'Pet Care'],
    ['/blood-bank', 'Blood bank'],
    ['/pet-services', 'Pet services'],
    ['/my-pet', 'My pets'],
    ['/subscriptions', 'Subscriptions'],
    ['/doggyji', 'Doggy Ji chat'],
  ];
  const AUDIENCES = [
    ['all', 'Everyone'],
    ['city', 'People in one city'],
    ['donors', 'Registered blood donors'],
    ['user', 'One person'],
  ];
  const GROUP_LIMIT = 3;
  const blankAnnouncement = () => ({ title: '', body: '', audience: 'all', audience_value: '', link: '' });
  let announceDraft = blankAnnouncement();

  function audienceLabel(a, v) {
    if (a === 'city') return `People in ${v || '?'}`;
    if (a === 'user') return `One person (${v || '?'})`;
    return (AUDIENCES.find(([k]) => k === a) || [a, titleCase(a)])[1];
  }

  function pushPreview(d) {
    return `<div class="push-preview"><div class="push-head"><span class="push-app">🐾</span><span>Doggy Ji</span><span class="grow"></span><span>now</span></div>
      <div class="push-title">${esc(d.title || 'Title')}</div><div class="push-body">${esc(d.body || 'Your message appears here.')}</div></div>`;
  }

  RENDER.announce = async () => {
    // History a page at a time (it stopped at the newest 50); the 24-hour
    // limit is counted on its own, not from whatever page is open.
    const page = state.announce.page || 0;
    const dayAgo = new Date(Date.now() - 864e5).toISOString();
    const finishedStatuses = ['completed', 'cancelled'];
    const [{ rows, total }, used, schedules, finished] = await Promise.all([
      pageOf(sb.from('admin_broadcasts').select('*', { count: 'exact' }).order('created_at', { ascending: false }).order('id'), page),
      countOf('admin_broadcasts', (b) => b.neq('audience', 'user').neq('status', 'failed').gt('created_at', dayAgo)),
      // Running, paused and failed schedules always; finished ones on request.
      q(sb.from('message_schedules').select('*')
        .not('status', 'in', `(${(state.announce.finished ? [] : finishedStatuses).join(',') || 'none'})`)
        .order('created_at', { ascending: false }).limit(200)),
      countOf('message_schedules', (b) => b.in('status', finishedStatuses)),
    ]);
    const d = announceDraft;
    const opt = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('');

    const form = `<div class="card card-pad">
      <div class="field-row">
        <div class="field"><label for="anAudience">Send to</label><select class="select" id="anAudience">${opt(AUDIENCES, d.audience)}</select></div>
        <div class="field" id="anValueField" ${d.audience === 'city' || d.audience === 'user' ? '' : 'hidden'}>
          <label for="anValue" id="anValueLabel">${d.audience === 'user' ? 'Username or user id' : 'City'}</label>
          <input class="input" id="anValue" maxlength="80" value="${esc(d.audience_value)}" placeholder="${d.audience === 'user' ? 'Type a name, @username, email or phone' : 'e.g. Bengaluru'}"></div>
      </div>
      <div class="field"><label for="anTitle">Title * <span class="cell-sub" id="anTitleCount"></span></label>
        <input class="input" id="anTitle" maxlength="65" value="${esc(d.title)}" placeholder="e.g. New: Ragi Shots Mini"></div>
      <div class="field"><label for="anBody">Message * <span class="cell-sub" id="anBodyCount"></span></label>
        <textarea class="textarea" id="anBody" maxlength="240" placeholder="What do you want people to know?">${esc(d.body)}</textarea></div>
      <div class="field"><label for="anLink">Tapping it opens</label><select class="select" id="anLink">${opt(ANNOUNCE_LINKS, d.link)}</select></div>
      <p class="cell-sub" id="anReach">Check the reach before sending.</p>
      <div class="toolbar" style="margin:12px 0 0">
        <button class="btn btn-outline" data-action="announce-preview">Check reach</button>
        <span class="grow"></span>
        <button class="btn btn-primary" data-action="announce-send">Send announcement now</button>
      </div>
      <div class="section-title">Schedule for later</div>
      <div class="field"><label for="anStart">First send · India time (Asia/Kolkata)</label><input class="input" id="anStart" type="datetime-local"></div>
      <div class="field-row">
        <div class="field"><label for="anRepeat">Repeat</label><select class="select" id="anRepeat"><option value="once">Once</option><option value="daily">Daily</option><option value="weekly">Weekly</option></select></div>
        <div class="field" id="anEndField" hidden><label for="anEnd">Last day (end date)</label><input class="input" id="anEnd" type="date"></div>
      </div>
      <p class="cell-sub" id="anPlan"></p>
      <p class="note">Audience and permissions are checked when due. Group limits still apply. Missed times after downtime are skipped; delivery may take several minutes. Promotions in Doggy Ji chat are still sent separately.</p>
      <div class="toolbar"><button class="btn btn-outline" data-action="announce-schedule">Review and schedule</button>
      </div>
      <p class="note">Group announcements used in the last 24 hours: ${esc(used)} of ${GROUP_LIMIT}. Messages to one person are not limited.
        People who turned off “News &amp; announcements” in the app get the inbox message without a push. Suspended accounts get nothing.</p>
    </div>`;

    const preview = `<div class="card card-pad"><div class="section-title" style="margin-top:0">Preview</div><div id="anPreview">${pushPreview(d)}</div>
      <p class="note">Every recipient also finds it in the app under Notifications, even if the push does not reach their phone.</p></div>`;

    const history = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Sent</th><th>Announcement</th><th>Audience</th><th>Reach</th><th>Status</th><th class="hide-sm">By</th></tr></thead><tbody>
      ${rows.map((r) => `<tr>
        <td class="nowrap">${esc(fmtDateTime(r.created_at))}</td>
        <td><div class="cell-main">${esc(r.title)}</div><div class="cell-sub">${esc(r.body)}</div></td>
        <td>${esc(audienceLabel(r.audience, r.audience_value))}</td>
        <td class="nowrap">${esc(r.recipients)} in inbox<div class="cell-sub">${esc(r.delivered)} of ${esc(r.devices)} phones${r.failed ? ` · ${esc(r.failed)} failed` : ''}</div></td>
        <td>${badge(titleCase(r.status), { sent: 'green', sending: 'amber', failed: 'red' }[r.status] || 'slate')}</td>
        <td class="hide-sm cell-sub">${esc(r.sent_by)}</td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('📣', 'Nothing sent yet', 'Announcements you send appear here with how many people they reached.');

    const scheduleList = schedules.map((r) => `<div class="card card-pad">
      <strong>${esc(r.payload?.title)}</strong> · ${esc(r.status)}
      <p>To ${esc(audienceLabel(r.payload?.audience, r.payload?.audience_value).replace(/^\w/, (c) => c.toLowerCase()))} · ${esc(new Date(r.next_run_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))} IST · ${esc(r.recurrence)} · ${esc(r.remaining_runs)} sends left</p>
      ${r.last_error ? `<p role="alert">${esc(r.last_error)}</p>` : ''}
      ${['active', 'paused'].includes(r.status) ? `<button class="btn btn-outline" data-action="schedule-${r.status === 'active' ? 'pause' : 'resume'}" data-id="${esc(r.id)}">${r.status === 'active' ? 'Pause' : 'Resume'}</button>
      <button class="btn btn-outline" data-action="schedule-cancel" data-id="${esc(r.id)}">Cancel future sends</button>` : ''}
      </div>`).join('') || '<p>No scheduled announcements.</p>';
    const finishedToggle = finished
      ? `<button class="btn btn-ghost btn-sm" data-action="schedules-finished">${state.announce.finished ? 'Hide finished' : `Show finished (${esc(finished)})`}</button>` : '';
    return `<div class="grid-2">${form}${preview}</div><div class="toolbar"><div class="section-title grow" style="margin:0">Scheduled announcements</div>${finishedToggle}</div>${scheduleList}
      <div class="section-title">Sent</div><div class="card">${history}</div>${pagerHtml('announce', page, total)}`;
  };

  ACTIONS['schedules-finished'] = () => {
    state.announce.finished = !state.announce.finished;
    renderCurrent();
  };

  function readAnnouncement() {
    announceDraft = {
      title: $('#anTitle').value.trim(),
      body: $('#anBody').value.trim(),
      audience: $('#anAudience').value,
      audience_value: $('#anValue').value.trim(),
      link: $('#anLink').value,
    };
    return announceDraft;
  }

  function announcementProblem(d) {
    if (!d.title) return 'Add a title.';
    if (!d.body) return 'Add a message.';
    if (d.audience === 'city' && !d.audience_value) return 'Enter the city.';
    if (d.audience === 'user' && !d.audience_value) return 'Enter the username or user id.';
    return null;
  }

  /**
   * Live suggestions under a "One person" field: typing part of a name,
   * @username, email or phone lists matching app users; picking one fills in
   * @username (or the user id when there is none), which the server reads.
   * Only while `isPerson()` says the field is asking for a person.
   */
  function attachUserSuggest(inputId, isPerson) {
    const input = document.getElementById(inputId);
    if (!input || input.dataset.suggest) return;
    input.dataset.suggest = '1';
    input.setAttribute('autocomplete', 'off');
    // The input and its list get their own wrapper, so the list opens just
    // below the input. Placed in the field itself (a flex column), it sat at
    // the top of the field and covered the input.
    const wrap = document.createElement('div');
    wrap.className = 'suggest-wrap';
    input.insertAdjacentElement('beforebegin', wrap);
    wrap.appendChild(input);
    const box = document.createElement('div');
    box.className = 'suggest';
    box.hidden = true;
    wrap.appendChild(box);
    const picked = document.createElement('div');
    picked.className = 'hint';
    wrap.insertAdjacentElement('afterend', picked);
    let rows = [];
    let active = -1;
    let seq = 0;
    let choosing = false;

    const close = () => { box.hidden = true; active = -1; };
    const choose = (u) => {
      input.value = u.username ? `@${u.username}` : u.id;
      picked.textContent = `✓ ${u.full_name || 'No name'}${u.username ? ` (@${u.username})` : ''}${u.city ? ` · ${u.city}` : ''}`;
      close();
      choosing = true; // our own change: tell the form, don't search again
      input.dispatchEvent(new Event('input', { bubbles: true }));
      choosing = false;
    };
    const paint = () => {
      box.innerHTML = rows.length
        ? rows.map((u, i) => `<button type="button" class="suggest-row ${i === active ? 'on' : ''}" data-i="${i}">
            <span class="suggest-line"><b>${esc(u.full_name || 'No name')}</b> <span class="suggest-handle">${esc(u.username ? `@${u.username}` : u.id)}</span></span>
            <span class="suggest-line cell-sub">${esc([u.city, u.email].filter(Boolean).join(' · ') || '—')}</span></button>`).join('')
        : '<div class="suggest-empty">No app user matches.</div>';
      box.hidden = false;
    };
    const search = debounce(async () => {
      const term = input.value.trim().replace(/^@/, '').replace(/[,()%*]/g, ' ').trim();
      if (!isPerson() || term.length < 2) { close(); return; }
      const mine = ++seq;
      const { data } = await sb.from('profiles').select('id, username, full_name, city, email')
        .or(['username', 'full_name', 'email', 'phone'].map((c) => `${c}.ilike.%${term}%`).join(','))
        .order('username', { ascending: true }).limit(8);
      if (mine !== seq || document.activeElement !== input) return;
      rows = data || [];
      active = -1;
      paint();
    }, 250);

    input.addEventListener('input', () => {
      if (choosing) return;
      picked.textContent = '';
      search();
    });
    input.addEventListener('keydown', (e) => {
      if (box.hidden || !rows.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        active = (active + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
        paint();
      } else if (e.key === 'Enter' && active >= 0) {
        e.preventDefault();
        choose(rows[active]);
      } else if (e.key === 'Escape') {
        close();
      }
    });
    // mousedown, so the pick lands before the field loses focus.
    box.addEventListener('mousedown', (e) => {
      const b = e.target.closest('.suggest-row');
      if (!b) return;
      e.preventDefault();
      choose(rows[Number(b.dataset.i)]);
    });
    input.addEventListener('blur', () => setTimeout(close, 150));
  }

  AFTER.announce = () => {
    const counts = () => {
      $('#anTitleCount').textContent = `${$('#anTitle').value.length}/65`;
      $('#anBodyCount').textContent = `${$('#anBody').value.length}/240`;
    };
    const repaint = () => {
      const d = readAnnouncement();
      $('#anPreview').innerHTML = pushPreview(d);
      counts();
    };
    ['anTitle', 'anBody', 'anValue', 'anLink'].forEach((f) => document.getElementById(f).addEventListener('input', repaint));
    $('#anAudience').addEventListener('change', () => {
      const a = $('#anAudience').value;
      $('#anValueField').hidden = !(a === 'city' || a === 'user');
      $('#anValueLabel').textContent = a === 'user' ? 'Username or user id' : 'City';
      $('#anValue').placeholder = a === 'user' ? 'Type a name, @username, email or phone' : 'e.g. Bengaluru';
      $('#anValue').value = '';
      $('#anReach').textContent = 'Check the reach before sending.';
      readAnnouncement();
    });
    counts();
    // Start date, repeat and end date: say how many sends that makes.
    const plan = () => {
      const repeat = $('#anRepeat').value;
      $('#anEndField').hidden = repeat === 'once';
      const note = $('#anPlan');
      if (repeat === 'once') { note.textContent = 'Sent once, at the time above.'; return; }
      const r = scheduleRuns($('#anStart').value, repeat, $('#anEnd').value);
      if (r.error) { note.textContent = $('#anStart').value || $('#anEnd').value ? r.error : ''; return; }
      const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      note.textContent = `${r.runs} send${r.runs === 1 ? '' : 's'}, ${repeat}: the first on ${day($('#anStart').value.slice(0, 10))}, the last on ${day(r.lastDate)}.`;
    };
    ['anStart', 'anRepeat', 'anEnd'].forEach((f) => {
      const el = document.getElementById(f);
      el.addEventListener('input', plan);
      el.addEventListener('change', plan);
    });
    // The end date can't be before the first send.
    $('#anStart').addEventListener('change', () => { $('#anEnd').min = $('#anStart').value.slice(0, 10); });
    plan();
    attachUserSuggest('anValue', () => $('#anAudience').value === 'user');
  };

  async function announcementReach(d) {
    const r = await act('broadcast.preview', 'new', { broadcast: d });
    return { people: Number(r?.recipients ?? 0), phones: Number(r?.push_recipients ?? 0) };
  }

  ACTIONS['announce-preview'] = async (_, btn) => {
    const d = readAnnouncement();
    if ((d.audience === 'city' || d.audience === 'user') && !d.audience_value) { toast(announcementProblem(d), 'warning'); return; }
    await busy(btn, async () => {
      const { people, phones } = await announcementReach(d);
      $('#anReach').textContent = people
        ? `Reaches ${people} ${people === 1 ? 'person' : 'people'} in the inbox; ${phones} of them get a push on their phone.`
        : 'Nobody matches this audience.';
    });
  };

  ACTIONS['announce-schedule'] = async (_, btn) => {
    const d = readAnnouncement();
    const problem = announcementProblem(d);
    if (problem) { toast(problem, 'warning'); return; }
    const start = $('#anStart').value;
    const date = new Date(`${start}:00+05:30`);
    const repeat = $('#anRepeat').value;
    if (!start || !Number.isFinite(date.getTime()) || date <= new Date()) {
      toast('Choose a first send in the future (India time).', 'warning'); return;
    }
    // The number of sends comes from the end date: both days are counted.
    const plan = scheduleRuns(start, repeat, $('#anEnd').value);
    if (plan.error) { toast(plan.error, 'warning'); return; }
    const runs = plan.runs;
    const when = repeat === 'once' ? 'once' : `${repeat}, ${runs} send${runs === 1 ? '' : 's'}, last on ${plan.lastDate}`;
    const ok = await confirmBox({ title: 'Schedule this announcement?',
      message: `“${d.title}” to ${audienceLabel(d.audience, d.audience_value)}. Starts ${start.replace('T', ' ')} IST; ${when}. Group limits and preferences apply at delivery.`, confirmLabel: 'Schedule' });
    if (ok == null) return;
    await busy(btn, async () => {
      await act('schedule.create', 'new', { broadcast: d, start: date.toISOString(), repeat, runs });
      toast('Announcement scheduled.', 'success'); announceDraft = blankAnnouncement(); renderCurrent();
    });
  };
  for (const [action, status] of [['pause', 'paused'], ['resume', 'active'], ['cancel', 'cancelled']]) {
    ACTIONS[`schedule-${action}`] = async (id, btn) => {
      const ok = await confirmBox({ title: `${titleCase(action)} schedule?`, message: 'This affects future sends. A message already queued or delivered cannot be recalled.', confirmLabel: titleCase(action) });
      if (ok == null) return;
      await busy(btn, async () => { await act('schedule.status', id, { id, status }); renderCurrent(); });
    };
  }

  ACTIONS['announce-send'] = async (_, btn) => {
    const d = readAnnouncement();
    const problem = announcementProblem(d);
    if (problem) { toast(problem, 'warning'); return; }
    const reach = await busy(btn, () => announcementReach(d));
    if (!reach) return;
    if (!reach.people) { toast('Nobody matches this audience.', 'warning'); return; }
    const ok = await confirmBox({
      title: `Send to ${reach.people} ${reach.people === 1 ? 'person' : 'people'}?`,
      message: `“${d.title}” goes to ${audienceLabel(d.audience, d.audience_value).toLowerCase()}: ${reach.people} in the inbox, ${reach.phones} with a push. It cannot be recalled once sent.`,
      confirmLabel: 'Send now',
    });
    if (ok == null) return;
    await busy(btn, async () => {
      const r = await act('broadcast.send', 'new', { broadcast: d });
      if (r?.push_error) toast(r.push_error, 'warning');
      else toast(`Sent: ${r.recipients} in the inbox, ${r.delivered} of ${r.devices} phones reached.`, 'success');
      if (r?.history_error) toast(r.history_error, 'warning');
      announceDraft = blankAnnouncement();
      renderCurrent();
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Doggy Ji chat: Support (customers write in the app, staff answer here)
  // ════════════════════════════════════════════════════════════════════════════
  const SUPPORT_TABS = [['open', 'Waiting for us'], ['replied', 'Replied'], ['closed', 'Closed'], ['all', 'All']];
  const TOPIC_LABEL = { order: 'Order', subscription: 'Subscription', booking: 'Booking', account: 'Account', other: 'Other' };

  RENDER.support = async () => {
    const { status, q: search, sort } = state.support;
    const page = state.support.page || 0;
    let query = sb.from('support_threads').select('*', { count: 'exact' });
    if (status !== 'all') query = query.eq('status', status);
    // The customer is found among every profile, not among the rows on screen.
    const term = search.replace(/[,()%*]/g, ' ').trim();
    if (term) {
      const hits = await q(sb.from('profiles').select('id')
        .or(['full_name', 'username', 'email', 'phone'].map((c) => `${c}.ilike.%${term}%`).join(',')).limit(500));
      query = query.in('user_id', hits.length ? hits.map((h) => h.id) : ['-']);
    }
    const oldestFirst = sort === 'old';
    // Customers who asked for a person come first.
    query = query.order('wants_agent', { ascending: false })
      .order('last_message_at', { ascending: oldestFirst }).order('id', { ascending: oldestFirst });
    const [{ rows, total }, open, autoRows] = await Promise.all([
      pageOf(query, page),
      countOf('support_threads', (b) => b.eq('status', 'open')),
      // Missing until the migration is live: the panel simply doesn't show.
      sb.from('support_auto_reply').select('enabled, greeting, followup, updated_at').limit(1)
        .then(({ data }) => data || [], () => []),
    ]);
    const people = await profilesFor(rows.map((r) => r.user_id));
    const toolbar = `<div class="toolbar">
      ${tabsHtml('support', 'status', SUPPORT_TABS, status, { open })}
      <span class="grow"></span>
      <input class="input search" id="supSearch" placeholder="Search name, @username, email or phone" value="${esc(search)}">
      <select class="select" id="supSort" aria-label="Sort conversations">
        <option value="new" ${oldestFirst ? '' : 'selected'}>Newest activity first</option>
        <option value="old" ${oldestFirst ? 'selected' : ''}>Longest waiting first</option>
      </select>
    </div>`;
    const table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Customer</th><th>Last message</th><th>When</th><th>Status</th><th></th></tr></thead><tbody>
      ${rows.map((t) => `<tr>
        <td>${personCell(people[t.user_id], t.user_id)}</td>
        <td><div class="cell-sub">${t.last_sender === 'staff' ? 'Us: ' : ''}${esc(t.last_message_text || '')}</div></td>
        <td class="nowrap">${esc(ago(t.last_message_at))}</td>
        <td>${badge({ open: 'Waiting for us', replied: 'Replied', closed: 'Closed' }[t.status] || t.status, { open: 'red', replied: 'blue', closed: 'slate' }[t.status] || 'slate')}${t.wants_agent ? ` ${badge('🙋 Asked for an agent', 'amber')}` : ''}</td>
        <td class="nowrap"><button class="btn btn-outline btn-sm" data-action="open-thread" data-id="${esc(t.id)}">Open</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('💬', 'Nothing here', term ? 'No conversation matches that customer.' : (status === 'open' ? 'No customer is waiting for a reply.' : 'No conversations in this list.'));
    return `${toolbar}${autoReplyHtml(autoRows[0])}<div class="card">${table}</div>${pagerHtml('support', page, total)}
      <p class="note">🙋 <strong>Asked for an agent</strong>: the customer tapped “Talk to an agent” in the app; these come first and the flag clears when you reply or close. Customers write from Help &amp; Support or the pinned “Doggy Ji” chat in the app’s Messages. Your reply appears in their chat as “Doggy Ji” (your name shows only here) and they get a push notification.</p>`;
  };

  // The automatic greeting and follow-up (support_auto_reply, one row).
  function autoReplyHtml(a) {
    if (!a) return '';
    return `<details class="card" style="padding:12px 16px;margin-bottom:12px">
      <summary><strong>Automatic replies</strong> · ${a.enabled ? badge('On', 'green') : badge('Off', 'slate')}</summary>
      <p class="hint">When a customer writes and nobody from Doggy Ji has written to them in the last 12 hours (or you closed the conversation), the chat answers at once with the greeting. When they reply to it, the follow-up goes once. Neither marks the conversation as answered, and neither sends a push. <code>{name}</code> becomes the customer's first name.</p>
      <div class="field"><label class="check"><input type="checkbox" id="arEnabled" ${a.enabled ? 'checked' : ''}> Send automatic replies</label></div>
      <div class="field"><label for="arGreeting">Greeting *</label><textarea class="textarea" id="arGreeting" maxlength="1000">${esc(a.greeting)}</textarea></div>
      <div class="field"><label for="arFollowup">Follow-up *</label><textarea class="textarea" id="arFollowup" maxlength="1000">${esc(a.followup)}</textarea></div>
      <button class="btn btn-primary btn-sm" data-action="save-autoreply" data-id="auto">Save</button>
      <span class="hint">Last changed ${esc(ago(a.updated_at))}</span>
    </details>`;
  }

  ACTIONS['save-autoreply'] = async (_id, el) => {
    const greeting = document.getElementById('arGreeting')?.value.trim() || '';
    const followup = document.getElementById('arFollowup')?.value.trim() || '';
    const enabled = !!document.getElementById('arEnabled')?.checked;
    if (!greeting || !followup) { toast('Write both the greeting and the follow-up.', 'warning'); return; }
    await busy(el, async () => {
      await act('support.autoreply', 'settings', { greeting, followup, enabled });
      toast(enabled ? 'Automatic replies saved.' : 'Automatic replies are off.', 'success');
      renderCurrent();
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Help answers: App help in the Doggy Ji chat (support_faq)
  // ════════════════════════════════════════════════════════════════════════════
  const FAQ_SECTIONS = [
    ['pet_match', 'Pet Match'], ['blood_bank', 'Blood Bank'], ['stores', 'Store Finder'], ['vets', 'Vet Finder (builds up to 9)'],
    ['pet_services', 'Pet Services'], ['pets', 'My pets & health'], ['shop', 'Shop & orders'], ['account', 'Account'],
  ];
  // The same keys as support_faq_link_check and supportFaqLinks in the app.
  const FAQ_LINKS = [
    ['', 'No button'], ['pet_match', 'Pet Match'], ['blood_bank', 'Blood Bank'], ['blood_sos', 'Blood SOS'],
    ['register_donor', 'Register as donor'], ['stores', 'Store Finder'], ['vets', 'Vet Finder (builds up to 9)'], ['pet_services', 'Pet Services'],
    ['become_provider', 'Become a provider'], ['my_bookings', 'My bookings'], ['vaccines', 'Vaccine Log'],
    ['my_pet', 'My Pet'], ['lost_found', 'Lost & Found'], ['shop', 'Shop'], ['orders', 'My Orders'],
    ['profile', 'Profile'], ['notification_settings', 'Notification Settings'],
  ];
  let faqRows = [];

  RENDER.faq = async () => {
    faqRows = await q(sb.from('support_faq').select('*').order('section').order('position').limit(500));
    const linkLabel = Object.fromEntries(FAQ_LINKS);
    const groups = FAQ_SECTIONS.map(([key, label]) => {
      const rows = faqRows.filter((f) => f.section === key);
      return `<div class="card" style="margin-bottom:12px"><h3 style="margin:0 0 8px">${esc(label)}</h3>
        ${rows.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>#</th><th>Question and answer</th><th>Button</th><th>Shown</th><th></th></tr></thead><tbody>
        ${rows.map((f) => `<tr>
          <td>${esc(String(f.position))}</td>
          <td><strong>${esc(f.question)}</strong><div class="cell-sub">${esc(f.answer)}</div></td>
          <td>${esc(linkLabel[f.link || ''] || f.link || '')}</td>
          <td>${f.is_published ? badge('Shown', 'green') : badge('Hidden', 'slate')}</td>
          <td class="nowrap"><button class="btn btn-outline btn-sm" data-action="faq-edit" data-id="${esc(f.id)}">Edit</button>
            <button class="btn btn-ghost btn-sm" data-action="faq-delete" data-id="${esc(f.id)}">Delete</button></td>
        </tr>`).join('')}</tbody></table></div>` : '<p class="hint">No questions in this section.</p>'}
      </div>`;
    }).join('');
    return `<div class="toolbar"><span class="grow"></span><button class="btn btn-primary" data-action="faq-edit" data-id="new">Add a question</button></div>
      ${groups}
      <p class="note">Customers see these under <strong>App help</strong> in the Doggy Ji chat, grouped by section and in the order of #. Each answer can show a button that opens that part of the app, and always offers “Talk to an agent”. Keep answers short and true to how the app works today.</p>`;
  };

  ACTIONS['faq-edit'] = (id) => {
    const f = id === 'new' ? { section: 'pet_match', position: 1, is_published: true } : faqRows.find((r) => r.id === id);
    if (!f) return;
    const opts = (list, chosen) => list.map(([k, l]) => `<option value="${esc(k)}" ${k === (chosen || '') ? 'selected' : ''}>${esc(l)}</option>`).join('');
    openModal({
      title: id === 'new' ? 'Add a question' : 'Edit question',
      body: `<div class="field-row">
          <div class="field"><label for="faqSection">Section *</label><select class="select" id="faqSection">${opts(FAQ_SECTIONS, f.section)}</select></div>
          <div class="field"><label for="faqPos">Order (#)</label><input class="input" id="faqPos" type="number" min="0" max="999" value="${esc(String(f.position ?? 0))}"></div>
        </div>
        <div class="field"><label for="faqQ">Question *</label><input class="input" id="faqQ" maxlength="200" value="${esc(f.question || '')}"></div>
        <div class="field"><label for="faqA">Answer *</label><textarea class="textarea" id="faqA" maxlength="2000" rows="5">${esc(f.answer || '')}</textarea></div>
        <div class="field"><label for="faqLink">Button that opens</label><select class="select" id="faqLink">${opts(FAQ_LINKS, f.link)}</select></div>
        <label class="check"><input type="checkbox" id="faqPub" ${f.is_published ? 'checked' : ''}> Show to customers</label>`,
      foot: `<button class="btn btn-ghost" data-action="m" data-id="cancel">Cancel</button>
             <button class="btn btn-primary" data-action="m" data-id="save">Save</button>`,
      handlers: {
        cancel: () => closeModal(),
        save: (el) => {
          const faq = {
            section: $('#faqSection').value,
            position: Number.parseInt($('#faqPos').value, 10) || 0,
            question: $('#faqQ').value.trim(),
            answer: $('#faqA').value.trim(),
            link: $('#faqLink').value || null,
            is_published: $('#faqPub').checked,
          };
          if (!faq.question || !faq.answer) { toast('Write the question and the answer.', 'warning'); return; }
          return busy(el, async () => {
            await act('faq.save', id, { faq });
            closeModal();
            toast('Saved.', 'success');
            renderCurrent();
          });
        },
      },
    });
  };

  ACTIONS['faq-delete'] = async (id, el) => {
    const f = faqRows.find((r) => r.id === id);
    if (!f) return;
    const ok = await confirmBox({
      title: 'Delete this question?', message: `“${f.question}” will no longer show in App help.`,
      confirmLabel: 'Delete', tone: 'danger',
    });
    if (ok == null) return;
    await busy(el, async () => {
      await act('faq.delete', id, {});
      toast('Deleted.', 'success');
      renderCurrent();
    });
  };

  AFTER.support = () => {
    const input = document.getElementById('supSearch');
    if (input) {
      input.addEventListener('input', debounce(() => {
        state.support.q = input.value;
        state.support.page = 0;
        renderCurrent().then(() => {
          const again = document.getElementById('supSearch');
          if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
        });
      }, 400));
    }
    document.getElementById('supSort')?.addEventListener('change', (e) => {
      state.support.sort = e.target.value;
      state.support.page = 0;
      renderCurrent();
    });
  };

  // A conversation opens on its newest SUPPORT_PAGE messages; older ones load on
  // request. Messages are ordered by (created_at, id) so two sent in the same
  // instant are neither skipped nor shown twice at a page edge.
  const SUPPORT_PAGE = 50;
  const SUPPORT_POLL_MS = 8000;
  let supportPoll = null;

  function stopSupportPoll() {
    if (supportPoll) clearInterval(supportPoll.timer);
    supportPoll = null;
  }

  /** One page of messages, oldest first. `before` is the oldest one already shown. */
  async function fetchSupportMessages(threadId, before = null) {
    let query = sb.from('support_messages').select('*').eq('thread_id', threadId)
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(SUPPORT_PAGE + 1);
    if (before) {
      query = query.or(`created_at.lt.${before.created_at},and(created_at.eq.${before.created_at},id.lt.${before.id})`);
    }
    const rows = await q(query);
    return { rows: rows.slice(0, SUPPORT_PAGE).reverse(), more: rows.length > SUPPORT_PAGE };
  }

  function supportLogInner(thread) {
    const older = thread.more
      ? '<button class="btn btn-ghost btn-sm" style="align-self:center" data-action="m" data-id="older">Load older messages</button>'
      : '';
    return older + supportMessagesHtml(thread.msgs, thread.name);
  }

  function supportMessagesHtml(msgs, customerName) {
    if (!msgs.length) return emptyHtml('💬', 'No messages', 'This conversation is empty.');
    return msgs.map((m) => {
      const staff = m.sender === 'staff';
      const who = m.auto ? 'Auto reply (Doggy Ji)' : staff ? `${m.staff_name || 'Staff'} (Doggy Ji)` : customerName;
      // The order or booking the customer chose in the app's help.
      const about = m.order_id
        ? ` · <button class="btn btn-ghost btn-sm" data-action="open-order" data-id="${esc(m.order_id)}">📦 Order ${esc(m.order_id)}</button>`
        : m.booking_id ? ` · ${badge('About a booking', 'teal')} <code>${esc(String(m.booking_id).slice(0, 8))}</code>` : '';
      return `<div class="support-msg ${staff ? 'staff' : 'customer'}">
        <div class="support-meta">${esc(who)} · ${esc(fmtDateTime(m.created_at))}${m.topic ? ` · ${badge(TOPIC_LABEL[m.topic] || m.topic, 'blue')}` : ''}${m.promotion_id ? ` · ${badge('About an offer', 'amber')}` : ''}${about}</div>
        <div class="support-body">${esc(m.body)}</div>
      </div>`;
    }).join('');
  }

  function setSupportStatus(text) {
    const el = document.getElementById('supStatus');
    if (el) { el.textContent = text; el.hidden = !text; }
  }

  /** Checks the open conversation for new messages until it is closed. */
  function startSupportPoll(thread) {
    stopSupportPoll();
    const poll = { id: thread.id, timer: null };
    supportPoll = poll;
    poll.timer = setInterval(async () => {
      const log = document.getElementById('supLog');
      // Closed, signed out, or another conversation opened: stop.
      if (supportPoll !== poll || !log || log.dataset.thread !== thread.id || !me.staff) {
        if (supportPoll === poll) stopSupportPoll();
        return;
      }
      if (document.hidden) return;
      try {
        const newest = thread.msgs[thread.msgs.length - 1];
        let query = sb.from('support_messages').select('*').eq('thread_id', thread.id)
          .order('created_at', { ascending: true }).order('id', { ascending: true }).limit(100);
        if (newest) query = query.gte('created_at', newest.created_at);
        const rows = await q(query);
        if (supportPoll !== poll || document.getElementById('supLog') !== log) return;
        setSupportStatus('');
        const known = new Set(thread.msgs.map((m) => m.id));
        const fresh = rows.filter((m) => !known.has(m.id));
        if (!fresh.length) return;
        const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
        thread.msgs.push(...fresh);
        const top = log.scrollTop;
        log.innerHTML = supportLogInner(thread);
        if (atBottom) {
          log.scrollTop = log.scrollHeight;
        } else {
          log.scrollTop = top;
          const pill = document.getElementById('supNew');
          if (pill) { pill.hidden = false; pill.textContent = `${fresh.length} new message${fresh.length > 1 ? 's' : ''} ↓`; }
        }
      } catch (_) {
        if (supportPoll === poll) setSupportStatus('Connection problem: new messages may not be showing. Retrying…');
      }
    }, SUPPORT_POLL_MS);
  }

  async function openThread(id) {
    const [{ data: t }, first] = await Promise.all([
      sb.from('support_threads').select('*').eq('id', id).maybeSingle(),
      fetchSupportMessages(id),
    ]);
    if (!t) { toast('This conversation no longer exists.', 'warning'); return; }
    const p = (await profilesFor([t.user_id]))[t.user_id];
    const name = p?.full_name || (p?.username ? `@${p.username}` : `User ${shortId(t.user_id)}`);
    const closed = t.status === 'closed';
    const thread = { id, name, msgs: first.rows, more: first.more };
    openModal({
      title: name,
      subtitle: [p?.username ? `@${p.username}` : null, p?.email, p?.phone, p?.city].filter(Boolean).join(' · '),
      wide: true,
      body: `<div class="support-log" id="supLog" data-thread="${esc(id)}">${supportLogInner(thread)}</div>
        <button class="btn btn-outline btn-sm" id="supNew" data-action="m" data-id="newer" hidden style="margin-top:8px"></button>
        <p class="note" id="supStatus" hidden style="color:var(--red)"></p>
        <div class="field" style="margin-top:14px"><label for="supReply">Reply as Doggy Ji</label>
        <textarea class="textarea" id="supReply" maxlength="2000" placeholder="Write your reply…"></textarea></div>`,
      foot: `<button class="btn btn-ghost" data-action="open-user" data-id="${esc(t.user_id)}">View user</button>
        <span class="grow"></span>
        <button class="btn btn-outline" data-action="m" data-id="status">${closed ? 'Reopen' : 'Close conversation'}</button>
        <button class="btn btn-primary" data-action="m" data-id="reply">Send reply</button>`,
      handlers: {
        older: async (btn) => {
          const log = document.getElementById('supLog');
          await busy(btn, async () => {
            const page = await fetchSupportMessages(id, thread.msgs[0]);
            const known = new Set(thread.msgs.map((m) => m.id));
            thread.msgs = [...page.rows.filter((m) => !known.has(m.id)), ...thread.msgs];
            thread.more = page.more;
            const before = log.scrollHeight - log.scrollTop;
            log.innerHTML = supportLogInner(thread);
            // Stay on the message that was being read.
            log.scrollTop = log.scrollHeight - before;
          });
        },
        newer: () => {
          const log = document.getElementById('supLog');
          log.scrollTop = log.scrollHeight;
          document.getElementById('supNew').hidden = true;
        },
        reply: async (btn) => {
          const body = $('#supReply').value.trim();
          if (!body) { toast('Write a reply first.', 'warning'); return; }
          await busy(btn, async () => {
            const r = await act('support.reply', id, { body });
            toast(r?.notify_error ? r.notify_error : 'Reply sent.', r?.notify_error ? 'warning' : 'success');
            closeModal();
            renderCurrent();
            refreshCounts();
          });
        },
        status: async (btn) => {
          await busy(btn, async () => {
            await act('support.set_status', id, { status: closed ? 'open' : 'closed' });
            toast(closed ? 'Conversation reopened.' : 'Conversation closed.', 'success');
            closeModal();
            renderCurrent();
            refreshCounts();
          });
        },
      },
    });
    const log = $('#modalRoot .support-log');
    if (log) {
      log.scrollTop = log.scrollHeight;
      log.addEventListener('scroll', () => {
        if (log.scrollHeight - log.scrollTop - log.clientHeight < 60) {
          const pill = document.getElementById('supNew');
          if (pill) pill.hidden = true;
        }
      });
    }
    startSupportPoll(thread);
  }

  ACTIONS['open-thread'] = (id) => openThread(id).catch((e) => toast(readError(e), 'error'));

  // ════════════════════════════════════════════════════════════════════════════
  // Doggy Ji chat: Promotions (an offer card in everyone's Doggy Ji chat)
  // ════════════════════════════════════════════════════════════════════════════
  // The shop's public Storefront API, the same read-only catalog the app uses,
  // for picking a product. The token can only read the catalog.
  const SHOP_ENDPOINT = 'https://www.doggyji.com/api/2025-01/graphql.json';
  const SHOP_TOKEN = 'e559e2d194508de161c1834320c82bc1';
  const PROMO_AUDIENCES = [['all', 'Everyone'], ['city', 'People in one city'], ['user', 'One person (for testing)']];
  const blankPromotion = () => ({ title: '', body: '', audience: 'user', audience_value: '', image_url: '', product: null });
  let promoDraft = blankPromotion();

  async function searchProducts(term) {
    const res = await fetch(SHOP_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Storefront-Access-Token': SHOP_TOKEN },
      body: JSON.stringify({
        query: `query($q: String) { products(first: 8, query: $q) { edges { node {
          id title availableForSale featuredImage { url } priceRange { minVariantPrice { amount } } } } } }`,
        variables: { q: term || null },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.errors) throw new Error('Could not search the shop.');
    return (body.data?.products?.edges || []).map(({ node: n }) => ({
      // The app's product id is the number at the end of the Shopify gid.
      id: String(n.id).split('/').pop(),
      title: n.title,
      image: safeUrl(n.featuredImage?.url),
      price: Number(n.priceRange?.minVariantPrice?.amount ?? 0),
      available: n.availableForSale,
    })).filter((p) => /^\d+$/.test(p.id));
  }

  function promoPreview(d) {
    const img = safeUrl(d.image_url);
    return `<div class="promo-preview">
      ${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : ''}
      <div class="promo-pad">
        <div class="promo-tag">🏷️ Offer from Doggy Ji</div>
        <div class="push-title">${esc(d.title || 'Title')}</div>
        <div class="push-body">${esc(d.body || 'Your message appears here.')}</div>
        ${d.product ? `<div class="cell-main" style="margin-top:6px">${esc(d.product.title)} · ${esc(money(d.product.price))}</div>` : ''}
        <div class="promo-actions"><span>💬 Ask about this</span>${d.product ? '<span class="promo-btn">View product</span>' : ''}</div>
      </div></div>`;
  }

  RENDER.promote = async () => {
    const page = state.promote.page || 0;
    const dayAgo = new Date(Date.now() - 864e5).toISOString();
    const [{ rows, total }, used] = await Promise.all([
      pageOf(sb.from('promotions').select('*', { count: 'exact' }).order('created_at', { ascending: false }).order('id'), page),
      countOf('promotions', (b) => b.neq('audience', 'user').neq('status', 'failed').gt('created_at', dayAgo)),
    ]);
    const d = promoDraft;
    const opt = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('');

    const form = `<div class="card card-pad">
      <div class="field-row">
        <div class="field"><label for="prAudience">Send to</label><select class="select" id="prAudience">${opt(PROMO_AUDIENCES, d.audience)}</select></div>
        <div class="field" id="prValueField" ${d.audience === 'all' ? 'hidden' : ''}>
          <label for="prValue" id="prValueLabel">${d.audience === 'user' ? 'Username or user id' : 'City'}</label>
          <input class="input" id="prValue" maxlength="80" value="${esc(d.audience_value)}" placeholder="${d.audience === 'user' ? 'Type a name, @username, email or phone' : 'e.g. Bengaluru'}"></div>
      </div>
      <div class="field"><label for="prTitle">Title * <span class="cell-sub" id="prTitleCount"></span></label>
        <input class="input" id="prTitle" maxlength="65" value="${esc(d.title)}" placeholder="e.g. Ragi Shots are back in stock"></div>
      <div class="field"><label for="prBody">Message * <span class="cell-sub" id="prBodyCount"></span></label>
        <textarea class="textarea" id="prBody" maxlength="500" placeholder="Tell people about the offer">${esc(d.body)}</textarea></div>
      <div class="field"><label for="prSearch">Product (optional)</label>
        <div class="toolbar" style="margin:0"><input class="input" id="prSearch" placeholder="Search the shop, e.g. ragi">
        <button class="btn btn-outline" data-action="promo-search">Search</button></div>
        <div id="prResults"></div>
        <div id="prPicked">${d.product ? `<div class="quote" style="margin-top:8px">Selected: <strong>${esc(d.product.title)}</strong> · ${esc(money(d.product.price))} <button class="btn btn-ghost btn-sm" data-action="promo-unpick">Remove</button></div>` : ''}</div></div>
      <div class="field"><label for="prImage">Image address (https, optional)</label>
        <input class="input" id="prImage" maxlength="500" value="${esc(d.image_url)}" placeholder="Filled in from the product; or paste an https:// image link"></div>
      <p class="cell-sub" id="prReach">Check the reach before sending.</p>
      <div class="toolbar" style="margin:12px 0 0">
        <button class="btn btn-outline" data-action="promo-preview">Check reach</button>
        <span class="grow"></span>
        <button class="btn btn-primary" data-action="promo-send">Send promotion</button>
      </div>
      <p class="note">Promotions to a group used in the last 24 hours: ${esc(used)} of 1. “One person” is not limited: use it to try a promotion on your own account first.
        It appears in each person’s Doggy Ji chat for 30 days. People who turned off “News &amp; announcements” in the app see it there without a push.</p>
    </div>`;

    const preview = `<div class="card card-pad"><div class="section-title" style="margin-top:0">In the app</div><div id="prPreview">${promoPreview(d)}</div></div>`;

    const history = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Sent</th><th>Promotion</th><th>Audience</th><th>Reach</th><th>Status</th><th class="hide-sm">By</th></tr></thead><tbody>
      ${rows.map((r) => `<tr>
        <td class="nowrap">${esc(fmtDateTime(r.created_at))}</td>
        <td><div class="cell-main">${esc(r.title)}</div><div class="cell-sub">${esc(r.body)}</div>${r.product_title ? `<div class="cell-sub">🛍️ ${esc(r.product_title)}</div>` : ''}</td>
        <td>${esc(r.audience === 'user' ? 'One person' : audienceLabel(r.audience, r.audience_value))}</td>
        <td class="nowrap">${esc(r.recipients)} people<div class="cell-sub">${esc(r.delivered)} of ${esc(r.devices)} phones${r.failed ? ` · ${esc(r.failed)} failed` : ''}</div></td>
        <td>${badge(titleCase(r.status), { sent: 'green', sending: 'amber', failed: 'red' }[r.status] || 'slate')}</td>
        <td class="hide-sm cell-sub">${esc(r.sent_by)}</td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('🏷️', 'No promotions yet', 'Promotions you send appear here with how many people they reached.');

    return `<div class="grid-2">${form}${preview}</div><div class="section-title">Sent</div><div class="card">${history}</div>${pagerHtml('promote', page, total)}`;
  };

  function readPromotion() {
    promoDraft = {
      ...promoDraft,
      title: $('#prTitle').value.trim(),
      body: $('#prBody').value.trim(),
      audience: $('#prAudience').value,
      audience_value: $('#prValue').value.trim(),
      image_url: $('#prImage').value.trim(),
    };
    return promoDraft;
  }

  function repaintPromotion() {
    const d = readPromotion();
    $('#prPreview').innerHTML = promoPreview(d);
    $('#prTitleCount').textContent = `${$('#prTitle').value.length}/65`;
    $('#prBodyCount').textContent = `${$('#prBody').value.length}/500`;
  }

  AFTER.promote = () => {
    ['prTitle', 'prBody', 'prValue', 'prImage'].forEach((f) => document.getElementById(f).addEventListener('input', repaintPromotion));
    attachUserSuggest('prValue', () => $('#prAudience').value === 'user');
    $('#prSearch').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ACTIONS['promo-search'](null, null); }
    });
    $('#prAudience').addEventListener('change', () => {
      const a = $('#prAudience').value;
      $('#prValueField').hidden = a === 'all';
      $('#prValueLabel').textContent = a === 'user' ? 'Username or user id' : 'City';
      $('#prValue').placeholder = a === 'user' ? 'Type a name, @username, email or phone' : 'e.g. Bengaluru';
      $('#prValue').value = '';
      $('#prReach').textContent = 'Check the reach before sending.';
      readPromotion();
    });
    repaintPromotion();
  };

  let productResults = [];

  ACTIONS['promo-search'] = async (_, btn) => {
    await busy(btn, async () => {
      productResults = await searchProducts($('#prSearch').value.trim());
      $('#prResults').innerHTML = productResults.length
        ? `<div class="product-picks">${productResults.map((p, i) => `<button class="product-pick" data-action="promo-pick" data-id="${i}">
            ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : ''}
            <span><span class="cell-main">${esc(p.title)}</span><span class="cell-sub">${esc(money(p.price))}${p.available ? '' : ' · sold out'}</span></span></button>`).join('')}</div>`
        : '<p class="cell-sub">No products found.</p>';
    });
  };

  ACTIONS['promo-pick'] = (i) => {
    const p = productResults[Number(i)];
    if (!p) return;
    readPromotion();
    promoDraft.product = { id: p.id, title: p.title, price: p.price };
    if (!promoDraft.image_url && p.image) promoDraft.image_url = p.image;
    $('#prImage').value = promoDraft.image_url;
    $('#prResults').innerHTML = '';
    $('#prPicked').innerHTML = `<div class="quote" style="margin-top:8px">Selected: <strong>${esc(p.title)}</strong> · ${esc(money(p.price))} <button class="btn btn-ghost btn-sm" data-action="promo-unpick">Remove</button></div>`;
    repaintPromotion();
  };

  ACTIONS['promo-unpick'] = () => {
    readPromotion();
    promoDraft.product = null;
    $('#prPicked').innerHTML = '';
    repaintPromotion();
  };

  function promotionProblem(d) {
    if (!d.title) return 'Add a title.';
    if (!d.body) return 'Add a message.';
    if (d.audience === 'city' && !d.audience_value) return 'Enter the city.';
    if (d.audience === 'user' && !d.audience_value) return 'Enter the username or user id.';
    if (d.image_url && !safeUrl(d.image_url)) return 'The image address must start with https://';
    return null;
  }

  const promotionPayload = (d) => ({
    title: d.title, body: d.body, audience: d.audience, audience_value: d.audience_value,
    image_url: d.image_url || null,
    product_id: d.product?.id ?? null, product_title: d.product?.title ?? null, product_price: d.product?.price ?? null,
  });

  async function promotionReach(d) {
    const r = await act('promo.preview', 'new', { promotion: promotionPayload(d) });
    return { people: Number(r?.recipients ?? 0), phones: Number(r?.push_recipients ?? 0) };
  }

  ACTIONS['promo-preview'] = async (_, btn) => {
    const d = readPromotion();
    if (d.audience !== 'all' && !d.audience_value) { toast(promotionProblem(d), 'warning'); return; }
    await busy(btn, async () => {
      const { people, phones } = await promotionReach(d);
      $('#prReach').textContent = people
        ? `Reaches ${people} ${people === 1 ? 'person' : 'people'} in their Doggy Ji chat; ${phones} of them get a push.`
        : 'Nobody matches this audience.';
    });
  };

  ACTIONS['promo-send'] = async (_, btn) => {
    const d = readPromotion();
    const problem = promotionProblem(d);
    if (problem) { toast(problem, 'warning'); return; }
    const reach = await busy(btn, () => promotionReach(d));
    if (!reach) return;
    if (!reach.people) { toast('Nobody matches this audience.', 'warning'); return; }
    const ok = await confirmBox({
      title: `Send to ${reach.people} ${reach.people === 1 ? 'person' : 'people'}?`,
      message: `“${d.title}” appears in their Doggy Ji chat, and ${reach.phones} get a push. It cannot be recalled once sent.`,
      confirmLabel: 'Send now',
    });
    if (ok == null) return;
    await busy(btn, async () => {
      const r = await act('promo.send', 'new', { promotion: promotionPayload(d) });
      if (r?.push_error) toast(r.push_error, 'warning');
      else toast(`Sent to ${r.recipients}: ${r.delivered} of ${r.devices} phones reached.`, 'success');
      promoDraft = blankPromotion();
      renderCurrent();
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Orders (read-only)
  // ════════════════════════════════════════════════════════════════════════════
  let orderRows = [];

  // An order placed in the app carries the checkout_intent the app attached at
  // checkout (shopify-order-webhook claims it); website orders never do.
  const fromApp = (o) => o.checkout_intent_id != null;
  const sourceBadge = (o) => (fromApp(o) ? badge('📱 App', 'teal') : badge('🌐 Website', 'slate'));
  const bySource = (source) => (b) => (source === 'app' ? b.not('checkout_intent_id', 'is', null)
    : source === 'web' ? b.is('checkout_intent_id', null) : b);

  /** This month's and all-time app vs website figures (cancelled orders left out). */
  async function orderSourceStats() {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const totals = await q(sb.rpc('portal_order_totals', { p_since: monthStart }).single());
    const { app, web } = totals;
    return { app, web, appRev: totals.app_revenue, webRev: totals.web_revenue,
      appAll: totals.app_all, webAll: totals.web_all, share: app + web ? Math.round(app * 100 / (app + web)) : 0,
      monthName: now.toLocaleString('en-IN', { month: 'long' }) };
  }

  const ORDER_STATUSES = [['', 'All statuses'], ['placed', 'Placed'], ['shipped', 'Shipped'],
    ['outForDelivery', 'Out for delivery'], ['delivered', 'Delivered'], ['cancelled', 'Cancelled'],
    ['cancel_pending', 'Cancellation awaiting Shopify'], ['refund_due', 'Cancelled in the app: refund due']];
  // Why a customer cancelled in the app (orders.cancel_reason).
  const CANCEL_REASONS = {
    mistake: 'Ordered by mistake', price: 'Found a better price', address: 'Change the delivery address',
    change_items: 'Change the items or quantity', too_slow: 'Delivery will take too long', other: 'Other',
  };
  const ORDER_RANGES = [['all', 'All time'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', 'Last 7 days'],
    ['30d', 'Last 30 days'], ['month', 'This month'], ['lastmonth', 'Last month'], ['custom', 'Custom dates…']];
  const ORDER_SORTS = [['new', 'Newest first'], ['old', 'Oldest first'], ['high', 'Highest total'], ['low', 'Lowest total']];
  const PAGE_SIZES = [25, 50, 100, 150, 200];

  /** [from, to) of the chosen date range, in the browser's time zone; nulls = open. */
  function orderRange(f) {
    const now = new Date();
    const day = (d, plus = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + plus);
    const today = day(now);
    switch (f.range) {
      case 'today': return [today, day(now, 1)];
      case 'yesterday': return [day(now, -1), today];
      case '7d': return [day(now, -6), day(now, 1)];
      case '30d': return [day(now, -29), day(now, 1)];
      case 'month': return [new Date(now.getFullYear(), now.getMonth(), 1), day(now, 1)];
      case 'lastmonth': return [new Date(now.getFullYear(), now.getMonth() - 1, 1), new Date(now.getFullYear(), now.getMonth(), 1)];
      case 'custom': {
        const parse = (s) => { const [y, m, d] = (s || '').split('-').map(Number); return y ? new Date(y, m - 1, d) : null; };
        const from = parse(f.from);
        const to = parse(f.to);
        return [from, to ? day(to, 1) : null];
      }
      default: return [null, null];
    }
  }

  /** Every filter except the source tab (the tabs count within the others). */
  function orderFilters(b, f, { source = true } = {}) {
    let x = source ? bySource(f.source || 'all')(b) : b;
    if (f.status === 'refund_due') x = x.eq('cancel_refund_due', true);
    else if (f.status === 'cancel_pending') x = x.not('cancel_requested_at', 'is', null).eq('status', 'placed');
    else if (f.status) x = x.eq('status', f.status);
    const [from, to] = orderRange(f);
    if (from) x = x.gte('placed_at', from.toISOString());
    if (to) x = x.lt('placed_at', to.toISOString());
    const term = (f.q || '').replace(/[,()%*]/g, ' ').trim();
    if (term) x = x.or(['id', 'shopify_order_id', 'customer_name', 'customer_email', 'customer_phone'].map((c) => `${c}.ilike.%${term}%`).join(','));
    return x;
  }
  const orderSort = (b, sort) => (sort === 'old' ? b.order('placed_at', { ascending: true })
    : sort === 'high' ? b.order('total_amount', { ascending: false }).order('placed_at', { ascending: false })
      : sort === 'low' ? b.order('total_amount', { ascending: true }).order('placed_at', { ascending: false })
        : b.order('placed_at', { ascending: false }));

  /** Every row matching the filters, 1,000 at a time (for totals and export). */
  async function allFilteredOrders(f, columns, cap = 20000) {
    const out = [];
    for (let from = 0; from < cap; from += 1000) {
      const rows = await q(orderSort(orderFilters(sb.from('orders').select(columns), f), f.sort).range(from, from + 999));
      out.push(...rows);
      if (rows.length < 1000) break;
    }
    return out;
  }

  const filtersActive = (f) => !!(f.q || f.status || f.range !== 'all' || (f.source && f.source !== 'all'));

  /**
   * How many orders match the filters and their value, added up in the
   * database (portal_order_summary, 20261205120000). The page used to
   * download every matching order, up to 20,000, on each render.
   */
  async function orderSummary(f) {
    const [from, to] = orderRange(f);
    const r = await q(sb.rpc('portal_order_summary', {
      p_source: f.source || 'all', p_status: f.status || null,
      p_from: from ? from.toISOString() : null, p_to: to ? to.toISOString() : null,
      p_q: (f.q || '').replace(/[,()%*]/g, ' ').trim() || null,
    }).single());
    return { value: Number(r.value || 0), cancelled: Number(r.cancelled || 0) };
  }

  RENDER.orders = async () => {
    const f = state.orders;
    const size = PAGE_SIZES.includes(Number(f.size)) ? Number(f.size) : 100;
    const query = orderSort(orderFilters(sb.from('orders').select('*', { count: 'exact' }), f), f.sort);
    const counted = (src) => countOf('orders', (b) => bySource(src)(orderFilters(b, f, { source: false })));
    const [{ rows, total }, st, nAll, nApp, nWeb, summary] = await Promise.all([
      pageOf(query, f.page || 0, size),
      orderSourceStats(),
      counted('all'),
      counted('app'),
      counted('web'),
      orderSummary(f),
    ]);
    orderRows = rows;
    const { value, cancelled } = summary;
    const opts = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`).join('');
    const metrics = `<div class="metrics">
      <div class="metric"><span class="metric-label">📱 App orders · ${esc(st.monthName)}</span><span class="metric-value">${esc(st.app)}</span><span class="metric-sub">${esc(money(st.appRev))} · ${esc(st.appAll)} all time</span></div>
      <div class="metric"><span class="metric-label">🌐 Website orders · ${esc(st.monthName)}</span><span class="metric-value">${esc(st.web)}</span><span class="metric-sub">${esc(money(st.webRev))} · ${esc(st.webAll)} all time</span></div>
      <div class="metric"><span class="metric-label">📊 App share · ${esc(st.monthName)}</span><span class="metric-value">${esc(st.share)}%</span><span class="metric-sub">of this month's orders (cancelled left out)</span></div>
    </div>`;
    const filters = `<div class="order-filters">
      <label class="of"><span>Date</span><select class="select" id="ofRange">${opts(ORDER_RANGES, f.range)}</select></label>
      ${f.range === 'custom' ? `<label class="of"><span>From</span><input class="input" type="date" id="ofFrom" value="${esc(f.from)}"></label>
        <label class="of"><span>To</span><input class="input" type="date" id="ofTo" value="${esc(f.to)}"></label>` : ''}
      <label class="of"><span>Status</span><select class="select" id="ofStatus">${opts(ORDER_STATUSES, f.status)}</select></label>
      <label class="of"><span>Sort</span><select class="select" id="ofSort">${opts(ORDER_SORTS, f.sort)}</select></label>
      <label class="of"><span>Show</span><select class="select" id="ofSize">${opts(PAGE_SIZES.map((n) => [n, `${n} per page`]), size)}</select></label>
      <span class="grow"></span>
      ${filtersActive(f) ? '<button class="btn btn-ghost btn-sm" data-action="orders-clear">Clear filters</button>' : ''}
      <button class="btn btn-outline btn-sm" data-action="orders-export" ${total ? '' : 'disabled'}>⬇ Export CSV</button>
    </div>
    <p class="cell-sub" style="margin:0 0 10px"><b>${esc(total.toLocaleString('en-IN'))}</b> order${total === 1 ? '' : 's'} match · value <b>${esc(money(value))}</b>${cancelled ? ` (excluding ${esc(cancelled)} cancelled)` : ''}</p>`;
    const table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Order</th><th>Source</th><th>Customer</th><th>Placed</th><th>Total</th><th>Status</th><th class="hide-sm">Account</th><th></th></tr></thead><tbody>
      ${rows.map((o) => `<tr>
        <td><div class="cell-main">${esc(o.id)}</div>${o.coupon_code ? `<div class="cell-sub">Coupon ${esc(o.coupon_code)}</div>` : ''}</td>
        <td>${sourceBadge(o)}</td>
        <td><div>${esc(o.customer_name || '—')}</div><div class="cell-sub">${esc(o.customer_email || o.customer_phone || '')}</div></td>
        <td class="nowrap">${esc(fmtDateTime(o.placed_at))}</td>
        <td>${esc(money(o.total_amount))}</td>
        <td>${badge(titleCase(o.status || 'unknown'), o.status === 'cancelled' ? 'red' : o.status === 'delivered' ? 'green' : 'blue')}</td>
        <td class="hide-sm">${o.user_id ? badge('Linked', 'teal') : '<span class="cell-sub">Guest</span>'}</td>
        <td class="actions"><button class="btn btn-outline btn-sm" data-action="open-order" data-id="${esc(o.id)}">View</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('📦', filtersActive(f) ? 'No matching orders' : 'No orders yet', filtersActive(f) ? 'Try other dates or filters, or Clear filters.' : 'Shopify orders appear here once the order webhook records them.');
    return `${metrics}<div class="toolbar">
      ${tabsHtml('orders', 'source', [['all', 'All'], ['app', '📱 App'], ['web', '🌐 Website']], f.source || 'all', { all: nAll, app: nApp, web: nWeb })}
      <input class="input search" id="orderSearch" placeholder="Search order number, name, email or phone" value="${esc(f.q)}">
      <span class="grow"></span><span class="cell-sub">To change an order, use Shopify admin.</span></div>
      ${filters}<div class="card">${table}</div>
      ${pagerHtml('orders', f.page || 0, total, size)}`;
  };

  AFTER.orders = () => {
    const input = document.getElementById('orderSearch');
    if (!input) return;
    input.addEventListener('input', debounce(() => {
      state.orders.q = input.value;
      state.orders.page = 0;
      renderCurrent().then(() => {
        const again = document.getElementById('orderSearch');
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      });
    }, 400));
    const bind = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', () => {
        state.orders[key] = el.value;
        state.orders.page = 0;
        renderCurrent();
      });
    };
    bind('ofRange', 'range');
    bind('ofFrom', 'from');
    bind('ofTo', 'to');
    bind('ofStatus', 'status');
    bind('ofSort', 'sort');
    bind('ofSize', 'size');
  };

  ACTIONS['orders-clear'] = () => {
    Object.assign(state.orders, { q: '', source: 'all', page: 0, range: 'all', from: '', to: '', status: '', sort: 'new' });
    renderCurrent();
  };

  ACTIONS['orders-export'] = async (_id, btn) => {
    await busy(btn, async () => {
      const f = state.orders;
      const rows = await allFilteredOrders(f, 'id, shopify_order_id, placed_at, status, customer_name, customer_email, customer_phone, shipping_address, subtotal, discount_amount, shipping_amount, total_amount, coupon_code, payment_method, checkout_intent_id, user_id');
      const cell = csvCell;
      const head = ['Order', 'Shopify id', 'Placed', 'Source', 'Status', 'Customer', 'Email', 'Phone', 'Ship to', 'Subtotal', 'Discount', 'Shipping', 'Total', 'Coupon', 'Payment', 'App account'];
      const lines = rows.map((o) => [o.id, o.shopify_order_id, fmtDateTime(o.placed_at), fromApp(o) ? 'App' : 'Website', titleCase(o.status || ''),
        o.customer_name, o.customer_email, o.customer_phone, o.shipping_address, o.subtotal, o.discount_amount, o.shipping_amount,
        o.total_amount, o.coupon_code, o.payment_method, o.user_id ? 'Linked' : ''].map(cell).join(','));
      const range = ORDER_RANGES.find(([v]) => v === f.range)?.[1] || '';
      download(`doggyji-orders-${new Date().toISOString().slice(0, 10)}${f.range !== 'all' ? `-${range.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : ''}.csv`,
        '﻿' + [head.map(cell).join(','), ...lines].join('\r\n'), 'text/csv;charset=utf-8');
      toast(`${rows.length.toLocaleString('en-IN')} orders exported.`, 'success');
    });
  };

  ACTIONS['open-order'] = async (id) => {
    let o = orderRows.find((x) => x.id === id);
    if (!o) {
      const { data, error } = await sb.from('orders').select('*').eq('id', id).maybeSingle();
      if (error) { toast(error.message, 'error'); return; }
      if (!data) { toast('Order not found.', 'error'); return; }
      o = data;
    }
    const items = await q(sb.from('order_items').select('*').eq('order_id', o.id));
    openModal({
      title: `Order ${o.id}`,
      subtitle: `Placed ${fmtDateTime(o.placed_at)} · ${titleCase(o.status || '')} · ${fromApp(o) ? 'Placed in the app' : 'Placed on the website'}`,
      wide: true,
      body: `
        <div class="detail-grid">
          <div class="detail"><div class="k">Customer</div><div class="v">${esc(o.customer_name || '—')}</div></div>
          <div class="detail"><div class="k">Contact</div><div class="v">${esc(o.customer_email || '—')}<br>${esc(o.customer_phone || '')}</div></div>
          <div class="detail full"><div class="k">Ship to</div><div class="quote">${esc(o.shipping_address || '—')}</div></div>
        </div>
        <div class="section-title">Items</div>
        ${(items || []).length ? `<div class="list-rows">${items.map((i) => `<div class="list-row"><div class="grow"><div class="cell-main">${esc(i.name)}</div>
          <div class="cell-sub">${esc(i.pack_name || '')}${i.is_subscription ? ' · subscription' : ''}</div></div>
          <span>${esc(i.quantity)} × ${esc(money(i.unit_price))}</span></div>`).join('')}</div>` : '<p class="note" style="margin:0">No line items recorded.</p>'}
        <div class="detail-grid" style="margin-top:14px">
          <div class="detail"><div class="k">Subtotal</div><div class="v">${esc(money(o.subtotal))}</div></div>
          <div class="detail"><div class="k">Discount${o.coupon_code ? ` (${esc(o.coupon_code)})` : ''}</div><div class="v">${esc(money(o.discount_amount))}</div></div>
          <div class="detail"><div class="k">Shipping</div><div class="v">${esc(money(o.shipping_amount))}</div></div>
          <div class="detail"><div class="k">Total</div><div class="v cell-main">${esc(money(o.total_amount))}</div></div>
        </div>
        ${o.cancel_requested_at ? `<div class="section-title">Customer cancellation request</div>
          <div class="detail-grid">
            <div class="detail"><div class="k">When</div><div class="v">${esc(fmtDateTime(o.cancel_requested_at))}</div></div>
            <div class="detail"><div class="k">Reason</div><div class="v">${esc(CANCEL_REASONS[o.cancel_reason] || o.cancel_reason || '—')}</div></div>
            ${o.cancel_note ? `<div class="detail full"><div class="k">In their words</div><div class="quote">${esc(o.cancel_note)}</div></div>` : ''}
            <div class="detail full"><div class="k">Refund</div><div class="v">${o.cancel_refund_due
    ? `${badge('To do', 'amber')} Refund ${esc(money(o.total_amount))} in Shopify (Orders → this order → Refund), then mark it done here.`
    : (o.payment_method === 'cod' || Number(o.total_amount) <= 0
      ? 'Nothing was paid (cash on delivery or ₹0 order).'
      : (o.staff_refund_confirmed_at ? badge('Refund recorded ' + fmtDateTime(o.staff_refund_confirmed_at), 'green') : badge('Check refund in Shopify', 'blue')))}</div></div>
          </div>` : ''}`,
      foot: o.status === 'cancelled' && o.cancel_refund_due && can('orders.manage')
        ? '<button class="btn btn-primary" data-action="m" data-id="refunded">Refund done</button>'
        : (o.cancel_requested_at && o.status === 'placed' && can('orders.manage')
          ? '<button class="btn btn-outline" data-action="m" data-id="verify">Check cancellation with Shopify</button>' : ''),
      handlers: {
        verify: (btn) => busy(btn, async () => {
          const result = await act('order.check_cancellation', o.id);
          if (result.cancelled || result.released) {
            closeModal();
            await renderCurrent();
            refreshCounts();
          }
          toast(result.cancelled ? 'Shopify confirmed cancellation.'
            : result.released ? `Shopify never cancelled this order. The request is released, so the customer can cancel again.${result.notified ? ' They got a notification.' : ' They could not be notified: let them know.'}`
            : 'Shopify still shows this order as open. Check again after 15 minutes from the request.',
          result.cancelled ? 'success' : 'warning');
        }),
        refunded: async (btn) => {
          const ok = await confirmBox({ title: 'Refund done in Shopify?', message: `Mark ${o.id} as refunded. Do this only after the refund shows in Shopify.`, confirmLabel: 'Mark as refunded' });
          if (ok == null) return;
          await busy(btn, async () => {
            await act('order.refund_done', o.id);
            toast('Marked as refunded.', 'success');
            renderCurrent(); refreshCounts();
          });
        },
      },
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Staff & roles
  // ════════════════════════════════════════════════════════════════════════════
  let staffRows = [];
  let roleRows = [];
  /** Staff id → their role ids, main role first. */
  let staffRoles = {};
  /** Role id → how many permissions it has (the broadest becomes the main role). */
  let rolePermCount = {};

  /** Role names for a staff member, main role first. */
  const roleNamesOf = (s) => (staffRoles[s.id] || [s.role_id])
    .map((id) => roleRows.find((r) => r.id === id)?.name || titleCase(id));

  /** Tick boxes for choosing roles; [chosen] are ticked. */
  const rolePicker = (prefix, chosen) => `<fieldset class="field role-picker"><legend>Roles *</legend>
    ${roleRows.map((r) => `<label class="check-row"><input type="checkbox" class="${esc(prefix)}-role" value="${esc(r.id)}" ${chosen.includes(r.id) ? 'checked' : ''}>
      <span><b>${esc(r.name)}</b>${r.description ? `<span class="cell-sub">${esc(r.description)}</span>` : ''}</span></label>`).join('')}
    <span class="hint">Tick more than one to combine them: the person may do everything any of their roles allows.</span></fieldset>`;

  /** The ticked roles, broadest first (that one is shown as their main role). */
  const pickedRoles = (prefix) => [...document.querySelectorAll(`.${prefix}-role:checked`)]
    .map((box) => box.value)
    .sort((a, b) => (rolePermCount[b] || 0) - (rolePermCount[a] || 0));

  RENDER.staff = async () => {
    const [staff, roles, rolePerms, perms, held] = await Promise.all([
      q(sb.from('admin_users').select('*').order('created_at', { ascending: true })),
      q(sb.from('admin_roles').select('*').order('name')),
      q(sb.from('admin_role_permissions').select('*')),
      q(sb.from('admin_permissions').select('*').order('id')),
      q(sb.from('admin_user_roles').select('admin_user_id, role_id')),
    ]);
    staffRows = staff;
    roleRows = roles;
    rolePermCount = {};
    rolePerms.forEach((rp) => { rolePermCount[rp.role_id] = (rolePermCount[rp.role_id] || 0) + 1; });
    staffRoles = Object.fromEntries(staff.map((s) => [s.id, [...new Set([s.role_id,
      ...held.filter((h) => h.admin_user_id === s.id).map((h) => h.role_id)])]]));
    const manage = can('employees.manage');
    const has = new Set(rolePerms.map((rp) => `${rp.role_id}|${rp.permission_id}`));

    const table = `<div class="table-wrap"><table class="table"><thead><tr>
      <th>Staff member</th><th>Roles</th><th>Status</th><th class="hide-sm">Login</th><th class="hide-sm">Employee ID</th><th></th></tr></thead><tbody>
      ${staff.map((s) => `<tr>
        <td>${personCell({ full_name: s.full_name }, s.id, s.email)}</td>
        <td>${roleNamesOf(s).map((n, i) => (i === 0 ? esc(n) : `<div class="cell-sub">+ ${esc(n)}</div>`)).join('')}</td>
        <td>${s.status === 'active' ? badge('Active', 'green') : statusBadge(s.status)}</td>
        <td class="hide-sm">${s.auth_user_id ? badge('Linked', 'teal') : badge('No login yet', 'amber')}</td>
        <td class="hide-sm mono">${esc(s.employee_id)}</td>
        <td class="actions">${manage && s.id !== me.staff.id ? `<button class="btn btn-outline btn-sm" data-action="edit-staff" data-id="${esc(s.id)}">Edit</button>` : s.id === me.staff.id ? '<span class="cell-sub">You</span>' : ''}</td>
      </tr>`).join('')}</tbody></table></div>`;

    const matrix = `<div class="table-wrap"><table class="table matrix"><thead><tr><th>Permission</th>${roles.map((r) => `<th>${esc(r.name)}</th>`).join('')}</tr></thead><tbody>
      ${perms.map((p) => `<tr><td><div class="cell-main mono">${esc(p.id)}</div><div class="cell-sub">${esc(p.description)}</div></td>
        ${roles.map((r) => `<td>${has.has(`${r.id}|${p.id}`) ? '<span class="yes">✓</span>' : '<span class="no">—</span>'}</td>`).join('')}</tr>`).join('')}
      </tbody></table></div>`;

    return `<div class="toolbar"><span class="grow"></span>${manage ? '<button class="btn btn-outline" data-action="create-staff">+ Create account</button><button class="btn btn-primary" data-action="invite-staff">+ Invite staff member</button>' : ''}</div>
      <div class="card">${table}</div>
      <div class="card" style="margin-top:20px"><div class="card-head"><div><h3>What each role can do</h3><p>Enforced by the database and the admin-action function, not by this page.</p></div></div>
      <div style="padding:8px 0 4px">${matrix}</div></div>`;
  };

  ACTIONS['invite-staff'] = () => {
    openModal({
      title: 'Invite a staff member',
      body: `
        <div class="field"><label for="invName">Full name *</label><input class="input" id="invName"></div>
        <div class="field"><label for="invEmail">Email *</label><input class="input" type="email" id="invEmail"></div>
        ${rolePicker('inv', [])}
        <p class="note" style="margin:0">A new email gets an invitation with a link to set a password. If the email already has a DoggyJi account that signs in with Google, that account is linked instead and no email is sent: staff sign in with a password only, so give them one with <b>Reset password</b> on their row. An existing password-only account is refused, because it does not prove the email is theirs.</p>`,
      foot: '<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="send">Send invite</button>',
      handlers: {
        send: async (btn) => {
          const full_name = $('#invName').value.trim();
          const email = $('#invEmail').value.trim().toLowerCase();
          if (!full_name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Enter a name and a valid email.', 'warning'); return; }
          const role_ids = pickedRoles('inv');
          if (!role_ids.length) { toast('Choose at least one role.', 'warning'); return; }
          await busy(btn, async () => {
            const result = await act('staff.invite', 'new', { full_name, email, role_ids, redirect_to: location.origin + location.pathname });
            closeModal();
            toast(result.invited
              ? `Invitation sent to ${email}.`
              : `${email} already had a Google account — linked, no email sent. Use Reset password on their row to give them a one-time password.`, 'success');
            renderCurrent();
          });
        },
      },
    });
  };

  /**
   * Shows a one-time password once. It is not kept anywhere in the page after
   * the box closes, and the server never records it.
   */
  function showTempPassword({ title, email, password, expires }) {
    openModal({
      title,
      subtitle: email,
      body: `
        <p style="margin-bottom:12px">Give this temporary password to them privately (in person or a direct message). It is shown <b>only now</b>.</p>
        <div class="field"><label for="tmpPw">Temporary password</label>
          <input class="input mono" id="tmpPw" readonly value="${esc(password)}"></div>
        <p class="note" style="margin:0">They sign in with ${esc(email)} and this password, and must then choose their own before doing anything else.
          It stops working on ${esc(fmtDate(expires))}.</p>`,
      foot: '<button class="btn btn-outline" data-action="m" data-id="copy">Copy password</button><button class="btn btn-primary" data-action="close-modal">Done</button>',
      handlers: {
        copy: async () => {
          try {
            await navigator.clipboard.writeText(password);
            toast('Password copied.', 'success');
          } catch (_) {
            $('#tmpPw').select();
            toast('Select the password and copy it.', 'warning');
          }
        },
      },
    });
  }

  ACTIONS['create-staff'] = () => {
    openModal({
      title: 'Create a staff account',
      body: `
        <div class="field"><label for="crName">Full name *</label><input class="input" id="crName"></div>
        <div class="field"><label for="crEmail">Email *</label><input class="input" type="email" id="crEmail"></div>
        ${rolePicker('cr', [])}
        <p class="note" style="margin:0">Makes their login now, with no email sent. You get a temporary password to give them; at their first sign-in they must choose their own. Use this when invitation emails do not arrive. An email that already has a DoggyJi account is refused — use Invite for those.</p>`,
      foot: '<button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="create">Create account</button>',
      handlers: {
        create: async (btn) => {
          const full_name = $('#crName').value.trim();
          const email = $('#crEmail').value.trim().toLowerCase();
          if (!full_name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Enter a name and a valid email.', 'warning'); return; }
          const role_ids = pickedRoles('cr');
          if (!role_ids.length) { toast('Choose at least one role.', 'warning'); return; }
          await busy(btn, async () => {
            const r = await act('staff.create', 'new', { full_name, email, role_ids });
            renderCurrent();
            showTempPassword({ title: 'Account created', email, password: r.temp_password, expires: r.temp_password_expires_at });
          });
        },
      },
    });
  };

  ACTIONS['edit-staff'] = (id) => {
    const s = staffRows.find((x) => x.id === id);
    if (!s) return;
    openModal({
      title: s.full_name,
      subtitle: s.email,
      body: `
        ${rolePicker('st', staffRoles[s.id] || [s.role_id])}
        <div class="field"><label for="stStatus">Status</label><select class="select" id="stStatus">${[['active', 'Active'], ['suspended', 'Suspended'], ['disabled', 'Disabled']]
    .map(([v, l]) => `<option value="${v}" ${v === s.status ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <span class="hint">Suspended or disabled staff cannot use the portal. Their sign-in still works for the app.</span></div>`,
      foot: `${s.auth_user_id ? '<button class="btn btn-ghost left" data-action="m" data-id="reset">Reset password</button>' : ''}
        <button class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn btn-primary" data-action="m" data-id="save">Save</button>`,
      handlers: {
        reset: async (btn) => {
          const ok = await confirmBox({
            title: `Reset ${s.full_name}'s password?`,
            message: 'Their current password stops working. You get a temporary one to give them, and they must choose their own at their next sign-in.',
            confirmLabel: 'Reset password', tone: 'danger',
          });
          if (ok == null) return;
          await busy(btn, async () => {
            const r = await act('staff.reset_password', s.id);
            showTempPassword({ title: 'Password reset', email: s.email, password: r.temp_password, expires: r.temp_password_expires_at });
          });
        },
        save: async (btn) => {
          const changes = {};
          const role_ids = pickedRoles('st');
          if (!role_ids.length) { toast('Choose at least one role.', 'warning'); return; }
          const had = [...(staffRoles[s.id] || [s.role_id])].sort().join();
          if ([...role_ids].sort().join() !== had) changes.role_ids = role_ids;
          if ($('#stStatus').value !== s.status) changes.status = $('#stStatus').value;
          if (!Object.keys(changes).length) { closeModal(); return; }
          await busy(btn, async () => {
            await act('staff.update', s.id, changes);
            closeModal();
            toast('Staff member updated.', 'success');
            renderCurrent();
          });
        },
      },
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // Audit log
  // ════════════════════════════════════════════════════════════════════════════
  let auditRows = [];

  const auditActor = (a) => a.actor?.name || a.actor?.email || a.actor?.employee_id || 'System';
  const auditTarget = (a) => [a.target?.type, a.target?.id ? shortId(a.target.id) : null].filter(Boolean).join(' · ') || '—';

  /** The audit rows matching the filters on screen; `result` overrides the result filter. */
  function auditQuery(select, options, result = state.audit.result) {
    const { q: search, from, to } = state.audit;
    let query = sb.from('admin_audit_logs').select(select, options);
    if (result !== 'all') query = query.eq('result', result);
    if (from) query = query.gte('created_at', new Date(`${from}T00:00:00`).toISOString());
    if (to) {
      const end = new Date(`${to}T00:00:00`);
      end.setDate(end.getDate() + 1);
      query = query.lt('created_at', end.toISOString());
    }
    const term = search.replace(/[,()%*\\]/g, ' ').trim();
    if (term) {
      query = query.or(['event_name', 'actor->>name', 'actor->>email', 'actor->>employee_id', 'target->>id', 'target->>type']
        .map((c) => `${c}.ilike.%${term}%`).join(','));
    }
    // (created_at, id): a stable order, so pages and exports never skip or repeat a row.
    return query.order('created_at', { ascending: false }).order('id', { ascending: false });
  }

  RENDER.audit = async () => {
    const { result, q: term, from, to } = state.audit;
    const page = state.audit.page || 0;
    const head = { count: 'exact', head: true };
    const [{ rows, total }, ...tabCounts] = await Promise.all([
      pageOf(auditQuery('*', { count: 'exact' }), page),
      ...['all', 'SUCCESS', 'DENIED', 'FAILURE'].map((r) => auditQuery('id', head, r).then((x) => (x.error ? null : x.count))),
    ]);
    auditRows = rows;
    const counts = { all: tabCounts[0], SUCCESS: tabCounts[1], DENIED: tabCounts[2], FAILURE: tabCounts[3] };

    const table = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr>
      <th>When</th><th>Staff</th><th>Event</th><th class="hide-sm">Target</th><th>Result</th><th></th></tr></thead><tbody>
      ${rows.map((a) => `<tr>
        <td class="nowrap">${esc(fmtDateTime(a.created_at))}</td>
        <td><div class="cell-main">${esc(auditActor(a))}</div><div class="cell-sub">${esc(a.actor?.role ? titleCase(a.actor.role) : '')}</div></td>
        <td class="mono">${esc(a.event_name)}</td>
        <td class="hide-sm">${esc(auditTarget(a))}</td>
        <td>${badge(a.result || '—', a.result === 'SUCCESS' ? 'green' : a.result === 'DENIED' ? 'red' : 'amber')}</td>
        <td class="actions"><button class="btn btn-ghost btn-sm" data-action="open-audit" data-id="${esc(a.id)}">Inspect</button></td>
      </tr>`).join('')}</tbody></table></div>`
      : emptyHtml('📜', 'No matching entries', 'Staff actions are recorded here as they happen.');

    return `<div class="toolbar">
        ${tabsHtml('audit', 'result', [['all', 'All'], ['SUCCESS', 'Success'], ['DENIED', 'Denied'], ['FAILURE', 'Failed']], result, counts)}
        <span class="grow"></span>
        <label class="cell-sub" for="auditFrom">From</label><input class="input" type="date" id="auditFrom" value="${esc(from)}">
        <label class="cell-sub" for="auditTo">To</label><input class="input" type="date" id="auditTo" value="${esc(to)}">
        <input class="input search" id="auditSearch" placeholder="Search event, staff or target" value="${esc(term)}">
        ${can('audit.export') ? '<button class="btn btn-outline" data-action="export-audit">Export JSON</button>' : ''}
      </div><div class="card">${table}</div>${pagerHtml('audit', page, total)}
      <p class="note">Every entry is searchable. The tabs, search and dates apply to all entries, and Export downloads everything that matches them, not only this page. Entries cannot be edited or deleted.</p>`;
  };

  AFTER.audit = () => {
    const input = document.getElementById('auditSearch');
    if (!input) return;
    input.addEventListener('input', debounce(() => {
      state.audit.q = input.value;
      state.audit.page = 0;
      renderCurrent().then(() => {
        const again = document.getElementById('auditSearch');
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      });
    }, 300));
    for (const [id, key] of [['auditFrom', 'from'], ['auditTo', 'to']]) {
      document.getElementById(id)?.addEventListener('change', (e) => {
        state.audit[key] = e.target.value;
        state.audit.page = 0;
        renderCurrent();
      });
    }
  };

  ACTIONS['open-audit'] = (id) => {
    const a = auditRows.find((x) => x.id === id);
    if (!a) return;
    openModal({
      title: a.event_name,
      subtitle: `${fmtDateTime(a.created_at)} · ${a.result}`,
      wide: true,
      body: `<div class="detail-grid">
          <div class="detail"><div class="k">Staff</div><div class="v">${esc(auditActor(a))}${a.actor?.email ? ` · ${esc(a.actor.email)}` : ''}</div></div>
          <div class="detail"><div class="k">Target</div><div class="v">${esc(a.target?.type || '—')} <span class="mono">${esc(a.target?.id || '')}</span></div></div>
          ${a.business?.reason_text ? `<div class="detail full"><div class="k">Reason</div><div class="quote">${esc(a.business.reason_text)}</div></div>` : ''}
        </div>
        <div class="section-title">Full record</div><pre class="json">${esc(JSON.stringify(a, null, 2))}</pre>`,
    });
  };

  // Export reads the matching entries a thousand at a time, up to this many.
  const AUDIT_EXPORT_BATCH = 1000;
  const AUDIT_EXPORT_MAX = 50000;

  ACTIONS['export-audit'] = async (_id, btn) => {
    if (!can('audit.export')) return;
    await busy(btn, async () => {
      // Each batch continues after the last row of the one before (by
      // created_at, id), not at an offset: staff acting while the export runs
      // add rows at the top, which shifted offsets and repeated entries.
      const out = [];
      let total = 0;
      let last = null;
      while (out.length < AUDIT_EXPORT_MAX) {
        let query = auditQuery('*', out.length ? {} : { count: 'exact' });
        if (last) {
          const at = `"${last.created_at}"`;
          query = query.or(`created_at.lt.${at},and(created_at.eq.${at},id.lt.${last.id})`);
        }
        const { data, error, count } = await query.limit(AUDIT_EXPORT_BATCH);
        if (error) throw error;
        if (!out.length) total = count ?? 0;
        const rows = data || [];
        out.push(...rows);
        if (rows.length < AUDIT_EXPORT_BATCH) break;
        last = rows[rows.length - 1];
      }
      const { from, to, result } = state.audit;
      const tag = [result !== 'all' ? result.toLowerCase() : '', from, to ? `to-${to}` : ''].filter(Boolean).join('-');
      download(`doggyji-audit-${new Date().toISOString().slice(0, 10)}${tag ? `-${tag}` : ''}.json`, JSON.stringify(out, null, 2));
      if (out.length < total) {
        toast(`Exported the newest ${out.length.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} matching entries. Narrow the dates to export the rest.`, 'warning');
      } else {
        toast(`Exported ${out.length.toLocaleString('en-IN')} entries.`, 'success');
      }
    });
  };

  // ════════════════════════════════════════════════════════════════════════════
  // App updates (app_config): the latest and the minimum build the app is told about
  // ════════════════════════════════════════════════════════════════════════════
  let appConfigRows = [];
  let appConfigUndo = {};
  const PLATFORM_LABEL = { android: 'Android (Google Play)', ios: 'iPhone (App Store)' };

  /** What an install of each age will see, for the given settings. */
  function updatePreview(latest, min) {
    if (!Number.isInteger(latest) || !Number.isInteger(min) || latest < 0 || min < 0) {
      return 'Enter whole numbers, 0 or more.';
    }
    if (min > latest) return 'The minimum build cannot be above the latest build.';
    const lines = [];
    if (min > 0) lines.push(`Build ${min - 1} or older: a “Please update” screen that cannot be dismissed. Nothing else in the app works until they update.`);
    if (latest > min) lines.push(`Builds ${min}–${latest - 1}: a prompt to update, shown at most once a day, that can be dismissed.`);
    lines.push(latest > 0 ? `Build ${latest} or newer: nothing.` : 'Nobody is asked to update.');
    return lines.join(' ');
  }

  RENDER.appupdates = async () => {
    appConfigRows = await q(sb.from('app_config').select('*').order('platform'));
    appConfigUndo = {};
    if (can('audit.view')) {
      // The last change for each platform, so a mistake can be put back.
      const { data } = await sb.from('admin_audit_logs').select('created_at, actor, target, change')
        .eq('event_name', 'app_config.save').eq('result', 'SUCCESS')
        .order('created_at', { ascending: false }).limit(40);
      (data || []).forEach((a) => {
        const platform = a.target?.id;
        if (platform && !appConfigUndo[platform] && a.change?.before) appConfigUndo[platform] = a;
      });
    }
    const cards = appConfigRows.map((c) => {
      const id = c.platform;
      const undo = appConfigUndo[id];
      return `<div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>${esc(PLATFORM_LABEL[id] || id)}</h3>
          <p>Last changed ${esc(ago(c.updated_at))}</p></div></div>
        <div style="padding:0 16px 16px">
          <div class="grid-2">
            <div class="field"><label for="ac-${esc(id)}-latest">Latest build</label>
              <input class="input" type="number" min="0" step="1" id="ac-${esc(id)}-latest" value="${esc(c.latest_build)}" data-ac="${esc(id)}"></div>
            <div class="field"><label for="ac-${esc(id)}-min">Minimum supported build</label>
              <input class="input" type="number" min="0" step="1" id="ac-${esc(id)}-min" value="${esc(c.min_build)}" data-ac="${esc(id)}"></div>
          </div>
          <div class="field"><label for="ac-${esc(id)}-msg">Message (optional, up to 300 characters)</label>
            <textarea class="textarea" maxlength="300" id="ac-${esc(id)}-msg">${esc(c.update_message || '')}</textarea></div>
          <div class="field"><label for="ac-${esc(id)}-url">Store link (https://)</label>
            <input class="input" id="ac-${esc(id)}-url" value="${esc(c.store_url || '')}"></div>
          <p class="note" id="ac-${esc(id)}-preview" style="margin:0 0 12px"></p>
          <div class="toolbar" style="margin:0">
            <button class="btn btn-primary" data-action="save-appconfig" data-id="${esc(id)}">Save</button>
            ${undo ? `<button class="btn btn-outline" data-action="restore-appconfig" data-id="${esc(id)}">Restore the values before the last change (${esc(fmtDateTime(undo.created_at))})</button>` : ''}
          </div></div></div>`;
    }).join('');
    return `${cards || emptyHtml('⬆️', 'No settings found', 'The app_config table has no rows.')}
      <p class="note">Raise the minimum only for a serious bug, and only once the newer build is available to everyone on the store: the older installs are blocked until they update. Latest build only prompts. “Restore” fills the form with the earlier values; you still press Save, so it is recorded like any other change.</p>`;
  };

  const readAppConfig = (id) => ({
    latest: Number($(`#ac-${id}-latest`).value),
    min: Number($(`#ac-${id}-min`).value),
    message: $(`#ac-${id}-msg`).value,
    url: $(`#ac-${id}-url`).value,
  });

  AFTER.appupdates = () => {
    const paint = (id) => {
      const el = document.getElementById(`ac-${id}-preview`);
      if (!el) return;
      const v = readAppConfig(id);
      el.textContent = `What people will see: ${updatePreview(v.latest, v.min)}`;
    };
    appConfigRows.forEach((c) => paint(c.platform));
    document.querySelectorAll('[data-ac]').forEach((input) => {
      input.addEventListener('input', () => paint(input.dataset.ac));
    });
  };

  ACTIONS['restore-appconfig'] = (id) => {
    const before = appConfigUndo[id]?.change?.before;
    if (!before) return;
    $(`#ac-${id}-latest`).value = before.latest_build;
    $(`#ac-${id}-min`).value = before.min_build;
    $(`#ac-${id}-msg`).value = before.update_message || '';
    $(`#ac-${id}-url`).value = before.store_url || '';
    $(`#ac-${id}-latest`).dispatchEvent(new Event('input'));
    toast('Earlier values filled in. Press Save to apply them.', 'info');
  };

  ACTIONS['save-appconfig'] = async (id, btn) => {
    const current = appConfigRows.find((c) => c.platform === id);
    if (!current) return;
    const v = readAppConfig(id);
    if (!Number.isInteger(v.latest) || !Number.isInteger(v.min) || v.latest < 0 || v.min < 0) {
      toast('Builds must be whole numbers, 0 or more.', 'warning');
      return;
    }
    if (v.min > v.latest) { toast('The minimum build cannot be above the latest build.', 'warning'); return; }
    const payload = { latest_build: v.latest, min_build: v.min, update_message: v.message, store_url: v.url };
    if (v.min > current.min_build) {
      const reason = await confirmBox({
        title: `Block builds below ${v.min}?`,
        message: `${updatePreview(v.latest, v.min)} Only continue if build ${v.min} or newer is already available to everyone on the store.`,
        confirmLabel: 'Raise the minimum',
        tone: 'danger',
        field: { label: 'Why is this needed?', required: true, placeholder: 'e.g. Build 3 fixes the notification crash' },
      });
      if (reason == null) return;
      payload.reason = reason;
      payload.confirm_min_raise = true;
    }
    await busy(btn, async () => {
      await act('app_config.save', id, payload);
      toast('Saved. The app picks this up the next time it opens.', 'success');
      renderCurrent();
    });
  };

  // ── Boot ───────────────────────────────────────────────────────────────────
  async function boot() {
    themeIcon();
    if (landingError) {
      showAuth('signin');
      toast(`That link did not work: ${landingError}. Ask for a new one.`, 'error');
      history.replaceState(null, '', location.pathname);
      return;
    }
    const { data: { session } } = await sb.auth.getSession();
    if (session && (landingType === 'invite' || landingType === 'recovery')) {
      showAuth('set-password', landingType);
      return;
    }
    if (!session) { showAuth('signin'); return; }
    await enter(false);
  }

  boot().catch((error) => {
    showAuth('signin');
    toast(error.message || 'Could not load staff access. Please try again.', 'error');
  });
})();
