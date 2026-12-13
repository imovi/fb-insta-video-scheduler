/**
 * The phone layout's behaviour. Everything here drives controls app.js already
 * owns — it adds reach, not features — and does nothing on a wide screen.
 */
const phone = matchMedia('(max-width: 720px)');
const moreSheet = $('moreSheet');
const DOCK_TABS = ['queue', 'published', 'instant', 'run'];
const TOAST_MS = { error: 9000, other: 4500 };

/* ------------------------------ navigation ------------------------- */

function markDock() {
  const view = document.body.dataset.view;
  const here = DOCK_TABS.includes(view) ? view : 'more';
  document.querySelectorAll('#dock [data-dock]').forEach((b) => {
    b.classList.toggle('on', b.dataset.dock === here);
    if (b.dataset.dock === here) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  moreSheet.querySelectorAll('[data-dock]').forEach((b) => b.classList.toggle('on', b.dataset.dock === view));
}

const showAppearance = () => {
  $('moreAppearance').textContent = localStorage.getItem('reelsAppearance') || 'auto';
};

/** The sheet offers only what this role's own buttons and tabs offer. */
function openMore() {
  moreSheet.querySelector('[data-dock="settings"]').hidden = document.querySelector('.tab[data-go="settings"]').hidden;
  for (const id of ['btnMyPassword', 'btnLogout']) {
    moreSheet.querySelector(`[data-press="${id}"]`).hidden = $(id).hidden;
  }
  showAppearance();
  moreSheet.showModal();
}

document.querySelectorAll('[data-dock]').forEach((btn) => {
  btn.onclick = () => {
    if (btn.dataset.dock === 'more') return openMore();
    if (moreSheet.open) moreSheet.close();
    setSelecting(false);
    return showTab(btn.dataset.dock);
  };
});

document.querySelectorAll('[data-press]').forEach((btn) => {
  btn.onclick = () => {
    const target = btn.dataset.press;
    if (target !== 'btnAppearance' && moreSheet.open) moreSheet.close();
    $(target).click();
    showAppearance();
  };
});

// A tap beside the sheet lands on the dialog itself: that is its backdrop.
moreSheet.onclick = (e) => { if (e.target === moreSheet) moreSheet.close(); };

new MutationObserver(markDock).observe(document.body, { attributes: true, attributeFilter: ['data-view'] });
markDock();

/* ------------------------------ queue rows ------------------------- */

const selecting = () => document.body.classList.contains('selecting');

function setSelecting(on) {
  document.body.classList.toggle('selecting', on);
  $('btnSelectMode').textContent = on ? 'Done' : 'Select';
  $('btnSelectMode').setAttribute('aria-pressed', String(on));
  if (!on && selected.size) {
    selected.clear();
    renderSelection();
  }
}
$('btnSelectMode').onclick = () => setSelecting(!selecting());

function toggleRow(row) {
  const id = Number(row.dataset.row);
  const open = row.classList.toggle('open');
  if (open) openRows.add(id);
  else openRows.delete(id);
  row.querySelector('[data-toggle]').setAttribute('aria-expanded', String(open));
}

// Capture, so that while selecting, a tap on the picture selects the post
// instead of reaching the picture's own handler and opening the player.
function onRowTap(e) {
  const row = e.target.closest('tr[data-row]');
  if (!phone.matches || !row) return;

  if (selecting()) {
    const box = row.querySelector('[data-pick]');
    if (!box || e.target === box) return;
    e.stopPropagation();
    box.click();
    return;
  }
  const isToggle = Boolean(e.target.closest('[data-toggle]'));
  if (!isToggle && e.target.closest('button, a, input, label')) return;
  // Selecting text to copy it ends in a click too; that must not fold the row.
  if (isToggle || !String(getSelection())) toggleRow(row);
}
for (const id of ['queue', 'published']) {
  $(id).querySelector('tbody').addEventListener('click', onRowTap, true);
}

/* --------------------------- status pills -------------------------- */

// In the header they were three rows that never scrolled away. On a phone they
// lead the page instead, and go with it.
const pillsHome = $('envStatus').parentElement;
function placePills() {
  if (phone.matches) {
    document.querySelector('main').prepend($('envStatus'));
    return;
  }
  pillsHome.prepend($('envStatus'));
  if (moreSheet.open) moreSheet.close();
  if (selecting()) setSelecting(false);
}
phone.addEventListener('change', placePills);
placePills();

/* ------------------------------- toasts ---------------------------- */

// These lines sit at the top of their tab. On a phone the button that caused
// them is usually screens further down, so the answer comes to the thumb.
for (const id of ['queueResult', 'publishedResult', 'systemResult']) {
  const el = $(id);
  let timer;
  new MutationObserver(() => {
    clearTimeout(timer);
    el.classList.remove('gone');
    if (!el.textContent) return;
    const stay = el.classList.contains('error') ? TOAST_MS.error : TOAST_MS.other;
    timer = setTimeout(() => el.classList.add('gone'), stay);
  }).observe(el, { childList: true, characterData: true, subtree: true });
  el.addEventListener('click', () => { if (phone.matches) el.classList.add('gone'); });
}
