/* LeadWatch UI. Obsah e-mailů je nedůvěryhodný vstup: do stránky se vkládá výhradně jako text (textContent), nikdy jako HTML. */
/* ---- Značka klienta: název a logo. Barvy jsou v theme.css ---- */
const BRAND = { name: 'Autosalon Novák', sub: 'LeadWatch · hlídač poptávek', mark: 'N' };
const SWATCHES = ['#2f5bea', '#e4002b', '#0f9d78', '#7c3aed', '#f08a00', '#111827'];

const $ = (s, r = document) => r.querySelector(s);
const h = (t, p = {}, ...k) => { const e = document.createElement(t); for (const [a, v] of Object.entries(p)) { if (a === 'class') e.className = v; else if (a.startsWith('on')) e[a] = v; else if (v === true) e.setAttribute(a, ''); else if (v !== false && v != null) e.setAttribute(a, v); } for (const x of k.flat()) if (x != null && x !== false) e.append(x); return e; };
const ST = { new: 'Nové', unassigned: 'Nepřiřazené', claimed: 'Převzato', answered: 'Odpovězeno', won: 'Vyhráno', lost: 'Prohráno', spam: 'Spam' };
const ROLE = { owner: 'majitel', manager: 'vedoucí', agent: 'obchodník' };
const SRC = { email: 'E-mail', webhook: 'Formulář (webhook)' };

const S = { view: 'leads', tab: 'wait', sort: 'urgent', q: '', owner: 'all', sel: null, cur: -1, leads: [], users: {}, me: null, mode: 'dev', stats: null, health: [], now: Date.now(), loaded: false, days: 30 };
const put = (el, ...k) => el.replaceChildren(...k.flat().filter(x => x != null && x !== false));
const visible = () => ($('#drawer').classList.contains('on'));

/* ---- komunikace ---- */
async function api(path, o = {}) {
  let r;
  try { r = await fetch(path, { ...o, headers: { 'x-user-id': $('#who').value || 'olga', 'content-type': 'application/json' }, body: o.body !== undefined ? JSON.stringify(o.body) : undefined }); }
  catch { banner('Nelze se spojit se serverem.'); throw new Error('network'); }
  banner(null);
  const j = await r.json().catch(() => ({}));
  if (r.status === 403 && path === 'api/me') throw new Error('login');
  if (!r.ok) throw Object.assign(new Error(j.error && typeof j.error === 'string' ? j.error : 'Akce se nezdařila'), { status: r.status });
  return j;
}
function banner(msg) { $('#banner').hidden = !msg; if (msg) $('#bannerTxt').textContent = msg; }
function toast(msg, err) { const t = h('div', { class: 'toast' + (err ? ' err' : '') }, msg); $('#toasts').append(t); setTimeout(() => t.remove(), err ? 6000 : 3500); }
const act = (p, body, ok) => async () => { try { await api(p, { method: 'POST', body: body || {} }); if (ok) toast(ok); await load(); } catch (e) { toast(e.message, true); } };

/* ---- pomocné ---- */
const initials = n => (n || '?').split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
const ago = m => m < 1 ? 'právě teď' : m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
const fmt = d => new Date(d).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
const isOpen = l => l.status === 'new' || l.status === 'unassigned';
const overdue = l => isOpen(l) && l.next_escalation_at && new Date(l.next_escalation_at) < S.now;

function sla(l) {
  if (!l.next_escalation_at) return h('div', { class: 'sla mut' }, ['claimed', 'answered'].includes(l.status) ? 'Lhůta zastavena' : '—');
  const end = new Date(l.next_escalation_at) - S.now, tot = Math.max(new Date(l.next_escalation_at) - new Date(l.sla_started_at), 1);
  const m = Math.round(end / 60000), pct = Math.min(100, Math.max(4, 100 * (1 - end / tot)));
  return h('div', { class: 'sla' + (m < 0 ? ' late' : pct > 75 ? ' soon' : '') }, h('div', { class: 't' }, m < 0 ? `po lhůtě ${ago(-m)}` : `zbývá ${ago(m)}`), h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${m < 0 ? 100 : pct}%` })));
}

/* ---- navigace ---- */
function renderNav() {
  const items = [['leads', 'Poptávky'], ...(S.me && S.me.role !== 'agent' ? [['reports', 'Reporty'], ['settings', 'Nastavení']] : [])];
  $('#nav').replaceChildren(...items.map(([k, t]) => h('a', { 'aria-current': S.view === k ? 'page' : null, tabindex: 0, role: 'link', onclick: () => go(k), onkeydown: e => e.key === 'Enter' && go(k) }, t)));
}
function go(v) { S.view = v; closeDrawer(); renderNav(); render(); if (v === 'reports') loadReports(); if (v === 'settings') loadSettings(); history.replaceState(null, '', '#' + v); }

/* ---- hlavní načítání ---- */
async function load() {
  const [st, ls, hs] = await Promise.all([api('api/stats'), api('api/leads'), api('api/health')]);
  S.stats = st; S.leads = ls; S.health = hs; S.now = new Date(st.now).getTime(); S.loaded = true;
  const waiting = ls.filter(isOpen).length;
  document.title = (waiting ? `(${waiting}) ` : '') + BRAND.name + ' · LeadWatch';
  renderHealth(); render();
  if (S.sel) { const l = S.leads.find(x => x.id === S.sel); if (l) drawer(l); }
}
function renderHealth() {
  const bad = S.health.filter(b => !b.ok && b.lagMinutes != null);
  $('#health').replaceChildren(h('span', { class: 'pill', title: S.health.map(b => `${b.address}: ${b.lagMinutes == null ? 'zatím nesynchronizováno' : 'před ' + b.lagMinutes + ' min'}${b.last_error ? ' · ' + b.last_error : ''}`).join('\n') }, h('span', { class: 'dot' + (bad.length ? ' bad' : '') }), bad.length ? `Schránka ${bad[0].address} se nesynchronizuje` : `Příjem v pořádku · ${S.health.length} schránky`));
}
function render() { if (!S.loaded) return put($('#main'), h('div', { class: 'list' }, h('div', { class: 'skel' }), h('div', { class: 'skel' }), h('div', { class: 'skel' }))); ({ leads: renderLeads, reports: renderReports, settings: renderSettings })[S.view](); }

/* ---- seznam poptávek ---- */
const TABS = [['wait', 'Čeká na reakci', l => isOpen(l)], ['mine', 'Moje', l => l.owner_id === S.me?.id], ['all', 'Vše', () => true], ['done', 'Vyřízené', l => ['claimed', 'answered', 'won', 'lost', 'spam'].includes(l.status)]];
function filtered() {
  const f = TABS.find(t => t[0] === S.tab)[2], q = S.q.trim().toLowerCase();
  let r = S.leads.filter(f);
  if (S.owner !== 'all') r = r.filter(l => (S.owner === 'none' ? !l.owner_id : l.owner_id === S.owner));
  if (q) r = r.filter(l => [l.contact_name, l.contact_email, l.contact_phone, l.subject, l.message, l.owner_name, l.department].some(x => (x || '').toLowerCase().includes(q)));
  if (S.sort === 'urgent') r = [...r].sort((a, b) => (isOpen(b) - isOpen(a)) || ((a.next_escalation_at ? +new Date(a.next_escalation_at) : Infinity) - (b.next_escalation_at ? +new Date(b.next_escalation_at) : Infinity)) || (new Date(b.received_at) - new Date(a.received_at)));
  return r;
}
function renderLeads() {
  const st = S.stats, wait = S.leads.filter(isOpen), late = wait.filter(overdue).length;
  const kp = (k, v, c = '', sub) => h('div', { class: 'kpi ' + c }, h('span', {}, k), h('b', {}, String(v)), sub ? h('small', {}, sub) : null);
  const rows = filtered();
  const main = $('#main'), keepQ = document.activeElement?.id === 'q';
  put(main, 
    h('h2', {}, 'Poptávky'), h('p', { class: 'sub' }, S.mode === 'demo' ? 'Ukázka se smyšlenými daty – běží celá v prohlížeči a po obnovení stránky se smaže.' : 'Nikdo nezůstane bez odpovědi.'),
    h('div', { class: 'kpis' }, kp('Čeká na reakci', wait.length), kp('Po lhůtě', late, late ? 'alert' : ''), kp('Medián reakce', st.medianResponseMin == null ? '–' : st.medianResponseMin + ' min'), kp('Dodržení lhůt', st.slaCompliance == null ? '–' : st.slaCompliance + ' %', st.slaCompliance >= 90 ? 'good' : '', 'poptávky bez eskalace')),
    h('div', { class: 'bar' },
      h('div', { class: 'tabs', role: 'tablist' }, TABS.map(([k, t, f]) => h('button', { class: 'tab', role: 'tab', 'aria-selected': S.tab === k, onclick: () => { S.tab = k; S.cur = -1; render(); } }, t, h('em', {}, String(S.leads.filter(f).length))))),
      h('span', { class: 'sp' }),
      h('input', { class: 'field', id: 'q', type: 'search', placeholder: 'Hledat (/)', 'aria-label': 'Hledat poptávky', value: S.q, oninput: e => { S.q = e.target.value; S.cur = -1; renderLeads(); } }),
      S.me.role !== 'agent' ? ownerSelect() : null,
      h('select', { class: 'field', 'aria-label': 'Řazení', onchange: e => { S.sort = e.target.value; render(); } }, opt('urgent', 'Podle naléhavosti', S.sort), opt('new', 'Nejnovější', S.sort))),
    h('div', { class: 'list', role: 'list' }, rows.length ? rows.map((l, i) => leadRow(l, i)) : [empty()]),
    rows.length ? h('div', { class: 'hint' }, h('kbd', {}, 'j'), ' ', h('kbd', {}, 'k'), ' pohyb · ', h('kbd', {}, 'Enter'), ' otevřít · ', h('kbd', {}, 'c'), ' převzít · ', h('kbd', {}, '/'), ' hledat · ', h('kbd', {}, '?'), ' nápověda') : null);
  if (keepQ) { const q = $('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}
const opt = (v, t, cur) => { const o = h('option', { value: v }, t); if (v === cur) o.selected = true; return o; };
function ownerSelect() {
  const owners = [...new Map(S.leads.filter(l => l.owner_id).map(l => [l.owner_id, l.owner_name])).entries()];
  return h('select', { class: 'field', 'aria-label': 'Řešitel', onchange: e => { S.owner = e.target.value; render(); } }, opt('all', 'Všichni řešitelé', S.owner), opt('none', 'Bez řešitele', S.owner), owners.map(([id, n]) => opt(id, n, S.owner)));
}
function leadRow(l, i) {
  const who = l.contact_name || l.contact_email || 'Neznámý zákazník';
  return h('div', { class: 'lead' + (i === S.cur ? ' cur' : ''), role: 'listitem', tabindex: 0, 'data-i': i, 'aria-label': `${who}, ${ST[l.status]}`, onclick: () => openLead(l.id), onkeydown: e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), openLead(l.id)) },
    h('div', { class: 'av' }, initials(who)), h('div', { class: 'nm' }, who, h('small', {}, l.subject || '')),
    h('div', { class: 'mut' }, l.owner_name || 'Bez řešitele', l.department ? h('small', {}, l.department) : null),
    h('div', {}, h('span', { class: 'chip ' + l.status }, ST[l.status])), sla(l));
}
function empty() {
  const noMail = S.health.every(b => b.lagMinutes == null);
  if (!S.leads.length) return h('div', { class: 'empty' }, h('b', {}, 'Zatím žádné poptávky'), 'Jakmile do sledované schránky nebo na webhook dorazí první poptávka, objeví se tady.',
    h('div', { class: 'check' },
      step(!noMail, 'Schránky jsou připojené', noMail ? 'Zatím se žádná neúspěšně nesynchronizovala. Zkontrolujte přístupy a stav schránek v Nastavení.' : 'Poslední synchronizace proběhla.'),
      step(false, 'Pošlete zkušební poptávku', 'Na sdílenou schránku zprávu s řádky „Jméno: …", „E-mail: …", „Telefon: …", „Zpráva: …" (nebo POST na webhook).'),
      step(false, 'Odpovězte zákazníkovi ze schránky řešitele', 'LeadWatch to pozná sám a lhůta se zastaví.')));
  return h('div', { class: 'empty' }, h('b', {}, S.tab === 'wait' ? 'Vše vyřízeno 🎉' : 'Nic k zobrazení'), S.q ? 'Zkuste upravit hledání.' : 'Nové poptávky se objeví tady.');
}
const step = (ok, t, d) => h('div', {}, h('i', { class: ok ? 'ok' : '' }, ok ? '✓' : ''), h('div', {}, h('b', {}, t), h('div', { class: 'mut' }, d)));

/* ---- detail (panel) ---- */
const EV = { created: 'Poptávka přijata', assigned: 'Přiřazeno řešiteli', unassigned: 'Nepřiřazeno – upozorněn vedoucí', escalated: 'Eskalace – nikdo nereagoval', reply_detected: 'Odpověď zákazníkovi zjištěna ze schránky', claimed: 'Převzato („Zpracovávám")', responded: 'Kontakt zapsán ručně', closed: 'Uzavřeno', reopened: 'Zákazník píše znovu – lhůta spuštěna znovu', merged: 'Sloučeno s duplicitou (e-mail + webhook)', note: 'Poznámka' };
const evClass = t => t === 'escalated' || t === 'unassigned' ? ' esc' : ['reply_detected', 'claimed', 'responded'].includes(t) ? ' ok' : t === 'note' ? ' note' : '';
const evExtra = e => { const d = e.data || {}; return e.type === 'escalated' ? `krok ${d.step + 1}, upozorněni: ${(d.notified || []).map(u => S.users[u] || u).join(', ')}` : e.type === 'assigned' && d.rule ? `pravidlo „${d.rule}"` : e.type === 'closed' ? ST[d.outcome] : e.type === 'responded' ? (d.channel === 'phone' ? 'telefonát' : d.channel) : ''; };
let lastFocus = null;
function openLead(id) { lastFocus = document.activeElement; S.sel = id; $('#scrim').classList.add('on'); $('#drawer').classList.add('on'); history.replaceState(null, '', '#lead=' + id); const l = S.leads.find(x => x.id === id); if (l) drawer(l, true); }
function closeDrawer() { if (!S.sel && !visible()) return; S.sel = null; $('#scrim').classList.remove('on'); $('#drawer').classList.remove('on'); history.replaceState(null, '', '#' + S.view); lastFocus?.focus?.(); }
async function drawer(l, focus) {
  let ev = []; try { ev = await api(`api/leads/${l.id}/events`); } catch { return; }
  if (S.sel !== l.id) return;
  const fin = ['won', 'lost', 'spam'].includes(l.status), canAct = S.me.role !== 'agent' || !l.owner_id || l.owner_id === S.me.id;
  const sel = h('select', { 'aria-label': 'Nový řešitel' }); for (const [id, n] of Object.entries(S.users)) sel.append(h('option', { value: id }, n)); if (l.owner_id) sel.value = l.owner_id;
  const ta = h('textarea', { placeholder: 'Poznámka k poptávce (viditelná v historii)…', maxlength: 2000, 'aria-label': 'Poznámka' });
  const who = l.contact_name || 'Neznámý zákazník';
  const prev = $('#drawer .db'), top = prev ? prev.scrollTop : 0, draft = prev && $('#drawer textarea') ? $('#drawer textarea').value : '';
  ta.value = draft;
  $('#drawer').replaceChildren(
    h('div', { class: 'dh' }, h('button', { class: 'icon x', onclick: closeDrawer, title: 'Zavřít (Esc)', 'aria-label': 'Zavřít detail' }, '×'), h('h3', {}, who),
      h('div', { class: 'meta' }, l.contact_email ? h('a', { href: 'mailto:' + l.contact_email }, l.contact_email) : null, l.contact_phone ? h('a', { href: 'tel:' + l.contact_phone.replace(/[^+\d]/g, '') }, l.contact_phone) : null, !l.contact_email && !l.contact_phone ? h('span', { class: 'mut' }, 'Kontakt se nepodařilo rozpoznat – přečtěte zprávu níže') : null),
      h('span', { class: 'chip ' + l.status }, ST[l.status]), ' ', h('span', { class: 'chip' }, SRC[l.source] || l.source), ' ', l.department ? h('span', { class: 'chip' }, l.department) : null, l.parse_status !== 'ok' ? h('span', { class: 'chip', style: 'margin-left:6px' }, 'neúplné údaje') : null),
    h('div', { class: 'db' },
      h('div', { class: 'msg' }, h('b', {}, l.subject || 'Bez předmětu'), l.message || ''),
      l.next_escalation_at ? h('div', { class: 'mut', style: 'margin-bottom:12px' }, 'Další upozornění: ', sla(l)) : null,
      h('div', { class: 'btns' }, h('button', { class: 'btn p', disabled: !isOpen(l) || !canAct, onclick: act(`api/leads/${l.id}/claim`, {}, 'Převzato – lhůta zastavena') }, 'Zpracovávám'),
        l.contact_email ? h('a', { class: 'btn', href: `mailto:${l.contact_email}?subject=${encodeURIComponent('Re: ' + (l.subject || 'Vaše poptávka'))}` }, 'Odpovědět e-mailem') : null,
        h('button', { class: 'btn', disabled: fin || !canAct, onclick: act(`api/leads/${l.id}/respond`, { channel: 'phone' }, 'Telefonát zapsán') }, 'Zapsat telefonát')),
      h('div', { class: 'btns' }, ['won', 'lost', 'spam'].map(o => h('button', { class: 'btn sm', disabled: fin || !canAct, onclick: act(`api/leads/${l.id}/close`, { outcome: o }, 'Uzavřeno: ' + ST[o]) }, ST[o]))),
      S.me.role !== 'agent' ? h('div', { class: 'row' }, sel, h('button', { class: 'btn', onclick: () => act(`api/leads/${l.id}/assign`, { userId: sel.value }, 'Přeřazeno')() }, 'Přeřadit')) : null,
      h('div', { class: 'label' }, 'Poznámka'), h('div', { class: 'row' }, ta), h('button', { class: 'btn sm', onclick: async () => { if (!ta.value.trim()) return; await act(`api/leads/${l.id}/note`, { text: ta.value }, 'Poznámka uložena')(); } }, 'Přidat poznámku'),
      h('div', { class: 'label' }, 'Historie'),
      h('div', { class: 'tl' }, ev.map(e => h('div', { class: 'ev' + evClass(e.type) }, EV[e.type] || e.type, h('small', {}, fmt(e.at) + ' · ' + (S.users[e.actor] || (e.actor === 'system' ? 'systém' : e.actor)) + (evExtra(e) ? ' · ' + evExtra(e) : '')), e.type === 'note' ? h('div', { class: 'nt' }, e.data.text) : null))),
      S.me.role === 'owner' ? [h('div', { class: 'label' }, 'Ochrana osobních údajů'), h('div', { class: 'btns' }, h('button', { class: 'btn sm', onclick: () => exportLead(l) }, 'Exportovat (JSON)'), h('button', { class: 'btn sm danger', onclick: () => eraseLead(l) }, 'Smazat poptávku'))] : null));
  const nb = $('#drawer .db'); if (nb) nb.scrollTop = top;
  if (focus) $('#drawer .x').focus();
}
async function exportLead(l) { try { const d = await api(`api/leads/${l.id}/export`); const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' })), download: `poptavka-${l.id}.json` }); document.body.append(a); a.click(); a.remove(); toast('Export stažen'); } catch (e) { toast(e.message, true); } }
function eraseLead(l) {
  confirmDlg('Smazat poptávku?', `Trvale se smaže poptávka „${l.contact_name || l.contact_email || l.id}", její historie, upozornění i uložená zpráva. Záznam o smazání (bez osobních údajů) zůstane. Nelze vrátit.`, 'Smazat', async () => { try { await api(`api/leads/${l.id}`, { method: 'DELETE' }); closeDrawer(); toast('Poptávka smazána'); await load(); } catch (e) { toast(e.message, true); } });
}
function confirmDlg(title, text, okLabel, onOk) {
  const d = $('#dlg'); d.replaceChildren(h('h3', {}, title), h('p', {}, text), h('div', { class: 'btns', style: 'justify-content:flex-end' }, h('button', { class: 'btn', onclick: () => d.close() }, 'Zrušit'), h('button', { class: 'btn danger', onclick: () => { d.close(); onOk(); } }, okLabel))); d.showModal();
}

/* ---- reporty ---- */
async function loadReports() { try { S.reports = await api(`api/reports?days=${S.days}`); } catch (e) { S.reports = { error: e.message }; } if (S.view === 'reports') renderReports(); }
function renderReports() {
  const r = S.reports, main = $('#main');
  if (!r) return put(main, h('div', { class: 'list' }, h('div', { class: 'skel' }), h('div', { class: 'skel' })));
  if (r.error) return put(main, h('div', { class: 'empty' }, h('b', {}, 'Reporty nejsou dostupné'), r.error));
  const t = r.total, pct = (a, b) => b ? Math.round(100 * a / b) + ' %' : '–', mm = v => v == null ? '–' : v + ' min';
  const max = Math.max(1, ...r.daily.map(d => d.n)), maxMed = Math.max(1, ...r.byOwner.map(o => o.median_min || 0));
  const kp = (k, v, sub) => h('div', { class: 'kpi' }, h('span', {}, k), h('b', {}, v), sub ? h('small', {}, sub) : null);
  const tbl = (rows, name) => h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, name), h('th', {}, 'Poptávek'), h('th', {}, 'Odpovězeno'), h('th', {}, 'Medián'), h('th', {}, 'P90'), h('th', {}, 'Bez eskalace'))),
    h('tbody', {}, rows.map(o => h('tr', {}, h('td', {}, o.name), h('td', {}, String(o.total)), h('td', {}, pct(o.responded, o.total)), h('td', {}, h('div', { style: 'display:flex;gap:8px;align-items:center' }, mm(o.median_min), h('div', { class: 'meter', style: 'width:70px' }, h('i', { style: `width:${Math.round(100 * (o.median_min || 0) / maxMed)}%` })))), h('td', {}, mm(o.p90_min)), h('td', {}, pct(o.total - o.breached, o.total))))));
  put(main, 
    h('div', { class: 'bar' }, h('div', {}, h('h2', {}, 'Reporty'), h('p', { class: 'sub', style: 'margin:0' }, 'Rychlost reakce a dodržení lhůt')), h('span', { class: 'sp' }),
      h('select', { class: 'field', 'aria-label': 'Období', onchange: e => { S.days = +e.target.value; S.reports = null; renderReports(); loadReports(); } }, [7, 30, 90].map(d => opt(String(d), `Posledních ${d} dní`, String(S.days))))),
    h('div', { class: 'kpis five' }, kp('Poptávek', String(t.total)), kp('Odpovězeno', pct(t.responded, t.total), `${t.responded} z ${t.total}`), kp('Dodržení lhůt', pct(t.total - t.breached, t.total), 'bez eskalace'), kp('Medián reakce', mm(t.median_min)), kp('P90 reakce', mm(t.p90_min), '9 z 10 do')),
    h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h3', {}, 'Poptávky po dnech'), r.daily.length ? [h('div', { class: 'chart' }, r.daily.map(d => h('div', { style: `height:${Math.round(100 * d.n / max)}%`, title: `${d.day}: ${d.n}` }))), h('div', { class: 'axis' }, h('span', {}, r.daily[0].day), h('span', {}, r.daily.at(-1).day))] : h('div', { class: 'mut' }, 'V tomto období nejsou žádná data.')),
    h('div', { class: 'stack' }, h('div', { class: 'card' }, h('h3', {}, 'Podle řešitele'), r.byOwner.length ? tbl(r.byOwner, 'Řešitel') : h('div', { class: 'mut' }, 'Bez dat')), h('div', { class: 'card' }, h('h3', {}, 'Podle oddělení'), r.byDept.length ? tbl(r.byDept, 'Oddělení') : h('div', { class: 'mut' }, 'Bez dat')),
      h('div', { class: 'card' }, h('h3', {}, 'Zdroj poptávek'), h('div', {}, r.bySource.map(s => h('span', { class: 'chip', style: 'margin-right:8px' }, `${SRC[s.name] || s.name}: ${s.n}`))))),
    h('p', { class: 'hint' }, 'Doba reakce se měří v běžném čase od přijetí poptávky do první reakce (odpověď, převzetí nebo zapsaný telefonát). „Bez eskalace" = poptávky, u kterých se nikdy nespustila eskalace.'));
}

/* ---- nastavení (jen pro čtení; změny se dělají v config.json) ---- */
async function loadSettings() { try { S.settings = await api('api/settings'); } catch (e) { S.settings = { error: e.message }; } if (S.view === 'settings') renderSettings(); }
const hhmm = m => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
const DAYS = ['', 'po', 'út', 'st', 'čt', 'pá', 'so', 'ne'], TARGET = { owner: 'řešitel', manager: 'vedoucí', account_owner: 'majitel účtu' };
const mins = m => m >= 60 && m % 60 === 0 ? `${m / 60} h` : `${m} min`;
function renderSettings() {
  const s = S.settings, main = $('#main');
  if (!s) return put(main, h('div', { class: 'list' }, h('div', { class: 'skel' }), h('div', { class: 'skel' })));
  if (s.error) return put(main, h('div', { class: 'empty' }, h('b', {}, 'Nastavení není dostupné'), s.error));
  put(main, h('h2', {}, 'Nastavení'), h('p', { class: 'sub' }, 'Přehled pravidel, lhůt a napojení. Změny se provádějí v konfiguračním souboru (config.json) a projeví se po restartu.'),
    h('div', { class: 'stack' },
      h('div', { class: 'card' }, h('h3', {}, 'Schránky'), h('table', {}, h('thead', {}, h('tr', {}, ['Adresa', 'Účel', 'Poskytovatel', 'Poslední synchronizace', 'Stav'].map(x => h('th', {}, x)))), h('tbody', {}, s.mailboxes.map(m => h('tr', {}, h('td', {}, m.address), h('td', {}, m.purpose === 'intake' ? 'Příjem poptávek' : 'Odeslaná pošta řešitele'), h('td', {}, m.provider), h('td', {}, m.last_sync_ok_at ? fmt(m.last_sync_ok_at) : '—'), h('td', {}, m.last_error ? h('span', { class: 'chip unassigned', title: m.last_error }, 'chyba ×' + m.fail_count) : m.last_sync_ok_at ? h('span', { class: 'chip answered' }, 'OK') : h('span', { class: 'chip' }, 'čeká')))))), s.mailboxes.some(m => m.last_error) ? h('pre', { class: 'code' }, s.mailboxes.filter(m => m.last_error).map(m => `${m.address}: ${m.last_error}`).join('\n')) : null),
      h('div', { class: 'card' }, h('h3', {}, 'Lhůty a eskalace'), s.policies.map(p => h('div', { style: 'margin-bottom:10px' }, h('b', {}, p.name), h('div', { class: 'mut' }, p.always ? 'nepřetržitě (24/7)' : `${hhmm(p.open_min)}–${hhmm(p.close_min)}, ${p.workdays.map(d => DAYS[d]).join(', ')}, bez českých svátků`), h('div', {}, p.steps.map((st, i) => h('span', { class: 'chip', style: 'margin:4px 6px 0 0' }, `${i + 1}. po ${mins(st.afterMin)} → ${TARGET[st.target]}`)))))),
      h('div', { class: 'card' }, h('h3', {}, 'Pravidla přiřazení'), s.rules.length ? h('table', {}, h('thead', {}, h('tr', {}, ['#', 'Pravidlo', 'Obsahuje', 'Oddělení', 'Řešitelé'].map(x => h('th', {}, x)))), h('tbody', {}, s.rules.map(r => h('tr', {}, h('td', {}, String(r.priority)), h('td', {}, r.name), h('td', {}, r.contains.length ? r.contains.join(', ') : 'vše'), h('td', {}, r.department || '—'), h('td', {}, r.assignees.join(', ') || '—'))))) : h('div', { class: 'mut' }, 'Žádná pravidla – poptávky zůstanou nepřiřazené.')),
      h('div', { class: 'grid2' }, h('div', { class: 'card' }, h('h3', {}, 'Zdroje z formulářů'), s.sources.length ? s.sources.map(x => h('div', {}, x.name, ' ', h('span', { class: 'chip ' + (x.signed ? 'answered' : '') }, x.signed ? 'podepsané (HMAC)' : 'jen token'))) : h('div', { class: 'mut' }, 'Žádný webhook.')),
        h('div', { class: 'card' }, h('h3', {}, 'Odchozí webhooky (CRM)'), s.webhooks.length ? s.webhooks.map(w => h('div', { style: 'margin-bottom:6px' }, h('div', { style: 'overflow-wrap:anywhere' }, w.url), h('small', { class: 'mut' }, `${w.events.length ? w.events.join(', ') : 'všechny události'} · čeká ${w.pending}, selhalo ${w.failed}`))) : h('div', { class: 'mut' }, 'Nenastaveno.'))),
      h('div', { class: 'card' }, h('h3', {}, 'Uživatelé a data'), h('dl', { class: 'kv' }, h('dt', {}, 'Firma'), h('dd', {}, `${s.tenant.name} (${s.tenant.tz})`), h('dt', {}, 'Retence zpráv'), h('dd', {}, s.tenant.retention_days ? `${s.tenant.retention_days} dní` : 'neomezeně'), h('dt', {}, 'Uživatelé'), h('dd', {}, s.users.map(u => `${u.name} (${ROLE[u.role]}, ${u.email})`).join(' · '))))));
}

/* ---- klávesové zkratky ---- */
document.addEventListener('keydown', e => {
  const t = e.target, typing = t.matches?.('input,textarea,select') || $('#dlg').open;
  if (e.key === 'Escape') { if (visible()) closeDrawer(); else if (typing && t.id === 'q') t.blur(); return; }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '?') return help();
  if (S.view !== 'leads') return;
  const rows = [...document.querySelectorAll('.lead')];
  if (e.key === '/') { e.preventDefault(); $('#q')?.focus(); }
  else if (e.key === 'j' || e.key === 'k') { if (!rows.length) return; S.cur = Math.min(rows.length - 1, Math.max(0, S.cur + (e.key === 'j' ? 1 : -1))); rows.forEach((r, i) => r.classList.toggle('cur', i === S.cur)); rows[S.cur].scrollIntoView({ block: 'nearest' }); }
  else if (e.key === 'Enter' && S.cur >= 0 && !visible()) { openLead(filtered()[S.cur].id); }
  else if (e.key === 'c' && visible()) { const b = [...$('#drawer').querySelectorAll('.btn.p')][0]; if (b && !b.disabled) b.click(); }
});
function help() { const d = $('#dlg'); d.replaceChildren(h('h3', {}, 'Klávesové zkratky'), h('dl', { class: 'kv' }, [['j / k', 'další / předchozí poptávka'], ['Enter', 'otevřít detail'], ['c', 'převzít otevřenou poptávku („Zpracovávám")'], ['/', 'hledat'], ['Esc', 'zavřít detail'], ['?', 'tato nápověda']].flatMap(([k, v]) => [h('dt', {}, h('kbd', {}, k)), h('dd', {}, v)])), h('div', { class: 'btns', style: 'justify-content:flex-end;margin-top:14px' }, h('button', { class: 'btn', onclick: () => d.close() }, 'Zavřít'))); d.showModal(); }

/* ---- vzhled: značka, tmavý režim ---- */
function setBrand(c) { const r = document.documentElement.style; r.setProperty('--brand', c); const [R, G, B] = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)); r.setProperty('--brand-ink', (R * 299 + G * 587 + B * 114) / 1000 > 165 ? '#161b26' : '#fff'); document.querySelectorAll('#sw button').forEach(x => x.classList.toggle('on', x.dataset.c === c)); }
const isDark = () => (document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
function themeIcon() { $('#themeBtn').textContent = isDark() ? '☀' : '☾'; }
function initTheme() {
  const saved = localStorage.getItem('theme'); if (saved) document.documentElement.dataset.theme = saved;
  themeIcon(); $('#themeBtn').onclick = () => { const n = isDark() ? 'light' : 'dark'; document.documentElement.dataset.theme = n; localStorage.setItem('theme', n); themeIcon(); };
  $('#bname').textContent = BRAND.name; $('#bsub').textContent = BRAND.sub; $('#mark').textContent = BRAND.mark;
  $('#sw').append(...SWATCHES.map(c => h('button', { style: 'background:' + c, title: c, 'aria-label': 'Barva ' + c, onclick: () => { setBrand(c); localStorage.setItem('brand', c); } })));
  document.querySelectorAll('#sw button').forEach((b, i) => { b.dataset.c = SWATCHES[i]; });
  const q = new URLSearchParams(location.search).get('brand'), saved2 = localStorage.getItem('brand');
  setBrand(q && /^[0-9a-f]{6}$/i.test(q) ? '#' + q : saved2 || SWATCHES[0]);
}

/* ---- simulace (jen vývojový režim a demo) ---- */
async function dev(k, b) { try { const r = await fetch('dev/' + k, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}) }).then(r => r.json()); if (r.outbox && r.outbox.length) $('#ob').replaceChildren(...r.outbox.map(n => h('div', {}, `→ ${n.to.split('@')[0]}: ${n.subject}`))); await load(); } catch (e) { toast(e.message, true); } }
let outage = false;
function initSim() {
  document.querySelectorAll('[data-d]').forEach(b => b.onclick = () => { const k = b.dataset.d;
    if (k === 'form') dev('form'); else if (k === 'form-service') dev('form', { subject: 'Servis a oprava', name: 'Petra Svobodová', email: 'petra@example.com', message: 'Potřebuji termín servisu.' });
    else if (k === 'form-none') dev('form', { subject: 'Obecný dotaz', name: 'Karel Dvořák', email: 'karel@example.com', message: 'Dobrý den, mám obecný dotaz.' });
    else if (k === 'reply') dev('reply', {}); else if (k.startsWith('adv')) dev('advance', { minutes: { adv30: 31, adv120: 90, adv480: 360 }[k] });
    else if (k === 'outage') { outage = !outage; dev('outage', { on: outage }); toast(outage ? 'Výpadek pošty zapnut' : 'Výpadek pošty vypnut'); } });
  $('#simbtn').onclick = () => $('#sim').classList.toggle('on');
}

/* ---- přihlášení ---- */
async function loginScreen() {
  const ps = await fetch('auth/providers').then(r => r.json()).catch(() => []);
  $('#nav').replaceChildren(); $('.who').hidden = true; $('#themeBtn').hidden = false;
  put($('#main'), h('div', { class: 'card empty', style: 'max-width:440px;margin:60px auto' }, h('b', {}, 'Přihlaste se'), 'Použijte pracovní účet, který správce přidal do LeadWatch.',
    h('div', { class: 'btns', style: 'justify-content:center;margin-top:16px' }, ps.length ? ps.map(p => h('a', { class: 'btn p', href: 'auth/' + p.id }, 'Přihlásit přes ' + p.label)) : h('span', {}, 'Přihlášení není nakonfigurováno.'))));
}

/* ---- start ---- */
async function start() {
  initTheme(); initSim();
  $('#scrim').onclick = closeDrawer; $('#retry').onclick = () => load().catch(() => {});
  let r; try { r = await api('api/me'); } catch (e) { if (e.message === 'login') return loginScreen(); return; }
  S.me = r.users.find(u => u.id === r.me.id) || r.me; S.mode = r.mode; for (const u of r.users) S.users[u.id] = u.name;
  if (r.mode === 'session') { $('#who').replaceChildren(h('option', { value: S.me.id }, S.me.name)); $('#who').disabled = true; $('.who').append(h('button', { class: 'btn sm', onclick: async () => { await fetch('auth/logout', { method: 'POST' }); location.reload(); } }, 'Odhlásit')); }
  else { for (const u of r.users) $('#who').append(h('option', { value: u.id }, `${u.name} (${ROLE[u.role]})`)); $('#who').value = S.me.id; $('#sim').hidden = false; if (window.__demo) S.mode = 'demo';
    $('#who').onchange = async () => { const m = await api('api/me'); S.me = r.users.find(u => u.id === m.me.id); S.tab = 'wait'; S.owner = 'all'; S.sel = null; closeDrawer(); renderNav(); if (S.view !== 'leads' && S.me.role === 'agent') S.view = 'leads'; load(); }; }
  const hv = location.hash.slice(1); if (['reports', 'settings'].includes(hv) && S.me.role !== 'agent') S.view = hv;
  renderNav(); render();
  try { await load(); } catch { return; }
  if (S.view === 'reports') loadReports(); if (S.view === 'settings') loadSettings();
  const m = location.hash.match(/^#lead=([\w-]+)/); if (m) openLead(m[1]);
  setInterval(() => { if (!document.hidden && !$('#dlg').open) load().catch(() => {}); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load().catch(() => {}); });
}
window.addEventListener('DOMContentLoaded', async () => { await window.__ready; start(); });
