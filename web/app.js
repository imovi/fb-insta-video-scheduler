const $ = (id) => document.getElementById(id);
const WEEKDAYS = [
  [1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun'],
];

let state = { config: {}, videos: [], counts: {}, env: {}, credentials: {} };
let skipDays = new Set();
let selected = new Set();   // queue rows ticked by the user
let browseFiles = [];       // folder listing shown in the picker dialog

/* ---------------------------- appearance --------------------------- */

/**
 * Auto, light, dark — in that order, from one button.
 *
 * Auto is the default and follows the phone, which is right nearly always.
 * The override exists because the phone is usually on a schedule and this
 * screen is usually opened at whatever hour a post did or did not go out; a
 * white page at 3am, or a black one in daylight, is a small thing that makes
 * somebody stop using a tool on their phone.
 *
 * Applied to <html> rather than <body> so the page has its colour before the
 * first paint — set from an inline script in the head, then kept in step here.
 */
const APPEARANCE = [
  { id: 'auto', icon: '◐', label: 'Appearance: auto — follows your phone' },
  { id: 'light', icon: '☀', label: 'Appearance: light' },
  { id: 'dark', icon: '☾', label: 'Appearance: dark' },
];

function applyAppearance(id) {
  const mode = APPEARANCE.find((m) => m.id === id) || APPEARANCE[0];
  if (mode.id === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = mode.id;
  localStorage.setItem('reelsAppearance', mode.id);

  const btn = $('btnAppearance');
  if (btn) {
    btn.textContent = mode.icon;
    btn.title = mode.label;
    btn.setAttribute('aria-label', mode.label);
  }
}

applyAppearance(localStorage.getItem('reelsAppearance') || 'auto');

/**
 * How tall the two sticky bars actually are, published as CSS variables.
 *
 * The tab strip sticks under the header and the scope bar sticks under both,
 * so each needs to know the height of what is above it. Those were written in
 * as pixel numbers and were wrong the moment anything changed — the header
 * grows a row when the standby pill appears, and shrinks again on a wide
 * screen, and either way the strip ended up floating over the title or
 * hovering below it with a stripe of page showing through.
 */
function measureBars() {
  const set = (name, el) => {
    if (el) document.documentElement.style.setProperty(name, `${Math.round(el.getBoundingClientRect().height)}px`);
  };
  set('--topbar-h', document.querySelector('.topbar'));
  set('--tabs-h', document.querySelector('.tabs'));
}

measureBars();
addEventListener('resize', measureBars);
// The header's height depends on what is in it, and that arrives with the
// first /api/state — a ResizeObserver catches it without renderEnv having to
// remember to say so.
if (window.ResizeObserver) {
  const bars = new ResizeObserver(measureBars);
  for (const sel of ['.topbar', '.tabs']) {
    const el = document.querySelector(sel);
    if (el) bars.observe(el);
  }
}

$('btnAppearance').onclick = () => {
  const now = localStorage.getItem('reelsAppearance') || 'auto';
  const next = APPEARANCE[(APPEARANCE.findIndex((m) => m.id === now) + 1) % APPEARANCE.length];
  applyAppearance(next.id);
};

/* ------------------------------ helpers ---------------------------- */

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || (options.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  // The session cookie expired or the server restarted with a new secret —
  // there is nothing useful to show, so go straight back to the password form.
  if (res.status === 401) {
    location.href = '/login.html';
    throw new Error('Session expired — signing in again.');
  }

  // A route this page knows about but the server does not means the browser
  // reloaded into new JavaScript while the Node process kept running the old
  // build. It looks exactly like a dead button, so name it. Genuine "not found"
  // answers come back as JSON and fall through to the normal error below.
  let data;
  try {
    data = await res.json();
  } catch {
    if (res.status === 404) {
      throw new Error(`This server has no ${path} — the page is newer than the build that is running. Restart the server (npm start).`);
    }
    throw new Error(`The server answered HTTP ${res.status} with something that is not JSON.`);
  }

  if (!data.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function say(el, message, kind = '') {
  el.className = `result ${kind}`;
  el.textContent = message;
}

function splitList(value, sep = /[\s,]+/) {
  return String(value || '').split(sep).map((s) => s.trim()).filter(Boolean);
}

function busy(on) {
  document.querySelectorAll('button').forEach((b) => { b.disabled = on; });
  // Letting go of "busy" must not hand back buttons the current scope forbids.
  if (!on) applyScopeLocks();
}

/** Polls a background job until it finishes, streaming progress into `el`. */
async function follow(job, el, label) {
  say(el, `${label}…`);
  for (;;) {
    const { job: current } = await api(`/api/jobs/${job.id}`);
    if (current.progress) {
      const p = current.progress;
      say(el, `${label}… ${p.done ?? p.uploaded ?? p.checked ?? 0}/${p.total ?? '?'} — ${p.current ?? ''}`);
    }
    if (current.state === 'done') return current.result;
    if (current.state === 'error') throw new Error(current.error);
    await new Promise((r) => setTimeout(r, 700));
  }
}

/* --------------------------------- tabs ---------------------------- */

/**
 * One long scrolling page hid the Queue behind five other cards. Each card now
 * belongs to a tab and only one group shows at a time; the choice is kept in
 * localStorage so a refresh lands you back where you were.
 */
const tabScroll = new Map();

function showTab(name) {
  const leaving = document.body.dataset.view;
  if (leaving) tabScroll.set(leaving, window.scrollY);
  document.body.dataset.view = name;
  document.querySelectorAll('[data-tab]').forEach((card) => {
    card.dataset.offTab = String(card.dataset.tab !== name);
  });
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.classList.toggle('on', btn.dataset.go === name);
  });
  localStorage.setItem('reelsTab', name);
  // Coming back to a tab returns to the same spot; pressing the tab you are
  // already on goes to the top.
  window.scrollTo({ top: leaving === name ? 0 : (tabScroll.get(name) ?? 0) });
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.onclick = () => showTab(btn.dataset.go);
});

/**
 * Settings holds four long panels — people, Facebook, the AI key, Telegram —
 * and only one is ever being worked on. Same idea as the tabs, one level down.
 */
function showPane(name) {
  document.querySelectorAll('[data-pane]').forEach((el) => {
    if (el.classList.contains('subtab')) el.classList.toggle('on', el.dataset.pane === name);
    else el.dataset.offPane = String(el.dataset.pane !== name);
  });
  localStorage.setItem('reelsPane', name);
}

document.querySelectorAll('.subtab').forEach((btn) => {
  btn.onclick = () => showPane(btn.dataset.pane);
});

/** The pane to land on: the remembered one, unless this role cannot see it. */
function firstVisiblePane() {
  const wanted = localStorage.getItem('reelsPane');
  const visible = [...document.querySelectorAll('.subtab')].filter((b) => !b.hidden);
  if (visible.some((b) => b.dataset.pane === wanted)) return wanted;
  return visible[0]?.dataset.pane ?? 'facebook';
}

/**
 * The tab to open on load.
 *
 * "accounts" was a tab of its own before Settings absorbed it, and a browser
 * that last sat on it would otherwise come back to a page with every card
 * hidden and no clue why.
 */
function startingTab() {
  const stored = localStorage.getItem('reelsTab');
  if (stored === 'accounts') return 'settings';
  const known = [...document.querySelectorAll('.tab')].map((b) => b.dataset.go);
  return known.includes(stored) ? stored : 'setup';
}

/* ------------------------- password visibility --------------------- */

/** Adds the show/hide eye to every password box, including the login page. */
function wirePasswordEyes(root = document) {
  root.querySelectorAll('.pw').forEach((wrap) => {
    if (wrap.querySelector('.eye')) return;
    const input = wrap.querySelector('input');
    if (!input) return;

    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'eye';
    eye.setAttribute('aria-label', 'Show password');
    eye.textContent = '👁';
    eye.onclick = () => {
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      eye.classList.toggle('on', !showing);
      eye.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      input.focus();
    };
    wrap.append(eye);
  });
}

/* ------------------------------ rendering -------------------------- */

/* -------------------------------- account -------------------------- */

/** Shows who is signed in and hides whatever this role cannot use. */
function renderAuth() {
  const user = state.user;
  const abilities = state.abilities || {};
  const signedIn = Boolean(user) && !user.local;

  $('whoami').hidden = !signedIn;
  $('btnMyPassword').hidden = !signedIn;
  $('btnLogout').hidden = !signedIn;
  if (signedIn) $('whoami').textContent = `${user.email} · ${ROLE_LABELS[user.role] || user.role}`;

  // Each Settings pane answers to a different ability, so they are hidden one
  // by one rather than the whole tab — an admin has no business in People but
  // every business in the Facebook token.
  $('accountsCard').hidden = !abilities.users;
  document.querySelector('.subtab[data-pane="accounts"]').hidden = !abilities.users;
  for (const pane of ['facebook', 'ai', 'telegram']) {
    document.querySelector(`.subtab[data-pane="${pane}"]`).hidden = !abilities.credentials;
  }

  const anySettings = abilities.users || abilities.credentials;
  document.querySelector('.tab[data-go="settings"]').hidden = !anySettings;
  if (anySettings) showPane(firstVisiblePane());

  // Buttons that would only come back 403 are better not shown at all.
  for (const [id, ability] of PERMISSION_MAP) {
    const el = document.getElementById(id);
    if (el) el.hidden = !abilities[ability];
  }
}

const ROLE_LABELS = { superadmin: 'Super admin', admin: 'Admin', editor: 'Editor' };

const PERMISSION_MAP = [
  ['btnAddPage', 'credentials'],
  ['btnUpload', 'publish'],
  ['btnPostAll', 'publish'],
  ['btnAutopilot', 'publish'],
  ['btnBulkUpload', 'publish'],
  ['btnBulkNow', 'publish'],
  ['btnBulkDelete', 'publish'],
  // Reading insights cannot change a reel, but it spends the Page token — and
  // the token is not an editor's to spend.
  ['btnRefreshInsights', 'publish'],
];

$('btnLogout').onclick = async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } finally {
    location.href = '/login.html';
  }
};

/* ------------------------------- passwords ------------------------- */

// Set when a super admin is resetting someone else; null means "my own".
let passwordTargetId = null;

$('btnMyPassword').onclick = () => openPasswordDialog(null);

function openPasswordDialog(userId, email) {
  passwordTargetId = userId;
  $('passwordTitle').textContent = userId ? `Set a new password for ${email}` : 'Change your password';
  // Resetting someone else's password does not require knowing their old one.
  $('currentPasswordRow').hidden = Boolean(userId);
  $('currentPassword').value = '';
  $('newPassword').value = '';
  $('passwordDialog').showModal();
}

$('passwordSave').onclick = async () => {
  const target = $('usersResult').isConnected && passwordTargetId ? $('usersResult') : $('jobStatus');
  try {
    if (passwordTargetId) {
      await api(`/api/users/${passwordTargetId}/password`, {
        method: 'POST',
        body: { password: $('newPassword').value },
      });
      say(target, 'Password updated.', 'success');
    } else {
      await api('/api/account/password', {
        method: 'POST',
        body: { currentPassword: $('currentPassword').value, newPassword: $('newPassword').value },
      });
      say(target, 'Your password has been changed.', 'success');
    }
  } catch (err) {
    say(target, err.message, 'error');
  }
};

/* ------------------------------- accounts -------------------------- */

async function renderUsers() {
  if (!state.abilities?.users) return;
  const { users, lockouts, lockout } = await api('/api/users');
  renderLockouts(lockouts, lockout);
  const body = $('users').querySelector('tbody');

  body.innerHTML = users.map((u) => `
    <tr>
      <td data-label="Email">${escapeHtml(u.email)}${u.id === state.user.id ? ' <span class="hint">(you)</span>' : ''}</td>
      <td data-label="Role">
        <select data-role-for="${u.id}">
          ${Object.entries(ROLE_LABELS).map(([value, label]) =>
            `<option value="${value}"${u.role === value ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
      </td>
      <td data-label="Added">${new Date(u.created_at * 1000).toLocaleDateString()}</td>
      <td data-label="" class="actions">
        <button class="ghost small" data-reset-for="${u.id}" data-email="${escapeHtml(u.email)}">Reset password</button>
        <button class="danger-text small" data-delete-user="${u.id}">Delete</button>
      </td>
    </tr>
  `).join('');

  body.querySelectorAll('[data-role-for]').forEach((select) => {
    select.onchange = async () => {
      try {
        await api(`/api/users/${select.dataset.roleFor}/role`, {
          method: 'POST',
          body: { role: select.value },
        });
        say($('usersResult'), 'Role updated.', 'success');
      } catch (err) {
        say($('usersResult'), err.message, 'error');
      }
      renderUsers();
    };
  });

  body.querySelectorAll('[data-reset-for]').forEach((btn) => {
    btn.onclick = () => openPasswordDialog(Number(btn.dataset.resetFor), btn.dataset.email);
  });

  body.querySelectorAll('[data-delete-user]').forEach((btn) => {
    btn.onclick = async () => {
      const row = btn.closest('tr');
      if (!confirm(`Remove ${row.querySelector('td').textContent.trim()}? They lose access immediately.`)) return;
      try {
        await api(`/api/users/${btn.dataset.deleteUser}`, { method: 'DELETE' });
        say($('usersResult'), 'Account removed.', 'success');
      } catch (err) {
        say($('usersResult'), err.message, 'error');
      }
      renderUsers();
    };
  });
}

/**
 * Addresses currently shut out of the login form.
 *
 * Hidden entirely when the list is empty — a permanent "Locked out" heading
 * with nothing under it reads as a standing alarm.
 */
function renderLockouts(lockouts = [], rule = {}) {
  const block = $('lockoutBlock');
  block.hidden = !lockouts.length;

  $('lockoutRule').textContent = rule.maxAttempts
    ? `${rule.maxAttempts} wrong tries locks an address for ${rule.minutes} minutes`
    : '';
  if (!lockouts.length) return;

  const body = $('lockouts').querySelector('tbody');
  body.innerHTML = lockouts.map((l) => `
    <tr>
      <td data-label="Address"><code>${escapeHtml(l.ip)}</code></td>
      <td data-label="Wrong tries" class="num">${l.attempts}</td>
      <td data-label="Last try">${escapeHtml(formatWhen(l.lastAt))}</td>
      <td data-label="Clears in" class="num">${l.minutesLeft} min</td>
      <td data-label="" class="actions">
        <button class="primary small" data-unlock="${escapeHtml(l.ip)}">Let them in</button>
      </td>
    </tr>`).join('');

  body.querySelectorAll('[data-unlock]').forEach((btn) => {
    btn.onclick = async () => {
      const ip = btn.dataset.unlock;
      busy(true);
      try {
        await api(`/api/lockouts/${encodeURIComponent(ip)}`, { method: 'DELETE' });
        say($('usersResult'), `${ip} can try again now.`, 'success');
      } catch (err) {
        say($('usersResult'), err.message, 'error');
      } finally {
        busy(false);
      }
      renderUsers();
    };
  });
}

$('btnNewUser').onclick = () => {
  $('newUserEmail').value = '';
  $('newUserPassword').value = '';
  $('newUserRole').value = 'editor';
  $('userError').hidden = true;
  $('userEditor').showModal();
  $('newUserEmail').focus();
};

/**
 * The dialog stays open when the save is refused.
 *
 * The button sits in a `method="dialog"` form, so without preventDefault it
 * closed on every press — including the refusals. The password has to be ten
 * characters and the address has to be free, so being turned down on the first
 * try is the common case, and it used to mean the box vanished and the reason
 * appeared on the panel behind it, with everything typed already thrown away.
 */
$('userSave').onclick = async (e) => {
  e.preventDefault();
  $('userError').hidden = true;
  try {
    await api('/api/users', {
      method: 'POST',
      body: {
        email: $('newUserEmail').value,
        password: $('newUserPassword').value,
        role: $('newUserRole').value,
      },
    });
  } catch (err) {
    $('userError').hidden = false;
    say($('userError'), err.message, 'error');
    return;
  }
  $('userEditor').close();
  say($('usersResult'), `${$('newUserEmail').value} added.`, 'success');
  renderUsers();
};

/* ------------------------------- autopilot ------------------------- */

// The plan can be a hundred rows long; showing the next few keeps the card
// readable, with the rest one click away.
const PLAN_PREVIEW = 12;
let planExpanded = false;

/**
 * The "coming up" table: every waiting video with the date and time autopilot
 * will post it, in the real order of events across categories.
 */
function renderPlan(autopilot) {
  const manyPages = (autopilot.pages || []).length > 1;
  const plan = (autopilot.upcoming || [])
    .filter((p) => showingAllPages() || p.pageId === currentPageId)
    .filter((p) => currentCategoryId === ALL || p.categoryId === currentCategoryId);
  const body = $('autoPlan').querySelector('tbody');

  if (!plan.length) {
    const where = showingAllPages()
      ? ''
      : ` in ${escapeHtml(currentPage().name)}${showingAll() ? '' : ` / ${escapeHtml(currentCategory().name)}`}`;
    body.innerHTML = `<tr class="empty-row"><td colspan="5" style="color:var(--muted)">Nothing waiting${where
    } — every video with a caption has been posted.</td></tr>`;
    $('autoPlanNote').textContent = '';
    $('btnPlanMore').hidden = true;
    return;
  }

  const shown = planExpanded ? plan : plan.slice(0, PLAN_PREVIEW);

  body.innerHTML = shown.map((p, i) => `
    <tr${p.due ? ' class="due-row"' : ''}>
      <td data-label="#">${i + 1}</td>
      <td data-label="File" class="file">${p.pinned ? '📌 ' : ''}${escapeHtml(p.filename)}</td>
      <td data-label="Category">${manyPages ? `${escapeHtml(p.page)} / ` : ''}${escapeHtml(p.category)}</td>
      <td data-label="Date">${escapeHtml(p.date)}</td>
      <td data-label="Time"><strong>${escapeHtml(p.time)}</strong>${
        p.due ? ' <span class="pinned">— due now</span>' : ''}</td>
    </tr>`).join('');

  const last = plan[plan.length - 1];
  $('autoPlanNote').textContent =
    `${plan.length} waiting · last one ${last.date} at ${last.time} · times in ${autopilot.timezone}`
    + (autopilot.enabled ? '' : ' · autopilot is off, so none of this runs yet');

  $('btnPlanMore').hidden = plan.length <= PLAN_PREVIEW;
  $('btnPlanMore').textContent = planExpanded ? `Show first ${PLAN_PREVIEW}` : `Show all ${plan.length}`;
}

$('btnPlanMore').onclick = () => {
  planExpanded = !planExpanded;
  renderAutopilot();
};

// Reads can overlap — flip the master switch twice quickly and the first
// answer, describing the state before either click, can land after the second.
// Only the newest read is allowed to paint.
let autopilotRead = 0;

/**
 * The per-page waiting counts from the last autopilot read.
 *
 * Kept because /api/state does not carry them — "waiting" is not "has videos",
 * it is what the queue would actually reach, so a category holding four
 * unchecked files reads 0 here and that is the honest number.
 */
let autopilotPages = [];

async function renderAutopilot() {
  const read = ++autopilotRead;
  try {
    const { autopilot } = await api('/api/autopilot');
    if (read !== autopilotRead) return;

    paused = Boolean(autopilot.paused);
    postingDisabled = Boolean(autopilot.postingDisabled);
    autopilotPages = autopilot.pages || [];
    renderSystem();
    renderCategoryList();

    // Paused wins over enabled, and AUTOPILOT=off wins over both: the config
    // underneath may well say the schedule is running, and this copy still
    // cannot put a single reel out. Saying "On" here was a plain lie.
    $('autoState').textContent = autopilot.postingDisabled
      ? 'Standby — this copy cannot post'
      : autopilot.paused
        ? 'Held — system paused'
        : autopilot.enabled
          ? (autopilot.running ? 'Posting now…' : 'On')
          : 'Off';
    $('autoState').className = (autopilot.paused || autopilot.postingDisabled)
      ? 'off' : (autopilot.enabled ? 'on' : 'off');

    // The plan below is still worth showing — it is what this queue would do —
    // but not without saying that none of it will happen here.
    $('autoStandby').hidden = !autopilot.postingDisabled;
    $('autoPinned').textContent = autopilot.pinned
      ? `${autopilot.pinned} waiting for their own time`
      : 'none';

    // Skipped videos are easy to never notice — the queue keeps running, which
    // is the point, but somebody still has to be told they were left behind.
    const skipped = autopilot.abandoned || [];
    $('autoSkipped').hidden = !skipped.length;
    if (skipped.length) {
      $('autoSkipped').innerHTML = `<strong>${skipped.length} video(s) skipped after ${
        skipped[0].attempts} failed tries</strong> — the queue carried on without them. `
        + `Fix the reason, then press Retry on the row in the Queue tab.<div class="hint">${
          skipped.slice(0, 4).map((s) => escapeHtml(s.filename)).join(', ')}${
          skipped.length > 4 ? ` and ${skipped.length - 4} more` : ''}</div>`;
    }

    // One row per category: they have separate slots and separate queues, so a
    // single "next post" would say nothing about the others.
    //
    // Categories live under a page now, so the rows are flattened out of them,
    // scoped the same way everything else on the page is. A category is dimmed
    // when its own page is switched off too — the page's switch outranks it.
    //
    // The page name is only shown once there is more than one: a single-page
    // install should read exactly as it did before pages existed.
    const list = autopilot.pages || [];
    const manyPages = list.length > 1;
    const rows = list
      .filter((p) => showingAllPages() || p.id === currentPageId)
      .flatMap((p) => p.categories.map((c) => ({
        ...c,
        pageName: p.name,
        enabled: c.enabled && p.enabled,
      })))
      .filter((c) => currentCategoryId === ALL || c.id === currentCategoryId);

    $('autoCategories').querySelector('tbody').innerHTML = rows
      .map((c) => `
      <tr${c.enabled ? '' : ' class="dim"'}>
        <td data-label="Category">${manyPages ? `${escapeHtml(c.pageName)} / ` : ''}${escapeHtml(c.name)}${c.enabled ? '' : ' <span class="hint">(paused)</span>'}</td>
        <td data-label="Next post">${c.nextSlot
          ? escapeHtml(c.nextSlot.at) + (c.nextSlot.due ? ' <span class="pinned">— due</span>' : '')
          : '<span class="hint">no slots switched on</span>'}</td>
        <td data-label="Waiting">${c.waiting}</td>
        <td data-label="Held back">${c.blocked?.total
          ? `<span class="pinned">${c.blocked.total}</span> <span class="hint">${escapeHtml(c.blockedWhy)}</span>`
          : '—'}</td>
        <td data-label="Up next">${c.upNext ? escapeHtml(c.upNext) : '—'}</td>
      </tr>`).join('');

    renderPlan(autopilot);

    $('btnAutopilot').textContent = autopilot.enabled ? 'Turn off' : 'Turn on';
    $('btnAutopilot').className = autopilot.enabled ? 'ghost' : 'primary';

    if (autopilot.lastEvent) {
      const { state: kind, message } = autopilot.lastEvent;
      say($('autoResult'), `Last: ${message}`, kind === 'error' ? 'error' : 'success');
    }
  } catch {
    /* autopilot is a read-only panel — a hiccup here must not break refresh */
  }
}

$('btnAutopilot').onclick = async () => {
  const turningOn = $('btnAutopilot').textContent === 'Turn on';
  try {
    await api('/api/autopilot', { method: 'POST', body: { enabled: turningOn } });
    say($('autoResult'), turningOn ? 'Autopilot is on.' : 'Autopilot is off.', 'success');
  } catch (err) {
    say($('autoResult'), err.message, 'error');
  }
  renderAutopilot();
};

function renderEnv() {
  const { fbConfigured, anthropicConfigured, graphVersion } = state.env;
  postingDisabled = Boolean(state.env.postingDisabled);

  // Two rows, and the split is the point. The top one is the state of the
  // thing right now — can this copy post, is Facebook connected — which is
  // what somebody opening this at 3am is checking. The bottom one is
  // reference: which AI key, which Graph version, which build is running. All
  // five on one line made the second kind shout as loudly as the first.
  $('envStatus').innerHTML = `
    <span class="env-row">
      ${postingDisabled
        ? '<span class="pill off" title="Started with AUTOPILOT=off — it can show the queue but every publish is refused">Standby — cannot post</span>'
        : ''}
      <span class="pill ${fbConfigured ? 'on' : 'off'}">Facebook ${fbConfigured ? 'ready' : 'not set'}</span>
    </span>
    <span class="env-row env-quiet">
      <span class="pill ${anthropicConfigured ? '' : 'off'}">AI ${anthropicConfigured ? 'ready' : 'not set'}</span>
      <span class="pill" title="Graph API version">${graphVersion}</span>
      ${state.env.deployed
        ? `<span class="pill" title="What deploy/push.sh last put on this server">${
          escapeHtml(state.env.deployed.split(/\s+/)[0])}</span>`
        : ''}
    </span>
  `;
  applyScopeLocks();
}

/* ------------------------------ categories ------------------------- */

/**
 * The category everything is scoped to, chosen once above the tabs.
 *
 * Three pickers used to decide this independently — one in Settings, one in the
 * Queue filter, one on the folder row — so it was easy to edit one product's
 * presets while looking at another's queue and wonder why nothing changed.
 *
 * '' means "all of them". That is a viewing mode: the queue and the autopilot
 * plan show every product, while the forms that write to a single category
 * step aside, because two products cannot share one form.
 */
const ALL = '';
let currentPageId = localStorage.getItem('reelsPage') ?? ALL;
let currentCategoryId = localStorage.getItem('reelsCategory') ?? ALL;

/**
 * "All pages" is a viewing mode and nothing more.
 *
 * Queue, Published, Insights and the autopilot plan show every page at once,
 * and every control that writes to one page steps aside — including the publish
 * buttons. Posting to the wrong Page is not undoable in any way that matters:
 * the people who saw it have seen it, whatever happens to the post afterwards.
 */
const showingAllPages = () => currentPageId === ALL;

/**
 * Whether the per-category forms have anything to point at.
 *
 * True under "all pages" as well as "all categories", because a category only
 * means something underneath a page — two pages may both have one called
 * "light", and a form editing "light" with no page chosen is editing nothing.
 */
const showingAll = () => showingAllPages() || currentCategoryId === ALL;

function pages() {
  return state.config?.pages || [];
}

/** The page being worked in. Meaningless while showing all — guard with showingAllPages(). */
function currentPage() {
  return pages().find((p) => p.id === currentPageId) || {};
}

function pageName(id) {
  return pages().find((p) => p.id === id)?.name ?? id ?? '—';
}

/** The categories of one page — the chosen one unless another is named. */
function categories(pageId = currentPageId) {
  return pages().find((p) => p.id === pageId)?.categories || [];
}

/** The category being edited. Meaningless while showing all — guard with showingAll(). */
function currentCategory() {
  return categories().find((c) => c.id === currentCategoryId) || {};
}

/** Names a category, which takes both ids: the pair is what identifies one. */
function categoryName(pageId, id) {
  return categories(pageId).find((c) => c.id === id)?.name ?? id ?? '—';
}

/**
 * Re-applies the locks that outlive any single render.
 *
 * Kept in one function because `busy(false)` re-enables every button on the
 * page, and would otherwise hand back a Save with nothing to save to, or a
 * Post now while the whole system is meant to be held.
 */
function applyScopeLocks() {
  for (const id of ['btnRenameCategory', 'btnDeleteCategory', 'btnSaveConfig']) {
    $(id).disabled = showingAll();
  }
  $('btnBulkPreset').disabled = showingAll() || selected.size === 0;

  // Importing needs a page: a file has to land in one page's folder and one
  // page's queue, and "all pages" names neither.
  for (const id of ['btnBrowse', 'btnScan', 'btnUploadFiles', 'btnAddCategory']) {
    if ($(id)) $(id).disabled = showingAllPages();
  }

  // Publishing needs a page for a much harder reason than the rest: it is the
  // one action on this screen that cannot be taken back.
  for (const id of ['btnUpload', 'btnPostNow', 'btnBulkUpload', 'btnBulkNow']) {
    if (showingAllPages()) $(id).disabled = true;
  }

  // The server refuses these anyway — this only saves the round trip and says
  // so up front, so a paused system never looks like a broken one.
  for (const id of ['btnUpload', 'btnPostNow', 'btnBulkUpload', 'btnBulkNow', 'btnAutopilot']) {
    if (paused || postingDisabled) $(id).disabled = true;
  }
}

/** Master switch state, mirrored from the server on every refresh. */
let paused = false;

/**
 * This copy was started with AUTOPILOT=off, so nothing it does can reach
 * Facebook. Unlike `paused` it cannot be changed from here — it takes an edit
 * to .env and a restart, which is the point: the switch belongs to whoever
 * decided which copy is the real one.
 */
let postingDisabled = false;

function renderSystem() {
  $('btnSystem').hidden = !state.abilities?.publish;
  $('btnSystem').textContent = paused ? 'System: paused' : 'System: on';
  $('btnSystem').className = paused ? 'warn small' : 'ghost small';
  $('pausedBanner').hidden = !paused;
  applyScopeLocks();
}

async function setPaused(next) {
  if (next && !confirm(
    'Pause the whole system?\n\n'
    + 'Autopilot stops and nothing can be posted to Facebook — by autopilot or by hand.\n'
    + 'Reels already scheduled on Facebook still go out at their times; this only\n'
    + 'stops anything new leaving this machine.',
  )) return;

  // Switching on is the direction that publishes, so it asks as well.
  if (!next) {
    const waiting = autopilotPages.flatMap((p) => p.categories || [])
      .reduce((sum, c) => sum + (c.waiting || 0), 0);
    if (!confirm(
      'Switch the system on?\n\n'
      + `${waiting} post(s) are waiting. If autopilot is on, the first one may go to Facebook right away.`,
    )) return;
  }

  const el = $('systemResult');
  el.hidden = false;
  busy(true);
  try {
    await api('/api/system', { body: { paused: next } });
    paused = next;
    // Paint it now. refresh() confirms it a moment later, but the banner for a
    // stopped system should not wait on a round trip to appear.
    renderSystem();
    say(el, next
      ? 'System paused — nothing will be posted.'
      : 'System is on. Autopilot picks up from the next slot, not the ones missed while paused.',
      next ? '' : 'success');
    await refresh();
  } catch (err) {
    say(el, `Could not ${next ? 'pause' : 'switch on'} the system — ${err.message}`, 'error');
  } finally {
    busy(false);
  }
}

$('btnSystem').onclick = () => setPaused(!paused);
$('btnResume').onclick = () => setPaused(false);

function renderScope() {
  const pageList = pages();
  // The scoped page was deleted — fall back to showing all rather than silently
  // working on a different Page's queue.
  if (!showingAllPages() && !pageList.some((p) => p.id === currentPageId)) currentPageId = ALL;

  const pageOptions = pageList
    .map((p) => `<option value="${p.id}">${escapeHtml(p.name)}${p.enabled ? '' : ' (paused)'}</option>`)
    .join('');
  // "All pages" is offered only when there is more than one. With a single page
  // it is a choice between a thing and the same thing.
  $('scopePage').innerHTML = pageList.length > 1
    ? `${pageOptions}<option value="">All pages</option>`
    : pageOptions;
  if (pageList.length === 1) currentPageId = pageList[0].id;
  $('scopePage').value = currentPageId;
  $('scopePage').parentElement.hidden = pageList.length === 0;

  const list = categories();
  // The scoped category was renamed away, deleted, or belongs to another page —
  // fall back to showing all rather than silently editing a different product.
  if (currentCategoryId !== ALL && !list.some((c) => c.id === currentCategoryId)) currentCategoryId = ALL;
  // One category is the same non-choice as one page. Leaving it on "all" only
  // locked the settings form behind a pick with a single answer.
  const onlyCategory = !showingAllPages() && list.length === 1;
  if (onlyCategory) currentCategoryId = list[0].id;
  document.querySelector('.scope').classList.toggle('single', pageList.length <= 1 && onlyCategory);

  const options = list.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');

  // Categories hang off the chosen page, so under "all pages" there is no list
  // to offer — only the one option that is honest there.
  $('scopePick').innerHTML = showingAllPages()
    ? '<option value="">All categories</option>'
    : (onlyCategory ? options : `${options}<option value="">All categories</option>`);
  $('scopePick').value = showingAllPages() ? ALL : currentCategoryId;
  $('scopePick').disabled = showingAllPages();

  // Both are destinations rather than view scope, so they follow the choice
  // above. "Move here" stays a select — moving videos between categories is the
  // whole point of it — but "add to" does not: while one category is in scope,
  // new files belong to the product you are looking at, and a second control
  // that can drift from it is only a way to import into the wrong place.
  for (const id of ['scanCategory', 'bulkCategory']) {
    const keep = $(id).value;
    $(id).innerHTML = options;
    $(id).value = showingAll() && list.some((c) => c.id === keep) ? keep : (currentCategoryId || list[0]?.id);
  }
  $('scanCategory').hidden = !showingAll();
  $('scanCategoryFixed').hidden = showingAll();
  $('scanCategoryFixed').textContent = showingAll() ? '' : currentCategory().name;

  // Which folder an import would actually read, so it is never a guess.
  $('scanFolder').textContent = showingAllPages()
    ? 'pick a Page to import into'
    : (currentPage().folder ? `into ${currentPage().folder}\\` : 'into the folder above');

  const where = showingAllPages()
    ? 'All pages'
    : `${currentPage().name}${showingAll() ? '' : ` / ${currentCategory().name}`}`;
  $('scopeName').textContent = where;
  $('queueScope').textContent = showingAllPages() && showingAll() ? 'All pages' : `Only ${where}`;

  document.querySelectorAll('.scope-notice').forEach((p) => { p.hidden = !showingAll(); });
  $('settingsBody').hidden = showingAll();
  $('presetsBody').hidden = showingAll();
  applyScopeLocks();
}

/** Everything below the scope bar reads the two ids, so both changes redraw it all. */
function onScopeChanged() {
  planExpanded = false;
  // Selections belong to rows that may no longer be on screen.
  selected.clear();

  renderScope();
  renderConfig();
  renderPresets();
  renderQueue();
  renderPublished();
  renderAutopilot();
  renderInsights();
}

$('scopePage').onchange = () => {
  currentPageId = $('scopePage').value;
  localStorage.setItem('reelsPage', currentPageId);
  // The category belonged to the page being left. Keeping its id would either
  // match nothing or, worse, match a same-named category on the new page.
  currentCategoryId = ALL;
  localStorage.setItem('reelsCategory', ALL);
  onScopeChanged();
};

$('scopePick').onchange = () => {
  currentCategoryId = $('scopePick').value;
  localStorage.setItem('reelsCategory', currentCategoryId);
  onScopeChanged();
};

/**
 * The category rows. One listener on the table, because the rows are redrawn
 * on every refresh and handlers bound to the old ones go with them.
 *
 * Delete says what it is about to do with the videos, by name and by number.
 * The server refuses without ?force for exactly that reason — so the count in
 * the question is the count the server just refused over, not a guess.
 */
$('categoryList').onclick = async (e) => {
  const btn = e.target.closest('button[data-cat-open],button[data-cat-rename],button[data-cat-remove]');
  if (!btn || btn.disabled) return;
  const { catOpen, catRename, catRemove } = btn.dataset;

  if (catOpen) {
    currentCategoryId = catOpen;
    localStorage.setItem('reelsCategory', currentCategoryId);
    return onScopeChanged();
  }

  const cat = categories().find((c) => c.id === (catRename || catRemove));
  if (!cat) return;

  if (catRename) {
    const name = prompt(`New name for "${cat.name}" on ${currentPage().name}:`, cat.name);
    if (!name?.trim() || name.trim() === cat.name) return;
    busy(true);
    try {
      await api(`/api/categories/${encodeURIComponent(cat.id)}`, {
        method: 'PATCH', body: { name: name.trim(), pageId: currentPageId },
      });
      await refresh();
    } catch (err) {
      say($('presetResult'), err.message, 'error');
    } finally {
      busy(false);
    }
    return;
  }

  const mine = (state.videos || [])
    .filter((v) => v.page_id === currentPageId && v.category_id === cat.id).length;
  const elsewhere = categories().find((c) => c.id !== cat.id);
  const warning = mine
    ? `Delete "${cat.name}" from ${currentPage().name}?\n\n`
      + `Its ${mine} video(s) move to "${elsewhere?.name}". Nothing is deleted from\n`
      + 'Facebook, and reels already published stay published.'
    : `Delete "${cat.name}" from ${currentPage().name}?\n\nIt holds no videos.`;
  if (!confirm(warning)) return;

  busy(true);
  try {
    const scope = `pageId=${encodeURIComponent(currentPageId)}${mine ? '&force=1' : ''}`;
    const { moved } = await api(`/api/categories/${encodeURIComponent(cat.id)}?${scope}`, { method: 'DELETE' });
    if (currentCategoryId === cat.id) {
      currentCategoryId = ALL;
      localStorage.setItem('reelsCategory', ALL);
    }
    await refresh();
    onScopeChanged();
    say($('presetResult'), moved
      ? `"${cat.name}" deleted — ${moved} video(s) moved to "${elsewhere?.name}".`
      : `"${cat.name}" deleted.`, 'success');
  } catch (err) {
    say($('presetResult'), err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnNewCategory').onclick = async () => {
  if (showingAllPages()) return say($('presetResult'), 'Pick a Page first — a category belongs to one.', 'error');
  const name = prompt(`Name for the new category on "${currentPage().name}" (the product):`);
  if (!name?.trim()) return;
  try {
    // No "copy from" question: a new product starts blank, or it starts life
    // owning another product's captions and quietly posts them.
    const { category } = await api('/api/categories', { method: 'POST', body: { name, pageId: currentPageId } });
    // Land on the new product — that is what you just asked to work on.
    currentCategoryId = category.id;
    localStorage.setItem('reelsCategory', currentCategoryId);
    say($('presetResult'), `Category "${category.name}" created.`, 'success');
    await refresh();
    renderConfig();
    renderQueue();
  } catch (err) {
    say($('presetResult'), err.message, 'error');
  }
};

$('btnRenameCategory').onclick = async () => {
  const name = prompt('New name:', currentCategory().name);
  if (!name?.trim()) return;
  try {
    await api(`/api/categories/${currentCategoryId}`, { method: 'PATCH', body: { name, pageId: currentPageId } });
    await refresh();
    renderConfig();
  } catch (err) {
    say($('presetResult'), err.message, 'error');
  }
};

$('btnDeleteCategory').onclick = async () => {
  const cat = currentCategory();
  const mine = state.videos.filter((v) => v.page_id === currentPageId && v.category_id === cat.id).length;
  const warning = mine
    ? `Delete "${cat.name}" from ${currentPage().name}? Its ${mine} video(s) move to ${categories().find((c) => c.id !== cat.id)?.name}.`
    : `Delete "${cat.name}" from ${currentPage().name}?`;
  if (!confirm(warning)) return;

  try {
    const scope = `pageId=${encodeURIComponent(currentPageId)}${mine ? '&force=1' : ''}`;
    await api(`/api/categories/${cat.id}?${scope}`, { method: 'DELETE' });
    currentCategoryId = ALL;
    localStorage.setItem('reelsCategory', ALL);
    await refresh();
    renderConfig();
    renderQueue();
  } catch (err) {
    say($('presetResult'), err.message, 'error');
  }
};

/**
 * Fills the settings that belong to the whole system, not to one product.
 *
 * Always runs, even while showing all categories. These inputs are what
 * collectGlobalConfig() reads back on the next save, so leaving them blank does
 * not merely look empty — the next "Add all" would write the blanks over the
 * real folder, timezone and delete-after-posting setting.
 */
function renderGlobalConfig() {
  const c = state.config;
  $('folder').value = c.folder || '';

  // With MEDIA_ROOT set the server refuses every folder but that one, so a text
  // box here can only be used to break scanning. Show where the videos live and
  // leave it at that.
  const fixed = state.env?.mediaRoot;
  $('folder').hidden = Boolean(fixed);
  $('folderFixed').hidden = !fixed;
  // The folder actually in use, which may be a subfolder of the root — that is
  // what scanning reads, so that is what should be on screen.
  $('folderFixed').textContent = fixed ? (c.folder || fixed) : '';

  $('timezone').value = c.timezone || '';
  $('startDate').value = c.startDate || '';
  $('hashtagCount').value = c.hashtagCount ?? 6;
  $('language').value = c.language || '';
  $('deleteAfterUpload').checked = Boolean(c.deleteAfterUpload);

  skipDays = new Set(c.skipWeekdays || []);
  $('skipDays').innerHTML = '';
  for (const [num, name] of WEEKDAYS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = name;
    btn.className = skipDays.has(num) ? 'on' : '';
    btn.onclick = () => {
      skipDays.has(num) ? skipDays.delete(num) : skipDays.add(num);
      btn.className = skipDays.has(num) ? 'on' : '';
    };
    $('skipDays').append(btn);
  }
}

/**
 * One row per category of the page in scope, with what each is holding.
 *
 * The header's Rename and Delete act on the single category in scope, so under
 * "All categories" they are greyed out — which is exactly the moment somebody
 * is looking over the list deciding what to remove. These rows work there.
 *
 * The counts are the point as much as the buttons: "Delete GOLD" is a very
 * different decision when GOLD is holding four videos, and this is where you
 * find that out rather than in the confirm box.
 */
function renderCategoryList() {
  const wrap = $('categoryListWrap');
  // Categories belong to a page, so with no page chosen there is no list.
  wrap.hidden = showingAllPages();
  if (wrap.hidden) return;

  const counts = new Map();
  for (const v of state.videos || []) {
    if (v.page_id !== currentPageId) continue;
    counts.set(v.category_id, (counts.get(v.category_id) || 0) + 1);
  }
  const live = autopilotPages.find((p) => p.id === currentPageId)?.categories || [];
  const waiting = new Map(live.map((c) => [c.id, c.waiting]));
  const blocked = new Map(live.map((c) => [c.id, c]));

  const list = categories();
  const last = list.length <= 1;

  $('categoryList').querySelector('tbody').innerHTML = list.map((c) => {
    const slots = (c.timeSlots || []).filter((s) => s.enabled).map((s) => s.time);
    return `
      <tr${c.enabled === false ? ' class="dim"' : ''}>
        <td data-label="Category">${escapeHtml(c.name)}${c.enabled === false ? ' <span class="hint">(paused)</span>' : ''}</td>
        <td data-label="Posts at">${slots.length
          ? escapeHtml(slots.join(', '))
          : '<span class="hint">no slots switched on</span>'}</td>
        <td data-label="Waiting">${waiting.get(c.id) ?? 0}</td>
        <td data-label="Held back">${blocked.get(c.id)?.blocked?.total
          ? `<span class="pinned">${blocked.get(c.id).blocked.total}</span> <span class="hint">${escapeHtml(blocked.get(c.id).blockedWhy)}</span>`
          : '—'}</td>
        <td data-label="Videos">${counts.get(c.id) || 0}</td>
        <td class="row wrap">
          <button class="ghost small" data-cat-open="${c.id}">Open</button>
          <button class="ghost small" data-cat-rename="${c.id}">Rename</button>
          <button class="ghost small danger-text" data-cat-remove="${c.id}"${last ? ' disabled title="A page must keep at least one category."' : ''}>Delete</button>
        </td>
      </tr>`;
  }).join('') || '<tr><td colspan="6" class="hint">No categories on this page.</td></tr>';
}

function renderConfig() {
  renderGlobalConfig();
  renderCategoryList();
  if (showingAll()) return;   // the per-product form is hidden — nothing to fill it from

  const cat = currentCategory();
  $('catEnabled').checked = cat.enabled !== false;

  // Everything below belongs to the selected category, not the whole system.
  $('fixedHashtags').value = (cat.fixedHashtags || []).join(' ');
  $('productLink').value = cat.productLink || '';
  $('linkLabel').value = cat.linkLabel || '';
  $('hashtagPool').value = (cat.hashtagPool || []).join(' ');
  $('styleSamples').value = (cat.styleSamples || []).join('\n');
  $('captionInstructions').value = cat.captionInstructions || '';

  renderSlots(cat.timeSlots || []);
}

/* ------------------------------ time slots ------------------------- */

// Rows are the source of truth once rendered — collectConfig reads them back,
// so a slot switched off keeps its time instead of being deleted.
function renderSlots(slots) {
  $('timeSlots').innerHTML = '';
  for (const slot of slots) addSlotRow(slot.time, slot.enabled !== false);
  updatePerDay();
}

function addSlotRow(time, enabled) {
  const row = document.createElement('div');
  row.className = enabled ? 'slot' : 'slot off';

  const input = document.createElement('input');
  input.type = 'time';
  input.value = time || '09:00';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = enabled ? 'toggle on' : 'toggle';
  toggle.textContent = enabled ? 'On' : 'Off';
  toggle.onclick = () => {
    const on = toggle.classList.toggle('on');
    toggle.textContent = on ? 'On' : 'Off';
    row.className = on ? 'slot' : 'slot off';
    updatePerDay();
  };

  const drop = document.createElement('button');
  drop.type = 'button';
  drop.className = 'drop';
  drop.textContent = '✕';
  drop.title = 'Remove this slot';
  drop.onclick = () => {
    row.remove();
    updatePerDay();
  };

  row.append(input, toggle, drop);
  $('timeSlots').append(row);
}

function readSlots() {
  return [...$('timeSlots').querySelectorAll('.slot')]
    .map((row) => ({
      time: row.querySelector('input[type="time"]').value,
      enabled: row.querySelector('.toggle').classList.contains('on'),
    }))
    .filter((s) => s.time);
}

function updatePerDay() {
  $('perDay').textContent = readSlots().filter((s) => s.enabled).length;
}

$('btnAddSlot').onclick = () => {
  addSlotRow('09:00', true);
  updatePerDay();
};

/* ---------------------------- setup checks ------------------------- */

const CHECK_ICON = { pass: '✓', warn: '!', fail: '✕' };

/** One ✓/!/✕ row per check. Shared by all three setup panels. */
function renderChecks(checks) {
  return (checks || []).map((c) => `
    <div class="check-row ${c.state}">
      <span class="check-icon">${CHECK_ICON[c.state]}</span>
      <span class="check-label">${escapeHtml(c.label)}</span>
      <span class="check-detail">${escapeHtml(c.detail)}</span>
    </div>`).join('');
}

function renderSetupChecks(result, pageLabel) {
  const verdict = result.ok
    ? `<p class="check-verdict pass">${escapeHtml(pageLabel)} checks out — you can upload to it.</p>`
    : '<p class="check-verdict fail">Something is wrong. Fix the ✕ rows above before uploading.</p>';

  $('setupChecks').innerHTML = renderChecks(result.checks) + verdict;
}

/**
 * One row per Page: what it is called here, which Facebook Page it really is,
 * and whether a token is held for it.
 *
 * The token column is the one that matters. A Page with none looks exactly like
 * a Page with an empty queue from every other screen — it simply never posts —
 * so it is called out here rather than left to be discovered.
 */
function renderCredentials() {
  const held = new Map((state.credentials || []).map((c) => [c.pageId, c]));
  const list = pages();
  const missing = list.filter((p) => !p.pageId || !held.has(p.pageId)).length;

  $('credSummary').textContent = !list.length
    ? 'No Pages yet — add one to start posting.'
    : `${list.length} Page${list.length === 1 ? '' : 's'}${missing ? ` · ${missing} without a token` : ' · all have a token'}`;

  const counts = new Map();
  for (const v of state.videos || []) counts.set(v.page_id, (counts.get(v.page_id) || 0) + 1);

  $('pageList').querySelector('tbody').innerHTML = list.map((p) => {
    const cred = held.get(p.pageId);

    // Linked and auto are two separate facts and the column says both. A page
    // can be linked with auto off — which is the state you want while trying
    // this out, and which otherwise looks identical to not being linked at all.
    const instagram = p.igUserId
      ? `<code>@${escapeHtml(p.igUsername || p.igUserId)}</code>
         <div class="hint">
           <label><input type="checkbox" data-ig-auto="${p.id}"${p.igAutoPost ? ' checked' : ''} />
           post every reel here too</label>
         </div>`
      : '<span class="hint">not linked</span>';

    return `
      <tr${p.enabled ? '' : ' class="dim"'}>
        <td data-label="Page">${escapeHtml(p.name)}${p.enabled ? '' : ' <span class="hint">(paused)</span>'}
          <div class="hint">${escapeHtml(p.folder || 'the root folder')}</div></td>
        <td data-label="Facebook ID">${escapeHtml(p.pageId || '—')}</td>
        <td data-label="Token">${cred
          ? `<code>${escapeHtml(cred.token)}</code> <span class="hint">from ${escapeHtml(cred.source)}</span>`
          : '<span class="check-verdict fail">none — this Page cannot post</span>'}</td>
        <td data-label="Instagram">${instagram}</td>
        <td data-label="Videos">${counts.get(p.id) || 0}</td>
        <td class="row wrap">
          <button class="ghost small" data-page-check="${p.id}">Check</button>
          <button class="ghost small" data-page-rename="${p.id}">Rename</button>
          ${cred ? `<button class="ghost small" data-page-show="${p.id}">Show</button>` : ''}
          <button class="ghost small" data-page-token="${p.id}">Token</button>
          ${p.igUserId
            ? `<button class="ghost small" data-ig-check="${p.id}">IG check</button>
               <button class="ghost small danger-text" data-ig-unlink="${p.id}">Unlink IG</button>`
            : `<button class="ghost small" data-ig-link="${p.id}">Link Instagram</button>`}
          <button class="ghost small" data-page-toggle="${p.id}">${p.enabled ? 'Pause' : 'Resume'}</button>
          <button class="ghost small danger-text" data-page-remove="${p.id}">Remove</button>
        </td>
      </tr>`;
  }).join('') || '<tr><td colspan="6" class="hint">No Pages yet.</td></tr>';
}

/* ---------------------------- AI captions -------------------------- */

function renderAi() {
  const a = state.ai || {};
  $('aiSummary').textContent = a.keyMasked
    ? `${a.keyMasked} · from ${a.source}`
    : 'No key saved — presets still work.';
  $('aiKey').value = '';
}

const closeAiForm = () => {
  $('aiForm').style.display = 'none';
  $('btnEditAi').textContent = 'Change key';
};

$('btnEditAi').onclick = () => {
  const open = $('aiForm').style.display !== 'none';
  if (open) return closeAiForm();
  $('aiForm').style.display = 'grid';
  $('btnEditAi').textContent = 'Close';
  wirePasswordEyes($('aiForm'));
};

$('btnCancelAi').onclick = () => {
  closeAiForm();
  renderAi();
};

$('btnSaveAi').onclick = async () => {
  busy(true);
  try {
    await api('/api/ai', { body: { apiKey: $('aiKey').value.trim() } });
    closeAiForm();
    await refresh();
    $('btnCheckAi').click();
  } catch (err) {
    $('aiChecks').innerHTML = `<p class="result error">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

$('btnClearAi').onclick = async () => {
  if (!confirm('Forget the saved API key?\n\nCaption generation stops working unless ANTHROPIC_API_KEY is set in .env. The presets are unaffected.')) return;
  busy(true);
  try {
    await api('/api/ai', { method: 'DELETE' });
    closeAiForm();
    await refresh();
    $('aiChecks').innerHTML = '<p class="hint">Key forgotten.</p>';
  } catch (err) {
    $('aiChecks').innerHTML = `<p class="result error">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

$('btnCheckAi').onclick = async () => {
  $('aiChecks').innerHTML = '<p class="hint">Asking Anthropic…</p>';
  busy(true);
  try {
    const { result } = await api('/api/ai/check', { body: {} });
    $('aiChecks').innerHTML = renderChecks(result.checks);
  } catch (err) {
    $('aiChecks').innerHTML = `<p class="result error">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

/* ------------------------------ Telegram --------------------------- */

function renderTelegram() {
  const t = state.telegram || {};
  $('tgSummary').textContent = t.tokenMasked
    ? `${t.tokenMasked} · chat ${t.chatId || '—'} · from ${t.source}`
    : 'Not set up yet.';
  $('tgToken').value = '';
  $('tgChatId').value = t.chatId || '';
}

const closeTgForm = () => {
  $('tgForm').style.display = 'none';
  $('btnEditTg').textContent = 'Change';
};

$('btnEditTg').onclick = () => {
  const open = $('tgForm').style.display !== 'none';
  if (open) return closeTgForm();
  $('tgForm').style.display = 'grid';
  $('btnEditTg').textContent = 'Close';
  wirePasswordEyes($('tgForm'));
};

$('btnCancelTg').onclick = () => {
  closeTgForm();
  renderTelegram();
};

$('btnSaveTg').onclick = async () => {
  busy(true);
  try {
    await api('/api/telegram', {
      body: { botToken: $('tgToken').value.trim(), chatId: $('tgChatId').value.trim() },
    });
    closeTgForm();
    await refresh();
    $('btnCheckTg').click();
  } catch (err) {
    $('tgChecks').innerHTML = `<p class="result error">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

$('btnClearTg').onclick = async () => {
  if (!confirm('Forget the bot token and chat id?\n\nBackups and notifications stop being sent.')) return;
  busy(true);
  try {
    await api('/api/telegram', { method: 'DELETE' });
    closeTgForm();
    await refresh();
    $('tgChecks').innerHTML = '<p class="hint">Forgotten.</p>';
  } catch (err) {
    $('tgChecks').innerHTML = `<p class="result error">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

$('btnCheckTg').onclick = async () => {
  $('tgChecks').innerHTML = '<p class="hint">Asking Telegram…</p>';
  say($('tgResult'), '');
  busy(true);
  try {
    const { result } = await api('/api/telegram/check', { body: {} });
    $('tgChecks').innerHTML = renderChecks(result.checks);
  } catch (err) {
    $('tgChecks').innerHTML = `<p class="result error">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

/* ------------------------------- backups --------------------------- */

/**
 * The hourly backup panel.
 *
 * Read separately from /api/state because it has to say something true about
 * a job that runs on a timer — "sent 12 minutes ago" is the whole point, and
 * a value cached with the rest of the page would go stale the moment it drew.
 */
async function renderBackup() {
  let backup;
  try {
    ({ backup } = await api('/api/backup'));
  } catch {
    return;   // a read-only panel; a hiccup must not break the refresh
  }

  const el = $('backupState');
  const toggle = $('btnBackupToggle');

  toggle.textContent = backup.enabled ? 'Switch off' : 'Switch on';
  toggle.className = backup.enabled ? 'ghost small' : 'primary small';
  $('btnBackupNow').disabled = !backup.configured;

  // Said in the order that matters: not set up beats switched off beats
  // standby, because each one makes the next irrelevant.
  if (!backup.configured) {
    el.textContent = 'waiting on the bot token and chat id above';
  } else if (!backup.enabled) {
    el.textContent = 'switched off — nothing is being sent';
  } else if (backup.standby) {
    el.textContent = 'this copy is on standby, so the other one sends them';
  } else if (backup.lastAt) {
    el.textContent = `last sent ${formatWhen(backup.lastAt)} · next around ${formatWhen(backup.nextAt)}`;
  } else {
    el.textContent = 'on — the first one goes within the hour';
  }

  if (backup.lastRun) {
    say($('backupResult'), backup.lastRun.message, backup.lastRun.ok ? 'success' : 'error');
  }
}

$('btnBackupToggle').onclick = async () => {
  const turningOn = $('btnBackupToggle').textContent === 'Switch on';
  busy(true);
  try {
    await api('/api/backup/toggle', { body: { enabled: turningOn } });
    say($('backupResult'), turningOn
      ? 'On. Two files an hour, into the chat above.'
      : 'Off. The nightly copy on the server itself is unaffected.', turningOn ? 'success' : '');
    await renderBackup();
  } catch (err) {
    say($('backupResult'), err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnBackupNow').onclick = async () => {
  const el = $('backupResult');
  busy(true);
  try {
    const { job } = await api('/api/backup/send', { body: {} });
    const r = await follow(job, el, 'Packing and sending');
    say(el, `Sent — ${r.data.name} and ${r.code.name}. Check the chat.`, 'success');
    await renderBackup();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

/* -------------------------------- alerts --------------------------- */

function renderAlerts() {
  const on = state.env?.alerts !== false;
  const configured = Boolean(state.telegram?.tokenMasked && state.telegram?.chatId);

  $('btnAlertToggle').textContent = on ? 'Switch off' : 'Switch on';
  $('btnAlertToggle').className = on ? 'ghost small' : 'primary small';
  $('btnTokenCheck').disabled = !configured;

  $('alertState').textContent = !configured
    ? 'waiting on the bot token and chat id above'
    : on
      ? `on · the token warning starts ${state.env.alertWarnDays} days out`
      : 'switched off — nothing will be sent';
}

$('btnAlertToggle').onclick = async () => {
  const turningOn = $('btnAlertToggle').textContent === 'Switch on';
  busy(true);
  try {
    await api('/api/alerts/toggle', { body: { enabled: turningOn } });
    say($('alertResult'), turningOn
      ? 'On. You will hear about posts, failures and the token.'
      : 'Off. Nothing will tell you when posting stops.', turningOn ? 'success' : '');
    await refresh();
  } catch (err) {
    say($('alertResult'), err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnTokenCheck').onclick = async () => {
  const el = $('alertResult');
  busy(true);
  say(el, 'Asking Facebook when the token dies…');
  try {
    const { result } = await api('/api/alerts/token-check', { body: {} });
    if (result.error) {
      say(el, `Could not check it: ${result.error}`, 'error');
    } else if (result.neverExpires) {
      say(el, 'This token never expires — nothing to warn about.', 'success');
    } else if (!result.valid) {
      say(el, 'Facebook says the token is no longer valid. A warning has been sent.', 'error');
    } else {
      const when = new Date(result.expiresAt * 1000).toISOString().slice(0, 10);
      say(el, `${result.daysLeft} day(s) left — expires ${when}.`
        + (result.alerted ? ' A warning has been sent to Telegram.' : ' Too far off to warn about yet.'),
        result.daysLeft <= state.env.alertWarnDays ? '' : 'success');
    }
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnTestTg').onclick = async () => {
  busy(true);
  say($('tgResult'), 'Sending…');
  try {
    await api('/api/telegram/test', { body: {} });
    say($('tgResult'), 'Sent. If it did not arrive on your phone, the chat id points somewhere else.', 'success');
  } catch (err) {
    say($('tgResult'), err.message, 'error');
  } finally {
    busy(false);
  }
};

/**
 * The Page form does two jobs: adding a Page, and replacing one Page's token.
 *
 * `pageFormFor` is null while adding and holds a page id while changing a
 * token. One form rather than two because the fields are the same three, and
 * two forms drifting apart is how the "Page ID" box ends up meaning something
 * different depending on which one you opened.
 */
let pageFormFor = null;

function openPageForm(pageId = null) {
  pageFormFor = pageId;
  const page = pageId ? pages().find((p) => p.id === pageId) : null;

  $('pageName').value = page?.name || '';
  $('pageName').disabled = Boolean(page);       // renaming is a separate action
  $('pageFbId').value = page?.pageId || '';
  $('pageToken').value = '';
  $('pageForm').style.display = 'grid';
  $('btnSavePage').textContent = page ? 'Replace token & check' : 'Add Page & check';
  (page ? $('pageToken') : $('pageName')).focus();
}

function closePageForm() {
  pageFormFor = null;
  $('pageForm').style.display = 'none';
}

$('btnAddPage').onclick = () => {
  if ($('pageForm').style.display === 'grid' && !pageFormFor) return closePageForm();
  openPageForm(null);
};

$('btnCancelPage').onclick = closePageForm;

/* --------------------- one token for every Page -------------------- */

const closeAllTokenForm = () => {
  $('allTokenForm').style.display = 'none';
  $('allToken').value = '';
};

$('btnAllToken').onclick = () => {
  if ($('allTokenForm').style.display === 'grid') return closeAllTokenForm();
  closePageForm();
  $('allTokenForm').style.display = 'grid';
  $('allToken').focus();
};

$('btnCancelAllToken').onclick = closeAllTokenForm;

/**
 * Saves one System User token to every Page.
 *
 * Reported per Page rather than as one verdict, because that is how the server
 * does it: the exchange can work for one Page and fail for another, and "saved"
 * or "failed" alone would hide which. The box is cleared whatever happens —
 * leaving a token sitting in a textarea is leaving it on screen.
 */
$('btnSaveAllToken').onclick = async () => {
  const token = $('allToken').value.trim();
  const out = $('allTokenResult');
  out.hidden = false;

  if (!token) return say(out, 'Paste the token first.', 'error');

  busy(true);
  try {
    const { results, skipped } = await api('/api/pages/token-all', { body: { token } });
    closeAllTokenForm();

    const saved = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    const lines = [
      saved.length ? `Saved for ${saved.map((r) => r.name).join(', ')}.` : '',
      ...failed.map((r) => `${r.name}: ${r.error}`),
      skipped.length ? `No Facebook Page ID yet, so nothing saved for ${skipped.join(', ')}.` : '',
    ].filter(Boolean);

    say(out, lines.join(' '), failed.length ? 'error' : 'success');
    await refresh();

    // Check the first one that saved, so the panel below shows a real verdict
    // rather than the word "Saved" and no evidence.
    if (saved.length) checkPage(saved[0].id);
  } catch (err) {
    say(out, err.message, 'error');
  } finally {
    $('allToken').value = '';
    busy(false);
  }
};

$('btnSavePage').onclick = async () => {
  const name = $('pageName').value.trim();
  const pageId = $('pageFbId').value.trim();
  const token = $('pageToken').value.trim();

  busy(true);
  try {
    const target = pageFormFor;
    if (target) {
      await api(`/api/pages/${encodeURIComponent(target)}/token`, { body: { pageId, token } });
    } else {
      const { page } = await api('/api/pages', { body: { name, pageId, token } });
      // Land on the Page just added — that is what you asked to work on.
      currentPageId = page.id;
      currentCategoryId = ALL;
      localStorage.setItem('reelsPage', currentPageId);
      localStorage.setItem('reelsCategory', ALL);
    }
    closePageForm();
    await refresh();
    checkPage(target || currentPageId);
  } catch (err) {
    $('setupChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

/**
 * Shows one Page's token in full, after the password.
 *
 * Nothing is pre-filled and nothing is kept: the field is cleared and the box
 * emptied every time the dialog opens or closes, so the value does not sit in
 * the DOM of a tab left open on a shared screen.
 */
let tokenDialogFor = null;

function openTokenDialog(pageId) {
  tokenDialogFor = pageId;
  $('tokenTitle').textContent = `Show the access token for ${pageName(pageId)}`;
  $('tokenPassword').value = '';
  $('tokenValue').value = '';
  $('tokenOut').hidden = true;
  $('tokenCopied').textContent = '';
  $('tokenError').hidden = true;
  // No accounts on this copy means no password to ask for — the server says so
  // too, and refuses to listen on anything but localhost in that state.
  const local = state.user?.local;
  $('tokenPasswordRow').hidden = local;
  $('tokenWhy').textContent = local
    ? 'No accounts exist on this copy, so there is no password to ask for.'
    : 'Type your password to see it. It is shown once and not kept on this page.';
  $('tokenShow').hidden = false;
  $('tokenDialog').showModal();
  if (!local) $('tokenPassword').focus();
}

$('tokenShow').onclick = async (e) => {
  e.preventDefault();   // keep the dialog open — the answer goes inside it
  const el = $('tokenError');
  el.hidden = true;
  try {
    const { token } = await api(`/api/pages/${encodeURIComponent(tokenDialogFor)}/token/reveal`, {
      body: { password: $('tokenPassword').value },
    });
    $('tokenValue').value = token;
    $('tokenOut').hidden = false;
    $('tokenShow').hidden = true;
    $('tokenPasswordRow').hidden = true;
    $('tokenPassword').value = '';
  } catch (err) {
    el.hidden = false;
    say(el, err.message, 'error');
  }
};

$('tokenCopy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('tokenValue').value);
    $('tokenCopied').textContent = 'Copied.';
  } catch {
    $('tokenValue').select();
    $('tokenCopied').textContent = 'Selected — press Ctrl+C.';
  }
};

// Closing empties it, however it was closed: Escape, the button, or the backdrop.
$('tokenDialog').addEventListener('close', () => {
  $('tokenValue').value = '';
  $('tokenPassword').value = '';
  $('tokenOut').hidden = true;
  tokenDialogFor = null;
});

async function checkPage(pageId) {
  const label = pageName(pageId);
  $('setupChecks').innerHTML = `<p class="hint">Checking ${escapeHtml(label)}…</p>`;
  busy(true);
  try {
    const { result } = await api('/api/fb/check', { body: { pageId } });
    renderSetupChecks(result, label);
  } catch (err) {
    $('setupChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
}

/**
 * Finds the Instagram account attached to a Page and links it.
 *
 * Reported into the same panel the Facebook checks use, because it is the same
 * question — "is this Page set up?" — and two verdict areas would only mean
 * looking in the wrong one. Linking on its own changes nothing about what
 * posts: the tick box next to the handle is what does that.
 */
async function linkInstagram(pageId) {
  const label = pageName(pageId);
  $('setupChecks').innerHTML = `<p class="hint">Looking for the Instagram account on ${escapeHtml(label)}…</p>`;
  busy(true);
  try {
    const { account } = await api('/api/ig/discover', { body: { pageId } });
    await refresh();
    $('setupChecks').innerHTML = `<p class="check-verdict pass">Linked @${
      escapeHtml(account.username || account.id)} to ${escapeHtml(label)}. `
      + 'Press <strong>IG check</strong> to confirm the token can actually publish to it.</p>';
  } catch (err) {
    $('setupChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
}

async function checkInstagram(pageId) {
  const label = pageName(pageId);
  $('setupChecks').innerHTML = `<p class="hint">Checking Instagram on ${escapeHtml(label)}…</p>`;
  busy(true);
  try {
    const { result } = await api('/api/ig/check', { body: { pageId } });
    const verdict = result.ok
      ? `<p class="check-verdict pass">Instagram on ${escapeHtml(label)} checks out.</p>`
      : '<p class="check-verdict fail">Fix the ✕ rows above before switching auto-posting on.</p>';
    $('setupChecks').innerHTML = renderChecks(result.checks) + verdict;
  } catch (err) {
    $('setupChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
}

// One listener on the table rather than one per button, because the rows are
// redrawn on every refresh and handlers bound to the old ones go with them.
$('pageList').onclick = async (e) => {
  const btn = e.target.closest('button[data-page-check],button[data-page-rename],button[data-page-show],button[data-page-token],button[data-page-toggle],button[data-page-remove],button[data-ig-link],button[data-ig-check],button[data-ig-unlink]');
  if (!btn) return;
  const {
    pageCheck, pageRename, pageShow, pageToken, pageToggle, pageRemove,
    igLink, igCheck, igUnlink,
  } = btn.dataset;

  if (pageCheck) return checkPage(pageCheck);
  if (pageShow) return openTokenDialog(pageShow);
  if (pageToken) return openPageForm(pageToken);
  if (igLink) return linkInstagram(igLink);
  if (igCheck) return checkInstagram(igCheck);

  if (igUnlink) {
    const page = pages().find((p) => p.id === igUnlink);
    if (!confirm(
      `Unlink Instagram from "${page.name}"?\n\n`
      + 'Cross-posting stops. Reels already on Instagram stay there —\n'
      + 'Instagram has no delete in its API, so they can only come down by hand.',
    )) return;
    busy(true);
    try {
      await api(`/api/ig/link?pageId=${encodeURIComponent(igUnlink)}`, { method: 'DELETE' });
      await refresh();
      $('setupChecks').innerHTML = '<p class="hint">Instagram unlinked.</p>';
    } catch (err) {
      $('setupChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
    } finally {
      busy(false);
    }
    return;
  }

  let renameTo = null;
  if (pageRename) {
    const page = pages().find((p) => p.id === pageRename);
    renameTo = prompt(`New name for "${page.name}":`, page.name);
    // The name is what you read; the id underneath it is what the videos and
    // the folder point at, and that deliberately stays put.
    if (!renameTo?.trim() || renameTo.trim() === page.name) return;
  }

  busy(true);
  try {
    if (pageRename) {
      await api(`/api/pages/${encodeURIComponent(pageRename)}`, {
        method: 'PATCH', body: { name: renameTo.trim() },
      });
    } else if (pageToggle) {
      const page = pages().find((p) => p.id === pageToggle);
      await api(`/api/pages/${encodeURIComponent(pageToggle)}`, {
        method: 'PATCH', body: { enabled: !page.enabled },
      });
    } else if (pageRemove) {
      const page = pages().find((p) => p.id === pageRemove);
      if (!confirm(
        `Remove "${page.name}"?\n\n`
        + 'Its token is forgotten. Nothing is deleted from Facebook, and reels\n'
        + 'already published stay published.',
      )) return;
      await api(`/api/pages/${encodeURIComponent(pageRemove)}`, { method: 'DELETE' });
      if (currentPageId === pageRemove) {
        currentPageId = ALL;
        localStorage.setItem('reelsPage', ALL);
      }
    }
    await refresh();
    $('setupChecks').innerHTML = '<p class="hint">Done.</p>';
  } catch (err) {
    $('setupChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

/**
 * The auto-post tick box, which is the one control here that changes what goes
 * out rather than what is known.
 *
 * Confirmed on the way on and not on the way off, because only one direction
 * can surprise anyone: switching it on means the next slot puts a reel on a
 * second public account, and Instagram has no delete to undo it with. Switching
 * it off just stops.
 *
 * The box is put back by hand when the request fails. It is a checkbox, so the
 * browser has already drawn the new state by the time this runs, and leaving it
 * ticked after a refusal would be the interface lying about what is configured.
 */
$('pageList').onchange = async (e) => {
  const box = e.target.closest('input[data-ig-auto]');
  if (!box) return;

  const pageId = box.dataset.igAuto;
  const page = pages().find((p) => p.id === pageId);
  const on = box.checked;

  if (on && !confirm(
    `Post every reel from "${page.name}" to @${page.igUsername || page.igUserId} as well?\n\n`
    + 'From the next slot on, each video goes to Facebook and then to Instagram.\n'
    + 'Instagram has no delete in its API — anything that goes up comes down by hand.',
  )) {
    box.checked = false;
    return;
  }

  busy(true);
  try {
    await api(`/api/pages/${encodeURIComponent(pageId)}`, {
      method: 'PATCH', body: { igAutoPost: on },
    });
    await refresh();
    $('setupChecks').innerHTML = `<p class="hint">Cross-posting to Instagram is ${
      on ? 'on' : 'off'} for ${escapeHtml(page.name)}.</p>`;
  } catch (err) {
    box.checked = !on;
    $('setupChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
  } finally {
    busy(false);
  }
};

/* ------------------------------ presets ---------------------------- */

function renderPresets() {
  // Presets belong to one product, so showing all categories means there is no
  // single list to offer — the table is hidden and the bulk picker says why.
  if (showingAll()) {
    $('bulkPreset').innerHTML = '<option value="">— pick a category first —</option>';
    return;
  }

  const presets = currentCategory().presets || [];
  const options = presets
    .map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
  $('presetPick').innerHTML = options;
  $('bulkPreset').innerHTML = options;

  document.querySelector('#presets tbody').innerHTML = presets.length
    ? presets.map((p) => `
      <tr>
        <td data-label="Name">${escapeHtml(p.name)}</td>
        <td data-label="Caption" class="caption">${escapeHtml(p.caption).replace(/\n/g, '<br>')}</td>
        <td data-label="Hashtags" class="caption"><span class="tags">${escapeHtml((p.hashtags || []).join(' '))}</span></td>
        <td data-label="" class="actions">
          <button class="ghost small" data-preset-edit="${p.id}">Edit</button>
          <button class="ghost small danger-text" data-preset-del="${p.id}">Delete</button>
        </td>
      </tr>`).join('')
    : '<tr><td colspan="4" style="color:var(--muted)">No presets yet — add one.</td></tr>';

  document.querySelectorAll('[data-preset-edit]').forEach((b) => {
    b.onclick = () => openPresetEditor(b.dataset.presetEdit);
  });
  document.querySelectorAll('[data-preset-del]').forEach((b) => {
    b.onclick = () => deletePreset(b.dataset.presetDel);
  });
}

// Presets belong to the category, not to the config root. Sending them to
// /api/config looks like it works — the table redraws — but the server drops
// any category field posted there, so the change vanishes on the next refresh.
async function savePresets(presets) {
  await api(`/api/categories/${currentCategoryId}`, { method: 'PATCH', body: { presets } });
  currentCategory().presets = presets;
  renderPresets();
}

let editingPresetId = null;

function openPresetEditor(id) {
  const preset = (currentCategory().presets || []).find((p) => p.id === id);
  editingPresetId = id || null;
  $('presetEditorTitle').textContent = preset ? `Edit “${preset.name}”` : 'New preset';
  $('presetName').value = preset?.name || '';
  $('presetCaption').value = preset?.caption || '';
  $('presetHashtags').value = (preset?.hashtags || []).join(' ');
  $('presetEditor').showModal();
}

$('presetSave').onclick = async () => {
  const name = $('presetName').value.trim();
  const caption = $('presetCaption').value.trim();
  if (!name || !caption) {
    return say($('presetResult'), 'A preset needs both a name and a caption.', 'error');
  }

  const presets = [...(currentCategory().presets || [])];
  const entry = {
    id: editingPresetId || `p${Date.now()}`,
    name,
    caption,
    hashtags: splitList($('presetHashtags').value),
  };

  const i = presets.findIndex((p) => p.id === editingPresetId);
  if (i >= 0) presets[i] = entry;
  else presets.push(entry);

  try {
    await savePresets(presets);
    say($('presetResult'), `Preset “${name}” saved.`, 'success');
  } catch (err) {
    say($('presetResult'), err.message, 'error');
  }
};

async function deletePreset(id) {
  const preset = (currentCategory().presets || []).find((p) => p.id === id);
  if (!confirm(`Delete the preset “${preset.name}”?\n\nCaptions already applied to videos are not changed.`)) return;
  try {
    await savePresets((currentCategory().presets || []).filter((p) => p.id !== id));
    say($('presetResult'), 'Preset deleted.', 'success');
  } catch (err) {
    say($('presetResult'), err.message, 'error');
  }
}

$('btnNewPreset').onclick = () => openPresetEditor(null);

async function applyPreset(presetId) {
  const el = $('presetResult');
  busy(true);
  try {
    const { applied, rotated } = await api('/api/presets/apply', {
      body: {
        presetId,
        target: 'uncaptioned',
        overwrite: $('presetOverwrite').checked,
        pageId: currentPageId,
        categoryId: currentCategoryId,
      },
    });
    say(el, applied
      ? `Applied to ${applied} video(s)${rotated ? ', rotating through every preset' : ''}.`
      : 'No matching videos — they may already have captions (tick "overwrite" to replace them).',
      applied ? 'success' : '');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

$('btnApplyPreset').onclick = () => applyPreset($('presetPick').value);
$('btnRotatePresets').onclick = () => applyPreset('__rotate__');

function renderCounts() {
  const order = ['new', 'invalid', 'ready', 'scheduled', 'posted', 'published', 'failed'];
  $('counts').innerHTML = order
    .filter((k) => state.counts[k])
    .map((k) => `<span>${k}: ${state.counts[k]}</span>`)
    .join('');
}

const inScope = (v) => (showingAllPages() || v.page_id === currentPageId)
  && (currentCategoryId === ALL || v.category_id === currentCategoryId);

/**
 * The rows the Queue shows: what has not gone yet.
 *
 * Anything carrying a Facebook id has left — whether it is live or sitting on
 * Facebook waiting for its time, there is nothing left to schedule and no
 * decision left to make about it. Those live on the Published tab so this list
 * stays what its name says.
 */
function visibleVideos() {
  const status = $('filterStatus').value;
  const find = $('queueFind').value.trim().toLowerCase();
  return state.videos.filter(
    (v) => !v.fb_video_id && (!status || v.status === status) && inScope(v)
      && (!find || `${v.serial ?? ''} ${v.filename} ${v.caption ?? ''}`.toLowerCase().includes(find)),
  );
}

/** The other side of that line: everything already on Facebook, newest first. */
function publishedVideos() {
  return state.videos
    .filter((v) => v.fb_video_id && inScope(v))
    .sort((a, b) => (b.posted_at ?? b.updated_at ?? 0) - (a.posted_at ?? a.updated_at ?? 0));
}

/** Rows opened on a phone, kept so a refresh does not close what is being read. */
const openRows = new Set();

const rowToggle = (id) => `<button type="button" class="row-toggle" data-toggle="${id}" aria-expanded="${
  openRows.has(id)}" aria-label="Details and actions"></button>`;

function renderSelection() {
  const n = selected.size;
  $('selCount').textContent = `${n} selected`;

  const shown = visibleVideos();
  $('selAll').checked = shown.length > 0 && shown.every((v) => selected.has(v.id));

  document.querySelectorAll('#queue tbody input[data-pick]').forEach((box) => {
    box.checked = selected.has(Number(box.dataset.pick));
    box.closest('tr').classList.toggle('picked', box.checked);
  });

  ['btnBulkPreset', 'btnBulkUpload', 'btnBulkNow', 'btnBulkDelete'].forEach((id) => {
    $(id).disabled = n === 0;
  });
}

function renderQueue() {
  const rows = visibleVideos();
  const tbody = document.querySelector('#queue tbody');

  // Drop selections for rows that no longer exist.
  const live = new Set(state.videos.map((v) => v.id));
  for (const id of [...selected]) if (!live.has(id)) selected.delete(id);

  if (!rows.length) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="8" style="color:var(--muted)">${
      $('queueFind').value.trim() || $('filterStatus').value
        ? 'No post matches this search or filter.'
        : 'Nothing here yet — pick files from a folder to begin.'}</td></tr>`;
    renderSelection();
    return;
  }

  tbody.innerHTML = rows.map((v) => {
    const spec = v.probe_ok
      ? `${v.width}×${v.height} · ${v.media_type === 'photo' ? `${v.photo_count || ''} photos` : `${v.duration?.toFixed(1)}s`}`
      : '<span style="color:var(--muted)">not checked</span>';
    const issues = v.issues.length
      ? `<div class="issues">${v.issues.map(escapeHtml).join('<br>')}</div>`
      : '';
    // The space before each break is for the phone's two-line preview, which
    // drops the breaks and would otherwise glue the lines together.
    const caption = v.caption
      ? `${escapeHtml(v.caption).replace(/\n/g, ' <br>')}<div class="tags">${escapeHtml(v.hashtags.join(' '))}</div>`
      : '<span style="color:var(--muted)">—</span>';
    const link = v.fb_permalink
      ? `<a href="${v.fb_permalink}" target="_blank" rel="noopener">open</a>`
      : '';

    // A pinned time replaces the projected slot — it is the one that will win.
    // Otherwise show where autopilot's line actually puts this video, falling
    // back to a stored time for rows already handed to Facebook.
    const when = v.on_hold
      ? '<span class="pinned">paused</span><div class="hint">skipped — the next one takes its slot</div>'
      : v.pinned_display
        ? `<span class="pinned">📌 ${escapeHtml(v.pinned_display)}</span>`
        : v.projected_display
          ? `${escapeHtml(v.projected_display)}<div class="hint">autopilot slot</div>`
          : (v.scheduled_display ? escapeHtml(v.scheduled_display) : '—');

    const onFacebook = Boolean(v.fb_video_id);

    // Instagram is a second destination, not a second status, so it gets a line
    // under the badge rather than a column of its own. Shown only for pages
    // that have an account linked — everywhere else it is noise about a feature
    // nobody switched on.
    const igLinked = Boolean(pages().find((p) => p.id === v.page_id)?.igUserId);
    const igLine = !igLinked ? ''
      : v.ig_permalink
        ? `<div class="hint">Instagram: <a href="${v.ig_permalink}" target="_blank" rel="noopener">open</a></div>`
        : v.ig_media_id
          ? '<div class="hint">on Instagram</div>'
          : v.ig_status === 'failed'
            ? `<div class="issues">Instagram: ${escapeHtml(v.ig_error || 'failed')}</div>`
            : v.ig_status === 'uploading'
              ? '<div class="hint">Instagram: uploading…</div>'
              : v.ig_status === 'skipped'
                ? '<div class="hint">Instagram: skipped</div>'
                : '';
    // Nothing publishes while the system is held, and a video on hold is not
    // offered either — release it first, so one switch means one thing.
    const canPost = v.valid && v.caption && !onFacebook && !v.file_deleted && !paused && !v.on_hold;
    const canHold = !onFacebook && !v.file_deleted;
    // An editor can rewrite a caption but not put anything on Facebook, so the
    // row only offers what their role would actually be allowed to do.
    const mayPublish = state.abilities?.publish;

    // The queue steps over a video that keeps failing; this is how it gets back
    // in line once the reason has been dealt with.
    const givenUp = v.status === 'failed' && (v.attempts || 0) >= 3 && !v.file_deleted && !onFacebook;

    const actions = [
      // No caption means autopilot skips it forever without saying so. One
      // click takes the least-used preset from this video's own category.
      !v.caption && !onFacebook && !v.file_deleted
        ? `<button class="primary small" data-caption="${v.id}">Add caption</button>` : '',
      givenUp && mayPublish ? `<button class="warn small" data-retry="${v.id}">Retry</button>` : '',
      canHold
        ? `<button class="ghost small" data-hold="${v.id}" data-to="${v.on_hold ? '0' : '1'}">${
          v.on_hold ? 'Resume' : 'Pause'}</button>`
        : '',
      `<button class="ghost small" data-edit="${v.id}">Edit</button>`,
      mayPublish && canPost ? `<button class="warn small" data-postnow="${v.id}">Post now</button>` : '',
      mayPublish && onFacebook ? `<button class="ghost small" data-sync="${v.id}">Sync</button>` : '',
      // Opens a preview rather than posting. Everything behind this button is a
      // read, so it works — and is worth pressing — on a copy that is not
      // allowed to publish at all.
      igLinked && v.caption && !v.ig_media_id && !v.file_deleted
        ? `<button class="ghost small" data-ig="${v.id}">Instagram</button>` : '',
      mayPublish ? `<button class="ghost small danger-text" data-delete="${v.id}">Delete</button>` : '',
      link,
    ].filter(Boolean).join(' ');

    return `
      <tr data-row="${v.id}"${openRows.has(v.id) ? ' class="open"' : ''}>
        <td data-label="" class="c-pick"><input type="checkbox" data-pick="${v.id}" aria-label="Select ${escapeHtml(v.filename)}" /></td>
        <td data-label="#" class="c-serial">${v.serial ?? ''}</td>
        <td data-label="File" class="file">
          <div class="filecell">
            ${v.has_thumb
              ? `<button class="thumb${v.playable ? '' : ' gone'}" data-play="${v.id}"
                   title="${v.playable ? 'Play' : 'The file was freed after posting — this is all that is left of it'}">
                   <img src="/api/videos/${v.id}/thumb" alt="" loading="lazy" />
                   ${v.playable ? `<span class="play">${v.photo_count || '▶'}</span>` : ''}
                 </button>`
              : `<span class="thumb empty" title="No picture yet — run &quot;Check videos&quot;">—</span>`}
            <div>
              <span class="name">${escapeHtml(v.filename)}</span>
              <div class="hint">${escapeHtml(categoryName(v.page_id, v.category_id))}${
                v.file_deleted ? ' · file freed' : ''}</div>
            </div>
            ${rowToggle(v.id)}
          </div></td>
        <td data-label="Spec" class="c-spec">${spec}${issues}</td>
        <td data-label="Caption" class="caption">${caption}</td>
        <td data-label="When" class="c-when">${when}</td>
        <td data-label="Status" class="c-status"><span class="badge ${v.status}">${v.status}</span>${
          givenUp ? `<div class="issues">skipped after ${v.attempts} tries — the queue moved on</div>` : ''
        }${v.error ? `<div class="issues">${escapeHtml(v.error)}</div>` : ''}${igLine}</td>
        <td data-label="" class="actions">${actions}</td>
      </tr>`;
  }).join('');

  tbody.querySelectorAll('[data-pick]').forEach((box) => {
    box.onchange = () => {
      const id = Number(box.dataset.pick);
      box.checked ? selected.add(id) : selected.delete(id);
      renderSelection();
    };
  });

  tbody.querySelectorAll('[data-play]').forEach((b) => {
    b.onclick = () => openPlayer(Number(b.dataset.play));
  });
  tbody.querySelectorAll('[data-caption]').forEach((b) => {
    b.onclick = () => addCaption(Number(b.dataset.caption));
  });
  tbody.querySelectorAll('[data-hold]').forEach((b) => {
    b.onclick = () => setHold(Number(b.dataset.hold), b.dataset.to === '1');
  });
  tbody.querySelectorAll('[data-retry]').forEach((b) => {
    b.onclick = () => retryOne(Number(b.dataset.retry));
  });
  tbody.querySelectorAll('[data-edit]').forEach((b) => {
    b.onclick = () => openEditor(Number(b.dataset.edit));
  });
  tbody.querySelectorAll('[data-postnow]').forEach((b) => {
    b.onclick = () => postOneNow(Number(b.dataset.postnow));
  });
  tbody.querySelectorAll('[data-sync]').forEach((b) => {
    b.onclick = () => syncOne(Number(b.dataset.sync));
  });
  tbody.querySelectorAll('[data-ig]').forEach((b) => {
    b.onclick = () => openIgDialog(Number(b.dataset.ig));
  });
  tbody.querySelectorAll('[data-delete]').forEach((b) => {
    b.onclick = () => removeOne(Number(b.dataset.delete));
  });

  renderSelection();
}

/* ----------------------------- instagram --------------------------- */

let igVideoId = null;

/**
 * One video's Instagram side, as a preview.
 *
 * A preview and not a confirmation prompt, because the two questions that
 * actually go wrong here cannot be answered from the queue row: whether the
 * caption survives Instagram's 2200 characters and 30 hashtags, and whether
 * this Page's token carries the scopes to publish at all. Both are shown before
 * anything is sent.
 *
 * Nothing in opening this dialog touches Instagram beyond reading. That is what
 * makes it the one part of this feature that can be exercised on a machine
 * running with AUTOPILOT=off, where the button at the bottom will refuse.
 */
async function openIgDialog(id) {
  igVideoId = id;
  const video = state.videos.find((v) => v.id === id);

  $('igTitle').textContent = video?.filename || 'Instagram';
  $('igWhere').textContent = 'Loading…';
  $('igChecks').innerHTML = '';
  $('igCaption').value = '';
  $('igCount').textContent = '';
  $('igResult').hidden = true;
  $('igPost').disabled = true;
  $('igDialog').showModal();

  try {
    const { preview } = await api(`/api/ig/preview/${id}`, { body: {} });

    $('igWhere').textContent = preview.username
      ? `${preview.page} → @${preview.username}`
      : preview.page;
    $('igCaption').value = preview.caption;

    const dropped = preview.hashtagsGiven - preview.hashtagsKept;
    $('igCount').textContent = [
      `${preview.length} of ${preview.maxChars} characters`,
      `${preview.hashtagsKept} hashtag${preview.hashtagsKept === 1 ? '' : 's'}`,
      dropped > 0 ? `${dropped} dropped over the limit` : '',
    ].filter(Boolean).join(' · ');

    const rows = [];
    if (preview.alreadyPosted) rows.push({ label: 'Already on Instagram', state: 'warn', detail: 'Posting again would duplicate it.' });
    // Local knowledge only — this says the page is wired up, not that Instagram
    // will accept the token. Settings → IG check is what asks Instagram, and
    // this points at it rather than implying an answer it does not have.
    rows.push(preview.ready.ok
      ? { label: 'Page is set up', state: 'pass', detail: 'Linked, with a token. Settings → IG check confirms the permissions.' }
      : { label: 'Page is set up', state: 'fail', detail: preview.ready.reason });
    for (const issue of preview.issues) rows.push({ label: 'Caption', state: 'warn', detail: issue });
    if (state.env?.postingDisabled) {
      rows.push({
        label: 'This copy cannot publish',
        state: 'warn',
        detail: 'AUTOPILOT=off — everything above is checked, but the button below will refuse.',
      });
    }
    $('igChecks').innerHTML = renderChecks(rows);

    $('igPost').disabled = !preview.ready.ok || preview.alreadyPosted
      || !state.abilities?.publish || state.env?.postingDisabled;
  } catch (err) {
    $('igWhere').textContent = '';
    $('igChecks').innerHTML = `<p class="check-verdict fail">${escapeHtml(err.message)}</p>`;
  }
}

$('igClose').onclick = (e) => { e.preventDefault(); $('igDialog').close(); };

$('igPost').onclick = async (e) => {
  e.preventDefault();
  if (!igVideoId) return;

  const video = state.videos.find((v) => v.id === igVideoId);
  if (!confirm(
    `Post "${video?.filename || 'this video'}" to Instagram now?\n\n`
    + 'It goes out immediately — Instagram has no scheduled publish time.\n'
    + 'And it cannot be deleted from here afterwards; Instagram has no delete in its API.',
  )) return;

  const out = $('igResult');
  out.hidden = false;
  // Instagram processes the video before it will publish it, and that is tens
  // of seconds of nothing happening. Saying so beats a button that looks stuck.
  say(out, 'Uploading, then waiting for Instagram to process it. This takes a minute…');
  $('igPost').disabled = true;

  try {
    const { result } = await api(`/api/ig/post/${igVideoId}`, { body: {} });
    say(out, result.permalink
      ? `Posted. ${result.permalink}`
      : 'Posted to Instagram.', 'success');
    await refresh();
  } catch (err) {
    say(out, err.message, 'error');
    $('igPost').disabled = false;
  }
};

/* ---------------------------- instant post ------------------------- */

/**
 * One video from a file picker to a live reel, without the folder, the spec
 * pass, the caption run or the queue.
 *
 * Nothing here is a new pipeline. The upload route already saves the file,
 * hashes it, adds the row and probes it in one request; the caption is the same
 * PATCH the editor uses; the post is the same Post now. What this adds is that
 * they happen in one sitting, which is what "I want this one out today" needs
 * and what the queue is deliberately not for.
 *
 * The row it creates is an ordinary queue row, so the reel still turns up in
 * Published and in Insights afterwards. It is a shortcut, not a side door.
 */
let instantId = null;

const instantPageId = () => $('instantPage').value || defaultPageIdFromState();
const defaultPageIdFromState = () => pages()[0]?.id ?? '';

function instantPageObj() {
  return pages().find((p) => p.id === instantPageId()) || null;
}

function instantCategoryObj() {
  const cats = instantPageObj()?.categories || [];
  return cats.find((c) => c.id === $('instantCategory').value) || cats[0] || null;
}

/**
 * Resets the form to "nothing chosen yet".
 *
 * `keepScope` leaves the page and category selects alone, because changing the
 * category is a reason to redraw the presets — not a reason to throw away the
 * video that was just uploaded.
 */
/**
 * Switches the caption half of the tab on or off.
 *
 * The fields stay on screen either way. Hidden until a video arrived, the tab
 * read as a file picker and nothing else — what it is for only became visible
 * after a successful upload, which is the wrong moment to find out.
 */
function setInstantReady(ready) {
  for (const id of ['instantCaption', 'instantTags', 'instantPreset', 'instantIg', 'btnInstantPost']) {
    $(id).disabled = !ready;
  }
  // Nothing to throw away before a video is chosen.
  $('btnInstantDiscard').disabled = !instantId;
  $('instantCompose').style.opacity = ready ? '1' : '0.55';
}

function instantReset({ keepScope = false } = {}) {
  instantId = null;
  $('instantFile').value = '';
  $('instantFileName').textContent = '';
  $('instantProgress').hidden = true;
  $('instantSpec').innerHTML = '';
  setInstantReady(false);
  $('instantResult').hidden = true;
  if (!keepScope) {
    $('instantCaption').value = '';
    $('instantTags').value = '';
  }
  updateInstantPreview();
}

function renderInstantScope() {
  const list = pages();
  const wantPage = $('instantPage').value || (showingAllPages() ? list[0]?.id : currentPageId);

  $('instantPage').innerHTML = list
    .map((p) => `<option value="${escapeHtml(p.id)}"${p.id === wantPage ? ' selected' : ''}>${
      escapeHtml(p.name)}${p.enabled ? '' : ' (paused)'}</option>`).join('');

  const cats = instantPageObj()?.categories || [];
  const wantCat = cats.some((c) => c.id === $('instantCategory').value)
    ? $('instantCategory').value
    : cats[0]?.id;
  $('instantCategory').innerHTML = cats
    .map((c) => `<option value="${escapeHtml(c.id)}"${c.id === wantCat ? ' selected' : ''}>${
      escapeHtml(c.name)}</option>`).join('');

  const presets = instantCategoryObj()?.presets || [];
  $('instantPreset').innerHTML = presets.length
    ? `<option value="">— pick one —</option>${presets.map((p, i) =>
      `<option value="${i}">${escapeHtml(p.name)}</option>`).join('')}`
    : '<option value="">no presets in this category</option>';

  // Instagram is only offered where an account is actually linked, so the tick
  // box cannot promise something the page has no way to do.
  const linked = Boolean(instantPageObj()?.igUserId);
  $('instantIgWrap').hidden = !linked;
  if (!linked) $('instantIg').checked = false;

  // Every refresh redraws this panel, so the caption half has to be told again
  // whether there is a video behind it — otherwise a refresh triggered by
  // anything else would leave the fields live with nothing to write onto.
  setInstantReady(Boolean(instantId));

  // A standby copy refuses every publish path. Saying so here beats a button
  // that looks live and answers with a refusal after the upload.
  const standby = state.env?.postingDisabled;
  $('instantStandby').hidden = !standby;
  if (standby) {
    say($('instantStandby'),
      'This copy runs with AUTOPILOT=off — it can upload and check a video, but it will not post. '
      + 'Publish from the copy that is running the schedule.', 'error');
  }
}

/**
 * The description as the server will build it: caption, then the product link,
 * then the tags — mirroring composeDescription so what you read is what goes.
 */
function updateInstantPreview() {
  const cat = instantCategoryObj();
  const link = (cat?.productLink || '').trim();
  const label = (cat?.linkLabel || '').trim();
  const linkBlock = link ? [label, link].filter(Boolean).join('\n') : '';
  const tags = instantTags().join(' ');

  $('instantPreview').textContent =
    [$('instantCaption').value.trim(), linkBlock, tags].filter(Boolean).join('\n\n');
}

/** Typed tags, with the # people forget put back on. */
function instantTags() {
  return splitList($('instantTags').value).map((t) => (t.startsWith('#') ? t : `#${t}`));
}

$('instantPage').onchange = () => { renderInstantScope(); updateInstantPreview(); };
$('instantCategory').onchange = () => { renderInstantScope(); updateInstantPreview(); };
$('instantCaption').oninput = updateInstantPreview;
$('instantTags').oninput = updateInstantPreview;

$('instantPreset').onchange = () => {
  const i = $('instantPreset').value;
  if (i === '') return;
  const preset = (instantCategoryObj()?.presets || [])[Number(i)];
  if (!preset) return;
  $('instantCaption').value = preset.caption || '';
  $('instantTags').value = (preset.hashtags || []).join(' ');
  updateInstantPreview();
};

$('btnInstantPick').onclick = () => $('instantFile').click();

$('instantFile').onchange = async () => {
  const file = $('instantFile').files?.[0];
  if (!file) return;

  instantReset({ keepScope: true });
  $('instantFileName').textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB`;
  $('instantProgress').hidden = false;
  say($('instantProgress'), 'Uploading…');

  busy(true);
  try {
    // A video the queue already holds is uploaded anyway, as its own row. The
    // copy in the schedule keeps its slot and still goes out at its own time —
    // posting one today says nothing about the other.
    const data = await sendFile(file, instantPageId(), $('instantCategory').value, (frac) => {
      say($('instantProgress'), `Uploading… ${Math.round(frac * 100)}%`);
    }, { allowDuplicate: true });

    if (!data.added) {
      say($('instantProgress'), 'The server did not add this file.', 'error');
      return;
    }

    instantId = data.id;
    say($('instantProgress'), data.duplicate
      ? `Uploaded and checked. This is a second copy of ${data.sameAs} — that one keeps its place in the queue and still goes out at its own time.`
      : 'Uploaded and checked.', 'success');

    // The spec verdict decides whether there is anything to compose. Facebook
    // rejects an out-of-spec reel outright, so offering the caption boxes would
    // only be inviting work that cannot be posted.
    $('instantSpec').innerHTML = renderChecks([data.valid
      ? { label: 'Reels spec', state: 'pass', detail: 'Ready to post.' }
      : { label: 'Reels spec', state: 'fail', detail: (data.issues || []).join(' · ') || 'Does not meet the spec.' }]);

    if (data.valid) {
      setInstantReady(true);
      updateInstantPreview();
      $('instantCaption').focus();
    }

    await refresh();
  } catch (err) {
    say($('instantProgress'), err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnInstantDiscard').onclick = async () => {
  if (!instantId) return instantReset();

  // Always this tab's own row: every upload here creates one, even when the
  // queue already holds the same video. Nothing anyone else scheduled is at
  // risk from this button.
  if (!confirm(
    'Discard this video?\n\n'
    + 'It leaves the queue. The file stays in the page folder — delete that yourself if you want it gone.',
  )) return;

  busy(true);
  try {
    await api(`/api/videos/${instantId}?remote=0`, { method: 'DELETE' });
    instantReset();
    await refresh();
  } catch (err) {
    say($('instantResult'), err.message, 'error');
    $('instantResult').hidden = false;
  } finally {
    busy(false);
  }
};

$('btnInstantPost').onclick = async () => {
  if (!instantId) return;

  const caption = $('instantCaption').value.trim();
  const out = $('instantResult');
  out.hidden = false;

  if (!caption) return say(out, 'Write a caption first — a reel with none is not worth the slot.', 'error');

  const alsoIg = $('instantIg').checked;
  const page = instantPageObj();
  if (!confirm(
    `Post "${$('instantFileName').textContent.split(' · ')[0]}" to ${page?.name} now?\n\n`
    + (alsoIg
      ? `It goes live on Facebook and on @${page?.igUsername || page?.igUserId} immediately.\n`
        + 'Instagram has no delete in its API — that copy comes down by hand.'
      : 'It goes live on Facebook immediately.'),
  )) return;

  busy(true);
  try {
    // Saved before it is published, not alongside: the caption is what gets
    // composed into the description, so it has to be on the row first.
    await api(`/api/videos/${instantId}`, {
      method: 'PATCH',
      body: { caption, hashtags: instantTags() },
    });

    say(out, 'Uploading to Facebook…');
    // Tells the server whether a cross-post is following. Without it the file
    // is held for an Instagram post that is never coming, and nothing frees it.
    const { result } = await api(`/api/post-now/${instantId}`, { body: { instagram: alsoIg } });

    let line = result.permalink ? `Live on Facebook: ${result.permalink}` : 'Live on Facebook.';

    if (alsoIg) {
      // Reported separately and never allowed to undo the sentence above — the
      // Facebook reel is already out, whatever Instagram then says.
      say(out, `${line} Now Instagram — it processes the video first, so this takes a minute…`);
      try {
        const ig = await api(`/api/ig/post/${instantId}`, { body: {} });
        line += ig.result.permalink ? ` · Instagram: ${ig.result.permalink}` : ' · Also on Instagram.';
      } catch (err) {
        line += ` · Instagram did not take it: ${err.message}`;
      }
    }

    say(out, line, 'success');
    instantReset();
    await refresh();
  } catch (err) {
    say(out, err.message, 'error');
  } finally {
    busy(false);
  }
};

/* ------------------------------ published -------------------------- */

function renderPublished() {
  const rows = publishedVideos();
  const body = $('published').querySelector('tbody');

  $('publishedCount').textContent = rows.length
    ? `${rows.length} reel(s)${showingAll() ? '' : ` in ${currentCategory().name}`}`
    : '';

  if (!rows.length) {
    body.innerHTML = `<tr class="empty-row"><td colspan="6" style="color:var(--muted)">Nothing has gone out${
      showingAll() ? '' : ` from ${escapeHtml(currentCategory().name)}`} yet.</td></tr>`;
    return;
  }

  const mayPublish = state.abilities?.publish;

  body.innerHTML = rows.map((v) => {
    // The picture outlives the file, which is the whole reason it is kept —
    // with "delete after posting" on, it is all that is left of the reel here.
    const thumb = v.has_thumb
      ? `<button class="thumb${v.playable ? '' : ' gone'}" data-play="${v.id}">
           <img src="/api/videos/${v.id}/thumb" alt="" loading="lazy" />
           ${v.playable ? `<span class="play">${v.photo_count || '▶'}</span>` : ''}
         </button>`
      : '<span class="thumb empty">—</span>';

    const when = v.posted_at
      ? escapeHtml(formatWhen(v.posted_at))
      : '<span class="hint">unknown — press Refresh to ask Facebook</span>';

    return `
      <tr data-row="${v.id}"${openRows.has(v.id) ? ' class="open"' : ''}>
        <td data-label="File" class="file">
          <div class="filecell">${thumb}
            <div><span class="name">${escapeHtml(v.filename)}</span>
              <div class="hint">${escapeHtml(categoryName(v.page_id, v.category_id))}${
                v.file_deleted ? ' · file freed' : ''}</div>
            </div>
            ${rowToggle(v.id)}
          </div></td>
        <td data-label="Caption" class="caption">${
          escapeHtml(v.caption || '').replace(/\n/g, ' <br>')
        }<div class="tags">${escapeHtml((v.hashtags || []).join(' '))}</div></td>
        <td data-label="Went out" class="c-when">${when}</td>
        <td data-label="Views" class="num c-spec">${
          Number.isFinite(v.fb_views)
            ? `<strong>${v.fb_views.toLocaleString()}</strong><div class="hint">${
              v.fb_likes ?? 0} like${v.fb_likes === 1 ? '' : 's'} · ${v.fb_comments ?? 0} comment${
              v.fb_comments === 1 ? '' : 's'}</div>`
            : '<span class="hint">—</span>'}</td>
        <td data-label="Status" class="c-status"><span class="badge ${v.status}">${
          v.status === 'posted' ? 'waiting on FB' : v.status}</span>${
          v.ig_media_id ? '<div class="hint">also on Instagram</div>'
            : v.ig_status === 'failed'
              ? `<div class="issues">Instagram: ${escapeHtml(v.ig_error || 'failed')}</div>` : ''}</td>
        <td data-label="" class="actions">
          ${v.fb_permalink ? `<a href="${v.fb_permalink}" target="_blank" rel="noopener">Facebook</a>` : ''}
          ${v.ig_permalink ? `<a href="${v.ig_permalink}" target="_blank" rel="noopener">Instagram</a>` : ''}
          ${mayPublish ? `<button class="ghost small" data-sync="${v.id}">Sync caption</button>` : ''}
          ${mayPublish ? `<button class="ghost small danger-text" data-delete="${v.id}">Delete</button>` : ''}
        </td>
      </tr>`;
  }).join('');

  body.querySelectorAll('[data-play]').forEach((b) => {
    b.onclick = () => openPlayer(Number(b.dataset.play));
  });
  body.querySelectorAll('[data-sync]').forEach((b) => {
    b.onclick = () => syncOne(Number(b.dataset.sync));
  });
  body.querySelectorAll('[data-delete]').forEach((b) => {
    b.onclick = () => removeOne(Number(b.dataset.delete));
  });
}

/** "Wed 05 Aug 2026, 20:00" from unix seconds, in the configured timezone. */
function formatWhen(seconds) {
  return new Date(seconds * 1000).toLocaleString('en-GB', {
    timeZone: state.config?.timezone || 'Asia/Dhaka',
    weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

/**
 * Asks Facebook what it actually knows about each published reel.
 *
 * Fills in "went out" for anything posted before that was recorded here, and
 * catches a reel deleted on Facebook directly.
 */
$('btnRefreshPublished').onclick = async () => {
  const rows = publishedVideos();
  if (!rows.length) return;
  const el = $('publishedResult');
  busy(true);
  let done = 0;
  const errors = [];
  try {
    for (const [i, v] of rows.entries()) {
      say(el, `Asking Facebook… ${i + 1}/${rows.length}`);
      try {
        await api(`/api/fb/refresh/${v.id}`, { body: {} });
        done += 1;
      } catch (err) {
        errors.push(`  ${v.filename}: ${err.message}`);
      }
    }
    say(el, `Updated ${done} of ${rows.length}.${errors.length ? `\n${errors.join('\n')}` : ''}`,
      errors.length ? 'error' : 'success');
    await refresh();
  } finally {
    busy(false);
  }
};

/* -------------------------------- insights ------------------------- */

/**
 * How the reels actually did.
 *
 * The numbers themselves come from /api/state like everything else, so this
 * table can never disagree with the Published one. The separate read is for
 * what has to be worked out across all of them — the hour-of-day ranking, and
 * whether there is yet enough evidence to show it.
 */
let insightsRead = 0;

async function renderInsights() {
  const read = ++insightsRead;
  try {
    const params = new URLSearchParams();
    if (!showingAllPages()) params.set('pageId', currentPageId);
    if (currentCategoryId !== ALL) params.set('categoryId', currentCategoryId);
    const scope = params.toString() ? `?${params}` : '';
    const { insights } = await api(`/api/insights${scope}`);
    if (read !== insightsRead) return;   // a newer read is already painting

    renderInsightTotals(insights);
    renderInsightRows();
    renderBestTimes(insights.best);
  } catch {
    /* a read-only panel — a hiccup here must not break the whole refresh */
  }
}

function renderInsightTotals(insights) {
  const { totals, measured, live, medianViews, lastRefresh } = insights;

  $('insightTotals').innerHTML = [
    ['Views', totals.views.toLocaleString()],
    ['Typical reel', `${medianViews.toLocaleString()} views`],
    ['Likes', totals.likes.toLocaleString()],
    ['Comments', totals.comments.toLocaleString()],
  ].map(([label, value]) => `
    <div class="auto-stat">
      <span class="auto-label">${label}</span>
      <strong>${value}</strong>
    </div>`).join('');

  $('insightsAge').textContent = lastRefresh
    ? `read ${formatWhen(lastRefresh)}`
    : 'never read yet';

  // Average watch time is the one number worth having that this token cannot
  // reach. Saying so beats leaving an empty column nobody can explain.
  const note = $('insightsNote');
  if (insights.watchTimeBlocked) {
    note.hidden = false;
    note.innerHTML = '<strong>Watch time and reach are missing.</strong> '
      + 'Facebook keeps those behind the <code>read_insights</code> permission, which '
      + 'this Page token does not carry. Views, likes and comments do not need it. '
      + '<div class="hint">Add read_insights to the token and save it again in Setup — '
      + 'this panel fills in on its own after the next refresh.</div>';
  } else if (measured < live) {
    note.hidden = false;
    note.innerHTML = `<strong>${live - measured} reel(s) have no numbers yet.</strong> `
      + 'Either they are still waiting for their publish time on Facebook, or they '
      + 'have not been read back since they went live — press the button above.';
  } else {
    note.hidden = true;
  }
}

/** The per-reel table, best first — the order the question is usually asked in. */
function renderInsightRows() {
  const rows = publishedVideos()
    .slice()
    .sort((a, b) => (b.fb_views ?? -1) - (a.fb_views ?? -1));
  const body = $('insightsTable').querySelector('tbody');

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="6" style="color:var(--muted)">Nothing has gone out${
      showingAll() ? '' : ` from ${escapeHtml(currentCategory().name)}`} yet — there is nothing to measure.</td></tr>`;
    return;
  }

  const top = Math.max(...rows.map((v) => v.fb_views || 0), 1);

  body.innerHTML = rows.map((v) => {
    const views = Number.isFinite(v.fb_views) ? v.fb_views : null;
    // A bar beside the number: a column of four-digit figures is read one row
    // at a time, and the whole point here is to see the shape at a glance.
    const bar = views === null ? '' : `
      <div class="meter"><span style="width:${Math.max(2, (views / top) * 100).toFixed(1)}%"></span></div>`;

    return `
      <tr>
        <td data-label="Reel" class="file">
          <div class="filecell">
            ${v.has_thumb
              ? `<button class="thumb" data-play="${v.id}"><img src="/api/videos/${v.id}/thumb" alt="" loading="lazy" /></button>`
              : '<span class="thumb empty">—</span>'}
            <div>${escapeHtml(v.filename)}
              <div class="hint">${escapeHtml(categoryName(v.page_id, v.category_id))}</div>
            </div>
          </div></td>
        <td data-label="Went out">${v.posted_at ? escapeHtml(formatWhen(v.posted_at)) : '<span class="hint">—</span>'}</td>
        <td data-label="Views" class="num">${views === null
          ? '<span class="hint">not read yet</span>'
          : `<strong>${views.toLocaleString()}</strong>${bar}${
            Number.isFinite(v.fb_avg_watch)
              ? `<div class="hint">${v.fb_avg_watch.toFixed(1)}s watched</div>` : ''}`}</td>
        <td data-label="Likes" class="num">${v.fb_likes ?? '<span class="hint">—</span>'}</td>
        <td data-label="Comments" class="num">${v.fb_comments ?? '<span class="hint">—</span>'}</td>
        <td data-label="" class="actions">${
          v.fb_permalink ? `<a href="${v.fb_permalink}" target="_blank" rel="noopener">open</a>` : ''}</td>
      </tr>`;
  }).join('');

  body.querySelectorAll('[data-play]').forEach((b) => {
    b.onclick = () => openPlayer(Number(b.dataset.play));
  });
}

$('btnRefreshInsights').onclick = async () => {
  const el = $('insightsResult');
  busy(true);
  try {
    const { job } = await api('/api/insights/refresh', { body: {} });
    const r = await follow(job, el, 'Asking Facebook');
    if (!r.total) {
      say(el, 'Nothing to read — no reel has reached Facebook yet.', '');
    } else {
      const errors = r.errors.slice(0, 4)
        .map((e) => `  ${e.filename ? `${e.filename}: ` : ''}${e.message}`).join('\n');
      // "Partial" is a real outcome, not a failure: Facebook refuses to report
      // comments on some reels, and saying nothing about it would leave a row
      // whose comment count silently stopped moving.
      say(el, `Read ${r.updated} of ${r.total} reel(s).`
        + (r.partial ? ` ${r.partial} of them without likes/comments — Facebook would not report those.` : '')
        + (r.failed ? `\n${r.failed} failed:\n${errors}` : ''),
        r.failed ? '' : 'success');
    }
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

/* ------------------------------ best time -------------------------- */

/** The suggestion, kept so the Apply button does not have to re-read it. */
let suggestedTimes = [];

function renderBestTimes(best) {
  suggestedTimes = best.suggested || [];

  const summary = $('bestSummary');
  const body = $('bestHours').querySelector('tbody');
  const apply = $('btnUseBestTimes');

  // Slots belong to one product, so there is nothing to apply them to while
  // every product is on screen at once.
  const canApply = best.enough && !showingAll() && state.abilities?.edit;
  apply.hidden = !canApply;

  if (!best.posts) {
    summary.innerHTML = '<strong>Nothing measured yet.</strong> Once reels have gone '
      + 'out and their views have been read back, this works out which hours did best.';
    body.innerHTML = `<tr><td colspan="5" style="color:var(--muted)">No data yet.</td></tr>`;
    return;
  }

  if (!best.enough) {
    // Say exactly what is missing rather than showing a ranking off three
    // posts, which would look identical to one worth acting on.
    const needMore = Math.max(0, best.minPosts - best.posts);
    summary.innerHTML = `<strong>Not enough to call it yet — ${best.posts} of ${best.minPosts} reels.</strong> `
      + (needMore
        ? `${needMore} more measured post(s) and this turns into a suggestion. `
        : `Every hour needs at least ${best.minPerHour} posts before it can be compared. `)
      + `What is below is the raw count so far, not advice.`
      + `<div class="hint">Times in ${escapeHtml(best.timezone)}.</div>`;
  } else {
    const winner = best.ranked[0];
    const weakest = best.ranked[best.ranked.length - 1];
    summary.innerHTML = `<strong>${escapeHtml(winner.time)} does best — a typical `
      + `${winner.median.toLocaleString()} views against ${best.overallMedian.toLocaleString()} overall.</strong>`
      + (best.ranked.length > 1
        ? ` The weakest tried hour is ${escapeHtml(weakest.time)} at ${weakest.median.toLocaleString()}.`
        : '')
      + `<div class="hint">From ${best.posts} measured reels · times in ${escapeHtml(best.timezone)}`
      + `${suggestedTimes.length ? ` · suggested slots: ${escapeHtml(suggestedTimes.join(', '))}` : ''}</div>`;
  }

  const top = Math.max(...best.hours.map((h) => h.median), 1);
  // Which hours the category already posts at, so a row can say "this is one
  // of yours" — the useful comparison is against what you do now.
  const mine = new Set((best.currentSlots || []).map((s) => s.hour));

  body.innerHTML = best.hours
    .slice()
    .sort((a, b) => b.median - a.median)
    .map((h) => {
      // An hour tried once can top this table on a single lucky reel. Saying
      // "too few to rank" beside it is not enough when it is also the longest
      // bar at the top — dimming it is what stops it being read as the winner.
      const thin = h.posts < best.minPerHour;
      const classes = [thin ? 'dim' : '', mine.has(h.hour) ? 'picked' : ''].filter(Boolean).join(' ');
      return `
      <tr${classes ? ` class="${classes}"` : ''}>
        <td data-label="Hour"><strong>${escapeHtml(h.time)}</strong>${
          mine.has(h.hour) ? ' <span class="hint">— a slot of yours</span>' : ''}</td>
        <td data-label="Posts" class="num">${h.posts}${
          thin ? ' <span class="hint">too few to rank</span>' : ''}</td>
        <td data-label="Typical views" class="num">
          <strong>${h.median.toLocaleString()}</strong>
          <div class="meter"><span style="width:${Math.max(2, (h.median / top) * 100).toFixed(1)}%"></span></div>
        </td>
        <td data-label="Best one" class="num">${h.best.toLocaleString()}</td>
        <td></td>
      </tr>`;
    }).join('');
}

/**
 * Writes the suggestion into the slot list — but does not save it.
 *
 * Changing when a category posts is the user's decision, and the Save button in
 * Settings is where every other change to it is confirmed. Filling the form and
 * sending them there keeps one way of committing a change instead of two.
 */
$('btnUseBestTimes').onclick = () => {
  if (!suggestedTimes.length) return;
  const existing = readSlots();

  // Keep the times already there, switched off rather than deleted: they are
  // the ones the comparison was drawn from, and losing them means losing the
  // ability to go back.
  const kept = existing
    .filter((s) => !suggestedTimes.includes(s.time))
    .map((s) => ({ ...s, enabled: false }));

  renderSlots([...suggestedTimes.map((time) => ({ time, enabled: true })), ...kept]
    .sort((a, b) => a.time.localeCompare(b.time)));

  showTab('schedule');
  say($('jobStatus'),
    `Slots filled in with ${suggestedTimes.join(', ')} — your old times are still there, switched off. `
    + 'Nothing has changed yet: press "Save settings" to keep it.', '');
};

/* ------------------------- selection controls ---------------------- */

document.querySelectorAll('[data-select]').forEach((btn) => {
  btn.onclick = () => {
    const mode = btn.dataset.select;
    const shown = visibleVideos();

    if (mode === 'all') shown.forEach((v) => selected.add(v.id));
    else if (mode === 'none') selected.clear();
    else if (mode === 'invert') {
      shown.forEach((v) => (selected.has(v.id) ? selected.delete(v.id) : selected.add(v.id)));
    } else {
      selected.clear();
      shown.slice(0, Number(mode)).forEach((v) => selected.add(v.id));
    }
    renderSelection();
  };
});

$('selAll').onchange = () => {
  const shown = visibleVideos();
  if ($('selAll').checked) shown.forEach((v) => selected.add(v.id));
  else shown.forEach((v) => selected.delete(v.id));
  renderSelection();
};

/* --------------------------- bulk actions -------------------------- */

const selectedIds = () => [...selected];

$('btnBulkPreset').onclick = async () => {
  const presetId = $('bulkPreset').value;
  const preset = (currentCategory().presets || []).find((p) => p.id === presetId);
  const ids = selectedIds();
  if (!confirm(`Apply the preset “${preset?.name}” to ${ids.length} selected video(s)?\n\nAny caption they already have is replaced.`)) return;

  const el = $('queueResult');
  busy(true);
  try {
    const { applied } = await api('/api/presets/apply', {
      body: { presetId, target: 'selected', ids, overwrite: true, pageId: currentPageId, categoryId: currentCategoryId },
    });
    say(el, `Preset applied to ${applied} video(s).`, 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

async function bulkUpload(mode) {
  const ids = selectedIds();
  const question = mode === 'now'
    ? `Publish ${ids.length} selected reel(s) to your Page RIGHT NOW?\n\nThey go live immediately, back to back. This cannot be undone.`
    : `Upload ${ids.length} selected reel(s) and let Facebook publish them at their scheduled times?`;
  if (!confirm(question)) return;

  const el = $('queueResult');
  busy(true);
  try {
    const { job } = await api('/api/upload', { body: { ids, mode } });
    const r = await follow(job, el, mode === 'now' ? 'Publishing' : 'Uploading to Facebook');
    const errors = r.errors.map((e) => `  ${e.filename}: ${e.message}`).join('\n');
    say(el, `${mode === 'now' ? 'Published' : 'Uploaded'} ${r.uploaded} of ${r.total}.${r.failed ? `\n${r.failed} failed:\n${errors}` : ''}`,
      r.failed ? '' : 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

$('btnBulkUpload').onclick = () => bulkUpload('schedule');
$('btnBulkNow').onclick = () => bulkUpload('now');

$('btnBulkDelete').onclick = async () => {
  const ids = selectedIds();
  const onFacebook = state.videos.filter((v) => selected.has(v.id) && v.fb_video_id).length;

  let remote = false;
  if (onFacebook) {
    remote = confirm(
      `${onFacebook} of the ${ids.length} selected reel(s) are on Facebook.\n\n`
      + 'OK     = delete them from Facebook too\n'
      + 'Cancel = leave them on Facebook, only clear the queue',
    );
  }
  if (!confirm(`Remove ${ids.length} video(s) from the queue${remote ? ' AND delete them from Facebook' : ''}?\n\nThe video files on your disk are not touched.`)) return;

  const el = $('queueResult');
  busy(true);
  try {
    const r = await api('/api/videos/bulk-delete', { body: { ids, remote } });
    const errors = r.errors.map((e) => `  ${e.filename}: ${e.message}`).join('\n');
    say(el, `Removed ${r.removed}.${r.failed ? `\n${r.failed} kept because Facebook refused:\n${errors}` : ''}`,
      r.failed ? '' : 'success');
    selected.clear();
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

/* --------------------------- per-row actions ----------------------- */

/**
 * Takes one video out of the running order, or puts it back.
 *
 * No confirmation: it changes nothing on Facebook and the opposite button is
 * right there. Every other time on screen shifts to match, because they are all
 * worked out from the queue rather than stored.
 */
async function setHold(id, held) {
  const video = state.videos.find((v) => v.id === id);
  const el = $('queueResult');
  busy(true);
  try {
    await api(`/api/videos/${id}`, { method: 'PATCH', body: { on_hold: held } });
    say(el, held
      ? `${video.filename} paused — the queue will skip it and post the next one instead.`
      : `${video.filename} is back in the running order.`,
      'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

/** Fills one video's caption from its own category's presets. */
async function addCaption(id) {
  const video = state.videos.find((v) => v.id === id);
  const el = $('queueResult');
  busy(true);
  try {
    const { preset } = await api(`/api/videos/${id}/caption`, { body: {} });
    say(el, `${video.filename}: caption “${preset}” applied.`, 'success');
    await refresh();
  } catch (err) {
    say(el, `${video.filename}: ${err.message}`, 'error');
  } finally {
    busy(false);
  }
}

/** Puts a video the queue gave up on back in line. */
async function retryOne(id) {
  const video = state.videos.find((v) => v.id === id);
  if (!confirm(
    `Put "${video.filename}" back in the queue?\n\n`
    + `It failed ${video.attempts} times, so the queue stepped over it. It goes back to\n`
    + 'its place in line and autopilot will try it again — fix whatever caused\n'
    + 'the failure first, or it will simply be skipped again.',
  )) return;

  const el = $('queueResult');
  busy(true);
  try {
    await api(`/api/videos/${id}/retry`, { body: {} });
    say(el, `${video.filename} is back in the queue.`, 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

async function postOneNow(id) {
  const video = state.videos.find((v) => v.id === id);
  if (!confirm(`Publish "${video.filename}" to Facebook right now?\n\nIt goes live immediately — this is not a scheduled post.`)) return;

  const el = $('queueResult');
  busy(true);
  say(el, `Publishing ${video.filename}…`);
  try {
    const { result } = await api(`/api/post-now/${id}`, { body: {} });
    say(el, `Published. ${result.permalink || 'Check your Page to see it.'}`, 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
    await refresh();
  } finally {
    busy(false);
  }
}

async function syncOne(id) {
  const video = state.videos.find((v) => v.id === id);
  // Pressed from either table, so it answers wherever the user is looking.
  const box = () => (document.querySelector('.tab.on')?.dataset.go === 'published'
    ? $('publishedResult') : $('queueResult'));
  const withTime = video.status === 'posted'
    && confirm('Also push the new publish time to Facebook?\n\nOK = caption + time,  Cancel = caption only.');

  const el = $('queueResult');
  busy(true);
  try {
    await api(`/api/fb/sync/${id}`, { body: { caption: true, schedule: withTime } });
    say(el, `Facebook updated for ${video.filename}.`, 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

async function removeOne(id) {
  const video = state.videos.find((v) => v.id === id);
  const onFacebook = Boolean(video.fb_video_id);

  // "Remove it from Facebook" is the whole promise, and it stops being the whole
  // truth once the same reel is also on Instagram — which cannot be deleted
  // through any API. Saying so here is the only chance to say it.
  const igNote = video.ig_media_id
    ? '\n\nThe Instagram copy stays up either way — Instagram has no delete in its\nAPI. Remove that one by hand in the app.'
    : '';

  const message = onFacebook
    ? `Delete "${video.filename}"?\n\nOK    = remove it from Facebook AND from this queue\nCancel = keep it on Facebook, remove from this queue only${igNote}`
    : `Remove "${video.filename}" from the queue?\n\nThe video file on your disk is not touched.${igNote}`;

  if (onFacebook) {
    const alsoRemote = confirm(message);
    if (!confirm(alsoRemote
      ? 'Confirm: this reel will be deleted from your Facebook Page. This cannot be undone.'
      : 'Confirm: removing from the local queue only. The reel stays on Facebook.')) return;
    await doDelete(id, alsoRemote);
  } else {
    if (!confirm(message)) return;
    await doDelete(id, false);
  }
}

async function doDelete(id, remote) {
  const el = document.querySelector('.tab.on')?.dataset.go === 'published'
    ? $('publishedResult') : $('queueResult');
  busy(true);
  try {
    await api(`/api/videos/${id}?remote=${remote ? 1 : 0}`, { method: 'DELETE' });
    say(el, remote ? 'Deleted from Facebook and removed from the queue.' : 'Removed from the queue.', 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function refresh() {
  const keepPreset = $('presetPick').value;
  const keepBulkPreset = $('bulkPreset').value;
  state = await api('/api/state');
  renderAuth();
  renderUsers();
  // Scope first: everything below reads the chosen page and category, and
  // either may have been renamed or deleted since the last render.
  renderScope();
  // Awaited: it is what learns whether the system is paused, and leaving it to
  // settle on its own leaves the autopilot panel a beat behind the switch.
  // It swallows its own errors, so awaiting cannot break a refresh.
  await renderAutopilot();
  renderEnv();
  renderCredentials();
  renderAi();
  renderTelegram();
  renderBackup();
  renderAlerts();
  renderPresets();
  if (keepPreset) $('presetPick').value = keepPreset;
  if (keepBulkPreset) $('bulkPreset').value = keepBulkPreset;
  renderCounts();
  renderQueue();
  renderPublished();
  // Reads the page list, its categories and their presets, so it has to come
  // after the scope is settled and before anyone can pick a file.
  renderInstantScope();
  // Last, and not awaited: it costs a second round trip and nothing else on the
  // page is waiting on it. It swallows its own errors.
  renderInsights();
}

/* -------------------------------- player --------------------------- */

/**
 * Plays one reel, with its caption beside it — the two things you need
 * together when deciding whether that caption belongs on that video.
 */
function openPlayer(id) {
  const video = state.videos.find((v) => v.id === id);
  if (!video) return;
  playingId = id;

  say($('thumbResult'), '');
  // Frames from the last reel have nothing to do with this one.
  $('coverStrip').hidden = true;
  $('coverStrip').innerHTML = '';

  // Capturing a frame needs the video; uploading a picture works either way,
  // which is what covers a reel whose file was freed after posting.
  const isPhoto = video.media_type === 'photo';
  const canCapture = video.playable && !isPhoto && state.abilities?.edit;
  $('btnPickCover').hidden = !canCapture;
  $('btnUseFrame').hidden = !canCapture;
  $('btnCustomThumb').hidden = !state.abilities?.edit;

  $('playerTitle').textContent = video.filename;
  $('playerMeta').textContent = [
    categoryName(video.page_id, video.category_id),
    video.probe_ok
      ? `${video.width}×${video.height} · ${isPhoto ? `${video.photo_count} photos` : `${video.duration?.toFixed(1)}s`}`
      : null,
    video.projected_display || video.pinned_display || null,
  ].filter(Boolean).join('  ·  ');

  $('playerCaption').innerHTML = video.description_preview
    ? escapeHtml(video.description_preview).replace(/\r?\n/g, '<br>')
    : '<span class="hint">No caption yet.</span>';

  const el = $('playerVideo');
  if (video.playable && isPhoto) {
    el.hidden = true;
    el.removeAttribute('src');
    $('playerGone').hidden = false;
    $('playerGone').innerHTML = Array.from({ length: video.photo_count },
      (_, i) => `<img src="/api/videos/${id}/file?n=${i}" alt="Photo ${i + 1}" loading="lazy" />`).join('');
  } else if (video.playable) {
    el.hidden = false;
    el.src = `/api/videos/${id}/file`;
    $('playerGone').hidden = true;
  } else {
    // Posted, and the file was freed. The poster frame is all that survives.
    el.hidden = true;
    el.removeAttribute('src');
    $('playerGone').hidden = false;
    $('playerGone').innerHTML = `<img src="/api/videos/${id}/thumb" alt="" />
      <p class="hint">The file was freed after posting — this frame is what is left.${
        video.fb_permalink ? ` <a href="${video.fb_permalink}" target="_blank" rel="noopener">See it on Facebook</a>` : ''}</p>`;
  }

  $('player').showModal();
}

/** Which video the player is showing, so the picture buttons know their target. */
let playingId = null;

/**
 * Redraws one thumbnail without reloading the queue.
 *
 * The URL never changes, so a cache-buster is added rather than trusting the
 * browser to notice: it was told the picture may be cached, and it will happily
 * keep showing the old one otherwise.
 */
function refreshThumb(id) {
  const bust = `?t=${Date.now()}`;
  document.querySelectorAll(`[data-play="${id}"] img, #playerGone img`).forEach((img) => {
    img.src = `/api/videos/${id}/thumb${bust}`;
  });
}

/* ---------------------------- cover picker ------------------------- */

/**
 * A row of frames from across the reel, one click to keep one.
 *
 * Scrubbing the player and pressing "use this frame" already worked, and is
 * still there — but it means playing the whole video to find out what is in it.
 * Seeing eight moments at once is how you actually choose a cover.
 *
 * The frames are rendered on demand and never stored: the <img> tags below are
 * what fetch them, so the browser handles the concurrency and a dialog closed
 * halfway through leaves nothing behind to clean up.
 */
async function openCoverStrip(id) {
  const strip = $('coverStrip');
  strip.hidden = false;
  strip.innerHTML = '<span class="hint">Taking frames…</span>';

  let times;
  try {
    ({ times } = await api(`/api/videos/${id}/frames?count=8`));
  } catch (err) {
    strip.innerHTML = '';
    strip.hidden = true;
    return say($('thumbResult'), err.message, 'error');
  }

  // The dialog was closed, or moved to another reel, while we were asking.
  if (playingId !== id) return;

  if (!times.length) {
    strip.innerHTML = '<span class="hint">This video has no readable duration — '
      + 'run "Check videos" first, or upload a picture instead.</span>';
    return;
  }

  strip.innerHTML = times.map((at) => `
    <button type="button" class="cover-frame" data-at="${at}" title="Use the frame at ${at.toFixed(1)}s">
      <img src="/api/videos/${id}/frame?at=${at}" alt="" loading="lazy" />
      <span>${at.toFixed(1)}s</span>
    </button>`).join('');

  strip.querySelectorAll('[data-at]').forEach((btn) => {
    btn.onclick = () => useFrame(id, Number(btn.dataset.at), btn);
  });
}

/** Keeps one frame as the cover. Shared by the strip and the player button. */
async function useFrame(id, at, chosen = null) {
  busy(true);
  try {
    await api(`/api/videos/${id}/thumb?at=${at.toFixed(2)}`, { body: {} });
    refreshThumb(id);
    $('coverStrip').querySelectorAll('.cover-frame').forEach((b) => b.classList.remove('on'));
    chosen?.classList.add('on');
    say($('thumbResult'), `Cover taken from ${at.toFixed(1)}s.`, 'success');
  } catch (err) {
    say($('thumbResult'), err.message, 'error');
  } finally {
    busy(false);
  }
}

$('btnPickCover').onclick = () => {
  const strip = $('coverStrip');
  // A second press puts it away — the strip is tall, and the caption underneath
  // is the other half of the decision.
  if (!strip.hidden) {
    strip.hidden = true;
    strip.innerHTML = '';
    return;
  }
  openCoverStrip(playingId);
};

$('btnUseFrame').onclick = () => useFrame(playingId, $('playerVideo').currentTime);

$('btnCustomThumb').onclick = () => $('thumbPicker').click();

$('thumbPicker').onchange = async () => {
  const file = $('thumbPicker').files[0];
  if (!file) return;
  const id = playingId;
  busy(true);
  say($('thumbResult'), `Uploading ${file.name}…`);
  try {
    // Raw body, like the video upload: no form parser, and the server puts it
    // through ffmpeg so anything that is not really an image is refused there.
    const res = await fetch(`/api/videos/${id}/thumb`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Upload failed.');
    refreshThumb(id);
    say($('thumbResult'), 'Picture replaced.', 'success');
  } catch (err) {
    say($('thumbResult'), err.message, 'error');
  } finally {
    $('thumbPicker').value = '';
    busy(false);
  }
};

// Stop the download the moment the dialog closes — otherwise a 100 MB reel
// keeps streaming in the background after you have looked away.
$('player').addEventListener('close', () => {
  const el = $('playerVideo');
  el.pause();
  el.removeAttribute('src');
  el.load();
  // Drops eight in-flight frame requests along with the strip.
  $('coverStrip').hidden = true;
  $('coverStrip').innerHTML = '';
});

/* -------------------------------- editor --------------------------- */

let editingId = null;
let editingCategoryId = null;
let editingPageId = null;

function openEditor(id) {
  const video = state.videos.find((v) => v.id === id);
  if (!video) return;
  editingId = id;
  editingCategoryId = video.category_id;
  editingPageId = video.page_id;

  // The presets offered are this video's own product's, not whichever category
  // happens to be selected at the top — a lamp caption on a fan is worse than
  // no caption at all.
  const owner = categories(video.page_id).find((c) => c.id === video.category_id) || {};
  $('editPreset').innerHTML = '<option value="">— keep current —</option>'
    + (owner.presets || []).map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');

  $('editorTitle').textContent = video.filename;
  $('editCaption').value = video.caption || '';
  $('editHashtags').value = (video.hashtags || []).join(' ');
  $('editLink').value = video.link_url || '';
  // Blank means "use the category's link", so say what that link actually is.
  const fallback = (owner.productLink || '').trim();
  $('editLinkHint').textContent = fallback
    ? `blank = the default, ${fallback}`
    : 'blank = no link (no default set)';
  $('editTime').value = video.scheduled_local || '';
  $('editPin').value = video.pinned_local || '';
  $('editTimeHint').textContent = `in ${state.config.timezone || 'Asia/Dhaka'}`;

  const onFacebook = Boolean(video.fb_video_id);
  $('syncRow').style.display = onFacebook ? 'flex' : 'none';
  $('editSync').checked = onFacebook;
  $('editTime').disabled = video.status === 'published';

  // Pinning only means anything for something still waiting to go out. Offering
  // it on an already-posted reel just puts a 📌 next to a time that will never
  // come — so say why instead.
  const canStillPost = !onFacebook && !video.file_deleted;
  $('editPin').disabled = !canStillPost;
  $('editPinHint').textContent = canStillPost
    ? 'autopilot posts this one then, out of turn — blank keeps it in serial order'
    : (video.file_deleted ? 'the file was freed — this cannot be posted again'
                          : 'already on Facebook — nothing left to schedule');

  $('editPreset').value = '';
  $('editor').showModal();
}

// Picking a preset in the editor fills the fields; the user can still tweak
// them before saving, so presets are a starting point rather than a lock-in.
$('editPreset').onchange = () => {
  const owner = categories(editingPageId).find((c) => c.id === editingCategoryId) || {};
  const preset = (owner.presets || []).find((p) => p.id === $('editPreset').value);
  if (!preset) return;
  $('editCaption').value = preset.caption;
  $('editHashtags').value = (preset.hashtags || []).join(' ');
};

$('editSave').onclick = async () => {
  const id = editingId;
  try {
    await api(`/api/videos/${id}`, {
      method: 'PATCH',
      body: {
        caption: $('editCaption').value,
        hashtags: splitList($('editHashtags').value),
        link_url: $('editLink').value,
        pinned_local: $('editPin').value,
        scheduled_local: $('editTime').disabled ? '' : $('editTime').value,
        syncToFacebook: $('syncRow').style.display !== 'none' && $('editSync').checked,
      },
    });
    say($('jobStatus'), 'Saved.', 'success');
    await refresh();
  } catch (err) {
    say($('jobStatus'), err.message, 'error');
    await refresh();
  }
};

/* -------------------------------- actions -------------------------- */

/** Settings that describe how you work, shared by every category. */
function collectGlobalConfig() {
  return {
    folder: $('folder').value.trim(),
    timezone: $('timezone').value.trim() || 'Asia/Dhaka',
    startDate: $('startDate').value,
    skipWeekdays: [...skipDays],
    hashtagCount: Number($('hashtagCount').value) || 6,
    language: $('language').value.trim(),
    deleteAfterUpload: $('deleteAfterUpload').checked,
  };
}

/** Settings that describe the product currently selected. */
function collectCategoryConfig() {
  return {
    enabled: $('catEnabled').checked,
    timeSlots: readSlots(),
    fixedHashtags: splitList($('fixedHashtags').value),
    productLink: $('productLink').value.trim(),
    linkLabel: $('linkLabel').value.trim(),
    hashtagPool: splitList($('hashtagPool').value),
    styleSamples: splitList($('styleSamples').value, /\n+/),
    captionInstructions: $('captionInstructions').value.trim(),
  };
}

$('btnSaveConfig').onclick = async () => {
  try {
    // Two writes because the form mixes global and per-category fields; doing
    // them in this order means a failure never leaves the category half-saved.
    await api('/api/config', { body: collectGlobalConfig() });
    await api(`/api/categories/${currentCategoryId}`, { method: 'PATCH', body: collectCategoryConfig() });
    say($('jobStatus'), `Saved — global settings and "${currentCategory().name}".`, 'success');
    await refresh();
    renderConfig();
  } catch (err) {
    say($('jobStatus'), err.message, 'error');
  }
};

/* ---------------------------- folder picker ------------------------ */

function renderBrowse() {
  const chosen = new Set(
    [...document.querySelectorAll('#browseTable input[data-file]:checked')].map((b) => b.dataset.file),
  );

  // Only a duplicate *in the target category* cannot be imported. The same
  // video living in another category is fine, and says so instead of blocking.
  const blocked = (f) => f.inQueue || f.duplicateOf;
  const elsewhere = (f) => (f.alsoIn || []).map(categoryName).join(', ');

  document.querySelector('#browseTable tbody').innerHTML = browseFiles.length
    ? browseFiles.map((f) => `
      <tr class="${blocked(f) ? 'dim' : ''}">
        <td><input type="checkbox" data-file="${escapeHtml(f.path)}" ${chosen.has(f.path) ? 'checked' : ''} ${blocked(f) ? 'disabled' : ''} /></td>
        <td data-label="File" class="file">${escapeHtml(f.filename)}</td>
        <td data-label="Size">${(f.size_bytes / 1024 / 1024).toFixed(1)} MB</td>
        <td data-label="Status">${
          f.inQueue ? '<span class="badge">already added</span>'
            : f.duplicateOf
              ? `<span class="badge">already here as <strong>${escapeHtml(f.duplicateOf)}</strong></span>`
              : (f.alsoIn || []).length
                ? `<span class="badge ready">new here</span> <span class="hint">also in ${escapeHtml(elsewhere(f))}</span>`
                : '<span class="badge ready">new</span>'}</td>
      </tr>`).join('')
    : '<tr><td colspan="4" style="color:var(--muted)">No .mp4 / .mov files in this folder.</td></tr>';

  document.querySelectorAll('#browseTable input[data-file]').forEach((b) => {
    b.onchange = updateBrowseCount;
  });
  updateBrowseCount();
}

function updateBrowseCount() {
  const n = document.querySelectorAll('#browseTable input[data-file]:checked').length;
  const fresh = browseFiles.filter((f) => !f.inQueue && !f.duplicateOf).length;
  const dupes = browseFiles.filter((f) => f.duplicateOf).length;
  $('browseCount').textContent = `${n} selected · ${fresh} new · ${browseFiles.length} total`
    + (dupes ? ` · ${dupes} this category already has` : '');
  $('browseAdd').disabled = n === 0;
}

document.querySelectorAll('[data-browse-select]').forEach((btn) => {
  btn.onclick = () => {
    const mode = btn.dataset.browseSelect;
    const boxes = [...document.querySelectorAll('#browseTable input[data-file]:not([disabled])')];
    boxes.forEach((b) => { b.checked = false; });

    if (mode === 'all' || mode === 'new') boxes.forEach((b) => { b.checked = true; });
    else if (mode !== 'none') boxes.slice(0, Number(mode)).forEach((b) => { b.checked = true; });

    updateBrowseCount();
  };
});

/* ---------------------------- uploading ---------------------------- */

/**
 * Sends one file, reporting bytes as they leave.
 *
 * XHR rather than fetch: fetch cannot report upload progress, and a 100 MB reel
 * with no progress bar looks indistinguishable from a hang.
 */
function sendFile(file, pageId, categoryId, onProgress, { allowDuplicate = false } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/files/upload?filename=${encodeURIComponent(file.name)}`
      + `&pageId=${encodeURIComponent(pageId)}`
      + `&categoryId=${encodeURIComponent(categoryId)}`
      + (allowDuplicate ? '&allowDuplicate=1' : ''));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status === 401) {
        location.href = '/login.html';
        return reject(new Error('Session expired.'));
      }
      // The page reloaded into new JavaScript but the Node process behind it is
      // still the old build — say that, rather than a bare 404 nobody can act on.
      if (xhr.status === 404) {
        return reject(new Error('this server build has no upload route yet — restart it (npm start)'));
      }
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (!data.ok) return reject(new Error(data.error || `Upload failed (${xhr.status}).`));
      resolve(data);
    };
    xhr.onerror = () => reject(new Error('Connection lost during upload.'));
    xhr.send(file);
  });
}

/** Uploads one at a time, so progress means something and the server is not flooded. */
async function uploadFiles(files) {
  const list = [...files];
  if (!list.length) return;

  const el = $('scanResult');
  const categoryId = $('scanCategory').value;
  const into = `${currentPage().name} / ${categoryName(currentPageId, categoryId)}`;
  let added = 0;
  const duplicates = [];
  const rejected = [];
  const failures = [];

  busy(true);
  try {
    for (const [i, file] of list.entries()) {
      const mb = (file.size / 1024 / 1024).toFixed(1);
      try {
        const r = await sendFile(file, currentPageId, categoryId, (p) =>
          say(el, `Uploading ${i + 1}/${list.length} into ${into} — ${file.name} (${mb} MB) ${Math.round(p * 100)}%`));
        if (r.added) {
          added += 1;
          // Checked on the way in, so a video that cannot be posted says so now
          // rather than sitting in the queue looking fine until its slot comes.
          if (r.valid === false) rejected.push(`${file.name}: ${(r.issues || []).join('; ')}`);
        } else if (r.duplicate) {
          duplicates.push(`${file.name} = ${r.sameAs}${r.sameAsCategory ? ` in ${r.sameAsCategory}` : ''}`);
        }
      } catch (err) {
        failures.push(`  ${file.name}: ${err.message}`);
      }
    }

    const parts = [`Uploaded ${added} of ${list.length} into ${into}.`];
    // Name the collision. "Skipped, duplicate" alone reads as a broken upload;
    // knowing it is already sitting in another category points at Move here.
    if (duplicates.length) {
      parts.push(`${duplicates.length} refused — the queue already holds the same video:\n${
        duplicates.map((d) => `  ${d}`).join('\n')}\nTo use those in this category, move them over in the Queue tab instead.`);
    }
    if (rejected.length) {
      parts.push(`${rejected.length} will not post — they fail the Reels spec:\n${
        rejected.map((r) => `  ${r}`).join('\n')}`);
    }
    if (failures.length) parts.push(`${failures.length} failed:\n${failures.join('\n')}`);
    say(el, parts.join(' '), failures.length ? 'error' : (added ? 'success' : ''));

    await refresh();
  } finally {
    $('filePicker').value = '';   // so picking the same file again still fires
    busy(false);
  }
}

/* --------------------------- photo posts --------------------------- */

const PHOTO_FILE = /\.(jpe?g|png)$/i;

/** Groups a picked folder into posts: one per directory that holds pictures. */
function groupPhotoPosts(files) {
  const posts = new Map();
  for (const file of files) {
    const parts = file.webkitRelativePath.split('/');
    const name = parts.pop();
    if (!PHOTO_FILE.test(name) && name.toLowerCase() !== 'caption.txt') continue;
    const key = parts.join('/');
    if (!posts.has(key)) posts.set(key, { name: parts.at(-1), depth: parts.length, files: [] });
    posts.get(key).files.push(file);
  }
  return [...posts.values()]
    .filter((p) => p.files.some((f) => PHOTO_FILE.test(f.name)))
    // Pictures lying beside the post folders are previews, not a post.
    .filter((p, _, all) => all.length === 1 || p.depth > 1)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

async function sendPhoto(file, post, pageId) {
  const query = new URLSearchParams({ post, filename: file.name, pageId });
  const res = await fetch(`/api/photos/upload?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.error || `Upload failed (${res.status}).`);
}

async function uploadPhotoPosts(files) {
  const posts = groupPhotoPosts(files);
  const el = $('scanResult');
  if (!posts.length) return say(el, 'No folder with .jpg or .png pictures in there.', 'error');

  const categoryId = $('scanCategory').value;
  const pageId = currentPageId;
  const notes = [];
  let added = 0;

  busy(true);
  try {
    for (const [i, post] of posts.entries()) {
      say(el, `Uploading photo post ${i + 1}/${posts.length} — ${post.name}`);
      try {
        for (const file of post.files) await sendPhoto(file, post.name, pageId);
        const r = await api('/api/photos/finish', { body: { post: post.name, pageId, categoryId } });
        if (!r.added) notes.push(`${post.name}: the queue already holds it as ${r.duplicateOf}`);
        else {
          added += 1;
          if (r.valid === false) notes.push(`${post.name}: ${r.issues.join('; ')}`);
          else if (!r.hasCaption) notes.push(`${post.name}: no caption yet`);
        }
      } catch (err) {
        notes.push(`${post.name}: ${err.message}`);
      }
    }
    say(el, [`Added ${added} of ${posts.length} photo posts.`, ...notes].join('\n'), notes.length ? 'error' : 'success');
    await refresh();
  } finally {
    $('photoPicker').value = '';
    busy(false);
  }
}

$('btnUploadPhotos').onclick = () => $('photoPicker').click();
$('photoPicker').onchange = () => uploadPhotoPosts([...$('photoPicker').files]);

$('btnUploadFiles').onclick = () => $('filePicker').click();
$('filePicker').onchange = () => uploadFiles($('filePicker').files);

{
  const zone = $('dropZone');
  const lift = (on) => (e) => {
    e.preventDefault();
    zone.classList.toggle('over', on);
  };
  zone.addEventListener('dragover', lift(true));
  zone.addEventListener('dragleave', lift(false));
  zone.addEventListener('drop', (e) => {
    lift(false)(e);
    uploadFiles(e.dataTransfer?.files || []);
  });
}

$('btnBrowse').onclick = async () => {
  const el = $('scanResult');
  busy(true);
  try {
    await api("/api/config", { body: collectGlobalConfig() });
    const { files } = await api('/api/folder/list', {
      body: {
        // The root, not the folder to read: the server appends the page's own
        // subfolder, so an import can only ever land where that page lives.
        root: $('folder').value.trim(),
        pageId: currentPageId,
        recursive: $('recursive').checked,
        categoryId: $('scanCategory').value,
      },
    });
    browseFiles = files;
    renderBrowse();
    say(el, '');
    $('browser').showModal();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

$('browseCancel').onclick = () => $('browser').close();

$('browseAdd').onclick = async () => {
  const only = [...document.querySelectorAll('#browseTable input[data-file]:checked')]
    .map((b) => b.dataset.file);
  $('browser').close();

  const el = $('scanResult');
  busy(true);
  try {
    const { result } = await api('/api/scan', {
      body: {
        // The root, not the folder to read: the server appends the page's own
        // subfolder, so an import can only ever land where that page lives.
        root: $('folder').value.trim(),
        pageId: currentPageId,
        recursive: $('recursive').checked,
        only,
        categoryId: $('scanCategory').value,
      },
    });
    say(el, `Added ${result.added} of ${only.length} selected file(s).`
      + (result.duplicates.length ? ` Skipped ${result.duplicates.length} duplicate(s).` : ''), 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnScan').onclick = async () => {
  const el = $('scanResult');
  busy(true);
  try {
    await api('/api/config', { body: collectGlobalConfig() });
    const { result } = await api('/api/scan', {
      body: {
        // The root, not the folder to read: the server appends the page's own
        // subfolder, so an import can only ever land where that page lives.
        root: $('folder').value.trim(),
        pageId: currentPageId,
        recursive: $('recursive').checked,
        categoryId: $('scanCategory').value,
      },
    });
    const parts = [`Found ${result.scanned} video files, added ${result.added} new.`];
    if (result.duplicates.length) parts.push(`Skipped ${result.duplicates.length} duplicate(s).`);
    if (result.errors.length) parts.push(`${result.errors.length} file(s) could not be read.`);
    say(el, parts.join(' '), 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnPrune').onclick = async () => {
  busy(true);
  try {
    const { result } = await api('/api/prune', { body: {} });
    say($('scanResult'), `Removed ${result.removed} entries whose file no longer exists.`, 'success');
    await refresh();
  } catch (err) {
    say($('scanResult'), err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnValidate').onclick = async () => {
  const el = $('jobStatus');
  busy(true);
  try {
    const { job } = await api('/api/validate', { body: {} });
    const r = await follow(job, el, 'Checking video specs');
    say(el, `Checked ${r.checked}: ${r.valid} pass, ${r.invalid} fail Reels spec, ${r.failed} unreadable.`,
      r.invalid || r.failed ? '' : 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

$('btnCaptions').onclick = async () => {
  const el = $('jobStatus');
  busy(true);
  try {
    await api("/api/config", { body: collectGlobalConfig() });
    const { job } = await api('/api/captions/generate', { body: {} });
    const r = await follow(job, el, 'Writing captions');
    const errors = r.errors.map((e) => `  ${e.filename}: ${e.message}`).join('\n');
    say(el, `Captions written for ${r.done} of ${r.total}.${r.failed ? `\n${r.failed} failed:\n${errors}` : ''}`,
      r.failed ? '' : 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

async function runSchedule(dryRun) {
  const el = $('jobStatus');
  busy(true);
  try {
    await api("/api/config", { body: collectGlobalConfig() });
    const { result } = await api('/api/schedule', { body: { dryRun } });
    const preview = result.plan.slice(0, 8)
      .map((p) => `  ${p.display}  ${p.filename}`).join('\n');
    const more = result.plan.length > 8 ? `\n  …and ${result.plan.length - 8} more` : '';
    const warn = result.beyondWindow
      ? `\n\nWarning: ${result.beyondWindow} post(s) fall beyond Facebook's scheduling window. Increase posts per day or split into batches.`
      : '';
    say(el,
      `${dryRun ? 'Preview' : 'Applied'} — ${result.total} posts, ${result.perDay}/day, ${result.timezone}:\n${preview}${more}${warn}`,
      dryRun ? '' : 'success');
    if (!dryRun) await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

$('btnPreview').onclick = () => runSchedule(true);
$('btnSchedule').onclick = () => runSchedule(false);

$('btnFbCheck').onclick = async () => {
  const el = $('jobStatus');
  busy(true);
  try {
    const { result } = await api('/api/fb/check', { body: {} });
    say(el, `Connected to Page "${result.page.name}" (${result.page.id}) via ${result.graphVersion}.`, 'success');
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
};

async function runUpload(mode) {
  const eligible = state.videos.filter(
    (v) => v.valid && v.caption && !v.fb_video_id
      && ['ready', 'scheduled', 'failed'].includes(v.status)
      && (mode === 'now' || v.scheduled_at),
  ).length;

  if (!eligible) {
    return say($('jobStatus'),
      mode === 'now'
        ? 'Nothing ready to publish — every video needs to pass the spec check and have a caption.'
        : 'Nothing scheduled to upload. Run "Apply schedule" first.',
      'error');
  }

  const question = mode === 'now'
    ? `Publish ${eligible} reel(s) to your Page RIGHT NOW?\n\nThey all go live immediately, back to back. This cannot be undone — you would have to delete each one.`
    : `Upload ${eligible} reel(s) and let Facebook publish them at their scheduled times?`;
  if (!confirm(question)) return;

  const el = $('jobStatus');
  busy(true);
  try {
    const { job } = await api('/api/upload', { body: { mode } });
    const r = await follow(job, el, mode === 'now' ? 'Publishing' : 'Uploading to Facebook');
    const errors = r.errors.map((e) => `  ${e.filename}: ${e.message}`).join('\n');
    say(el, `${mode === 'now' ? 'Published' : 'Uploaded'} ${r.uploaded} of ${r.total}.${r.failed ? `\n${r.failed} failed:\n${errors}` : ''}`,
      r.failed ? '' : 'success');
    await refresh();
  } catch (err) {
    say(el, err.message, 'error');
  } finally {
    busy(false);
  }
}

$('btnUpload').onclick = () => runUpload('schedule');
$('btnPostNow').onclick = () => runUpload('now');

$('btnRefresh').onclick = refresh;
$('filterStatus').onchange = renderQueue;
$('queueFind').oninput = renderQueue;

$('btnBulkMove').onclick = async () => {
  const ids = [...selected];
  if (!ids.length) return say($('queueResult'), 'Nothing selected.', 'error');
  const target = categories().find((c) => c.id === $('bulkCategory').value);
  if (!target) return say($('queueResult'), 'Pick a Page first — a category belongs to one.', 'error');
  if (!confirm(`Move ${ids.length} video(s) into “${target.name}”?`)) return;

  try {
    const { moved } = await api('/api/videos/category', {
      method: 'POST',
      body: { ids, categoryId: target.id },
    });
    say($('queueResult'), `Moved ${moved} video(s) into ${target.name}.`, 'success');
    selected.clear();
    await refresh();
  } catch (err) {
    say($('queueResult'), err.message, 'error');
  }
};
$('browser').addEventListener('close', () => { browseFiles = []; });

/* --------------------------------- boot ---------------------------- */

(async () => {
  wirePasswordEyes();
  showTab(startingTab());
  showPane(localStorage.getItem('reelsPane') || 'facebook');
  await refresh();   // renderAuth narrows the pane down to what this role may see
  renderConfig();
})();
