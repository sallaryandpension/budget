"use strict";
/* =====================================================================
   prices.js: securities in an account and their automatic value.
   An account of type broker / other can list securities (acc.hold) and cash.
   Prices do not come straight from the exchange: Yahoo Finance does not answer a browser page.
   A GitHub Action in the PRIVATE data repository (.github/workflows/prices.yml) fetches them once
   a day, and whenever the app writes prices-request.json (the "update prices" button), and saves
   prices.json. The app reads it with the same token. Only symbols are sent to Yahoo.

   prices.json = { updated, req, month:'YYYY-MM', fx:{USD:3.3,…}, q:{ key:{s,n,k,p,c,t,e} },
                   months:{ 'YYYY-MM': { fx, q:{ key:{p,c} } } } }   // months: last prices of each month
   The computed value is written as the account's normal balance, so every report uses it.
   ===================================================================== */
const LS_PRICES = 'bud_prices';
const isObj = o => !!o && typeof o === 'object' && !Array.isArray(o);
const cleanPrices = p => isObj(p) && isObj(p.q) && isObj(p.fx) && isObj(p.months) && validMonth(p.month) ? p : null;
let prices = cleanPrices(readJSON(LS_PRICES));
let pricesEtag = null, priceRun = false;

/* Suggestions while typing. Examples of common symbols, checked against Yahoo in December 2026. */
const HOLD_EXAMPLES = [
  ['VOO', 'Vanguard S&P 500'], ['SPY', 'SPDR S&P 500'], ['VTI', 'Vanguard שוק ארה״ב'], ['VT', 'Vanguard עולמי'], ['QQQ', 'Invesco נאסד״ק 100'],
  ['SCHD', 'Schwab דיבידנד'], ['BND', 'Vanguard אג״ח ארה״ב'], ['GLD', 'SPDR זהב'],
  ['CSPX.L', 'iShares S&P 500 (לונדון)'], ['VUAA.L', 'Vanguard S&P 500 (לונדון)'], ['VWRA.L', 'Vanguard עולמי (לונדון)'], ['IWDA.L', 'iShares MSCI World (לונדון)'], ['EIMI.L', 'iShares שווקים מתעוררים (לונדון)'],
  ['AAPL', 'אפל'], ['MSFT', 'מיקרוסופט'], ['GOOGL', 'גוגל (אלפבית)'], ['AMZN', 'אמזון'], ['NVDA', 'אנבידיה'], ['META', 'מטא'], ['TSLA', 'טסלה'],
  ['LUMI.TA', 'לאומי'], ['POLI.TA', 'פועלים'], ['MZTF.TA', 'מזרחי טפחות'], ['DSCT.TA', 'דיסקונט'], ['FIBI.TA', 'הבינלאומי'],
  ['TEVA.TA', 'טבע (תל אביב)'], ['ESLT.TA', 'אלביט מערכות'], ['NICE.TA', 'נייס'], ['BEZQ.TA', 'בזק'], ['ICL.TA', 'איי.סי.אל'], ['AZRG.TA', 'קבוצת עזריאלי'],
  ['NVMI.TA', 'נובה'], ['TSEM.TA', 'טאואר'], ['ENLT.TA', 'אנלייט אנרגיה'], ['HARL.TA', 'הראל'], ['PHOE.TA', 'הפניקס'], ['MGDL.TA', 'מגדל ביטוח'],
  ['KSM-F80.TA', 'קסם S&P 500'], ['HRL-F7.TA', 'הראל סל ת״א 35'], ['TCH-F2.TA', 'תכלית סל ת״א 125'],
  ['BTC-USD', 'ביטקוין'], ['ETH-USD', 'את׳ריום'],
];
const PRICE_ERR = { notfound: 'לא נמצא. כדאי לבדוק את הסימול', noprice: 'אין מחיר לנייר הזה' };
const CUR_SIGN = { ILS: '₪', USD: '$', EUR: '€', GBP: '£' };
const QF = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 8 });
const RATE = new Intl.NumberFormat('he-IL', { minimumFractionDigits: 4, maximumFractionDigits: 4 });   // a daily move is often under one agora
const priceText = (p, c) => `${CUR_SIGN[c] || esc(c) + ' '}${NF2.format(p)}`;

/* "brk.b" → BRK-B, "ANLT.F1" (as on the Tel Aviv exchange site) → ANLT-F1.TA. null = not a symbol. */
function holdKey(s) {
  s = String(s || '').toUpperCase().replace(/[\s\u200e\u200f\u202a-\u202e]/g, '');
  s = s.replace(/^([A-Z]+)\.([AB])$/, '$1-$2').replace(/^([A-Z0-9]+)\.(F\d+)$/, '$1-$2.TA');
  return HOLD_KEY.test(s) ? s : null;
}

/* ---------- Value ---------- */
const usesHold = a => a.active !== false && !!INV_TYPES[a.type].stocks && !!a.hold?.length;
const anyHold = () => data.invest.accs.some(usesHold);
/* Value in shekels at the prices of `snap` (prices itself, or one month of prices.months). */
function holdValue(a, snap) {
  const fx = snap?.fx || {}, missing = [];
  const rows = a.hold.map(h => {
    const x = snap?.q?.[h.s], rate = x ? (x.c === 'ILS' ? 1 : fx[x.c]) : null;
    const v = x && x.p > 0 && rate > 0 ? h.q * x.p * rate : null;
    if (v === null) missing.push(h.s);
    return { h, x, v };
  });
  let cash = a.holdIls || 0;
  if (a.holdUsd) { if (fx.USD > 0) cash += a.holdUsd * fx.USD; else missing.push('USD'); }
  return { rows, cash, missing, v: r2(sum(rows.map(r => r.v)) + cash) };
}
/* The balance of this month is computed from the securities (typing over it would not last). */
const isAutoBal = (a, m) => usesHold(a) && a.hauto?.m === m;

/* Write the computed values as balances. The latest month is always updated. An earlier month gets its
   closing value only if it is empty or still holds a value written here, so typed balances are kept.
   Months before the last change of the securities are never touched: the quantities were different. */
function applyPrices() {
  if (!prices || syncState === 'error' || syncState === 'loading') return false;
  const list = [], autos = [];
  for (const a of data.invest.accs.filter(usesHold)) {
    for (const m of Object.keys(prices.months).filter(validMonth).sort()) {
      if (m > prices.month || m < (a.holdAt || prices.month)) continue;
      const res = holdValue(a, prices.months[m]);
      if (res.missing.length) continue;                       // a partial sum would look like a loss
      const cur = invCell(m, a.id)?.b, last = m === prices.month;
      if (!last && isNum(cur) && !(a.hauto?.m === m && a.hauto.v === cur)) continue;
      if (cur !== res.v) list.push([m, a.id, 'b', res.v]);
      if (last && (a.hauto?.m !== m || a.hauto.v !== res.v)) autos.push([a.id, { m, v: res.v }]);
    }
  }
  if (list.length) change({ t: 'inv', list }, { render: false });
  for (const [id, hauto] of autos) change({ t: 'accSet', id, patch: { hauto } }, { render: false });
  return list.length > 0;
}

/* ---------- Reading prices.json ---------- */
const repoFile = name => `${ghBase()}/contents/${[...cfg.path.split('/').slice(0, -1), name].map(encodeURIComponent).join('/')}`;
async function loadPrices() {
  const h = ghHeaders(); if (pricesEtag && prices) h['If-None-Match'] = pricesEtag;
  const r = await fetch(repoFile('prices.json') + '?t=' + Date.now(), { headers: h, cache: 'no-store' });
  if (r.status === 404) return false;
  if (r.status !== 304) {
    if (!r.ok) throw new Error(await errText(r));
    const tag = r.headers.get('ETag');
    let p = null; try { p = cleanPrices(JSON.parse(b64decode((await r.json()).content))); } catch (e) { }
    if (!p) return false;
    prices = p; pricesEtag = tag; localStorage.setItem(LS_PRICES, JSON.stringify(p));
    applyPrices(); softRender();
    return true;
  }
  if (applyPrices()) softRender();
  return true;
}
/* Quiet check: at start, when coming back to the app, and every few minutes. Unchanged = a free 304. */
async function pricesTick() {
  if (!cfg || priceRun || !anyHold()) return;
  try { await loadPrices(); } catch (e) { }
}

/* ---------- The "update prices" button ---------- */
async function flushPending() {                     // the job reads the securities from the file on GitHub
  const until = Date.now() + 40000;
  while (pending.length || busy) {
    if (Date.now() > until || (syncState === 'error' && !busy)) throw new Error(syncMsg || 'השינויים עוד לא נשמרו ב-GitHub');
    if (pending.length && !busy) { clearTimeout(pumpTimer); await pump(); } else await sleep(300);
  }
}
async function writeRequest(id) {
  const url = repoFile('prices-request.json');
  for (let i = 0; i < 5; i++) {
    const g = await fetch(url + '?t=' + Date.now(), { headers: ghHeaders(), cache: 'no-store' });
    if (!g.ok && g.status !== 404) throw new Error(await errText(g));
    const body = { message: 'בקשה לעדכון מחירים', content: b64encode(JSON.stringify({ id, at: new Date().toISOString() }) + '\n') };
    if (g.ok) body.sha = (await g.json()).sha;
    const r = await fetch(url, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, ghHeaders()), body: JSON.stringify(body) });
    if (r.ok) return;
    if (r.status !== 409 && r.status !== 422) throw new Error(await errText(r));
    await sleep(500 + Math.random() * 900);
  }
  throw new Error('התנגשות חוזרת עם מכשיר אחר');
}
/* What the last run really refreshed. A security that failed keeps its old price (with x.e), so it is named. */
function updateSummary() {
  const keys = [...new Set(data.invest.accs.filter(usesHold).flatMap(a => a.hold.map(h => h.s)))];
  const bad = keys.filter(k => !(prices.q[k]?.p > 0) || prices.q[k].e), n = keys.length - bad.length;
  if (!(prices.fx.USD > 0) || prices.fxErr?.includes('USD')) bad.push('שער הדולר');
  const ok = [n === 1 ? 'נייר אחד' : n ? `${n} ניירות` : '', bad.includes('שער הדולר') ? '' : 'שער הדולר'].filter(Boolean).join(' ו');
  return [ok && `✓ עודכנו ${ok}`, bad.length && `לא התקבל מחיר חדש: ${bad.join(', ')}`].filter(Boolean).join(' · ');
}
async function requestPrices() {
  if (priceRun) return;
  if (!cfg) {
    const go = await dialog('צריך חיבור ל-GitHub', '<p>המחירים מגיעים דרך ה-repository הפרטי, ולכן העדכון האוטומטי עובד רק כשהאפליקציה מחוברת אליו.</p>',
      [{ label: 'להגדרות הסנכרון', value: true }, { label: 'סגירה', value: false, cls: 'ghost' }]);
    if (go) location.hash = '#settings';
    return;
  }
  if (!anyHold()) { toast('קודם מוסיפים ניירות לחשבון'); return; }
  priceRun = true; paintPriceButtons();
  try {
    await flushPending();
    const id = uid(), before = prices?.req;
    await writeRequest(id);
    const until = Date.now() + 4 * 60000;
    let done = false;
    while (!done && Date.now() < until) {
      await sleep(4000);
      try { await loadPrices(); } catch (e) { if (!(e instanceof TypeError)) throw e; }   // a dropped connection: keep waiting
      done = !!prices && (prices.req === id || (!!prices.req && prices.req !== before));
    }
    if (!done) { toast('המחירים עוד לא הגיעו. הם ייכנסו לבד כשהעדכון יסתיים.'); return; }
    toast(updateSummary());
  } catch (e) {
    toast(e instanceof TypeError ? 'אין חיבור לאינטרנט' : 'העדכון נכשל: ' + e.message);
  } finally { priceRun = false; paintPriceButtons(); }
}
const PRICE_BTN = label => priceRun ? '⏳ מביא מחירים…' : '🔄 ' + label;
const priceBtnHtml = (label = 'עדכון מחירים') => `<button type="button" class="btn small" data-prices="${label}" ${priceRun ? 'disabled' : ''} title="המחירים ושער הדולר מתעדכנים לבד פעם ביום. הכפתור מעדכן עכשיו את שניהם (בערך חצי דקה)">${PRICE_BTN(label)}</button>`;
function paintPriceButtons() { $$('[data-prices]').forEach(b => { b.textContent = PRICE_BTN(b.dataset.prices); b.disabled = priceRun; }); }
document.addEventListener('click', e => { if (e.target.closest('[data-prices]')) requestPrices(); });

/* ---------- The securities on the investments page ---------- */
const dayText = iso => { const d = new Date(iso); return isNaN(d) ? '' : `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`; };
const timeText = iso => { const d = new Date(iso); return isNaN(d) ? '' : `${dayText(iso)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const isStale = x => !!x?.t && Date.now() - new Date(x.t) > 7 * 864e5;

function portfolioHtml() {
  const accs = sortedAccs().filter(usesHold);
  if (!accs.length) return '';
  const when = prices ? `עודכן ב-${timeText(prices.updated)}` : cfg ? 'עוד לא הגיעו מחירים' : 'העדכון האוטומטי דורש חיבור ל-GitHub (בהגדרות)';
  return `<div class="sechead"><h3 class="sec">📊 ניירות ערך <small class="muted">${when}</small></h3>
      <div class="fxbox"><span>💵 דולר</span> <b class="n">${prices?.fx.USD > 0 ? '₪' + RATE.format(prices.fx.USD) : '—'}</b></div>${priceBtnHtml('עדכון')}</div>
    ${accs.map(a => {
      const R = holdValue(a, prices);
      return `<section class="card hold" style="--c:${INV_TYPES[a.type].color}">
        <h3>${typeDot(a.type)}${esc(a.name)} <button type="button" class="btn ghost small" data-hold="${a.id}">✎ עריכת ניירות</button></h3>
        <div class="tablewrap"><table class="stat"><thead><tr><th>נייר</th><th class="n">כמות</th><th class="n">מחיר</th><th class="n">שווי</th><th class="n share">חלק</th></tr></thead><tbody>
        ${R.rows.map(({ h, x, v }) => `<tr><td><bdi>${esc(x?.n || h.s)}</bdi>${x?.n ? `<small class="muted d"><bdi>${esc(h.s)}${x.s && x.s !== h.s ? ' · ' + esc(x.s) : ''}</bdi></small>` : ''}</td>
          <td class="n"><span class="n">${QF.format(h.q)}</span></td>
          <td class="n">${x?.p > 0 ? `<span class="n">${priceText(x.p, x.c)}</span>${x.e || isStale(x) ? `<small class="d neg">מחיר מ-${dayText(x.t)}</small>` : ''}` : `<small class="neg">${x?.e ? PRICE_ERR[x.e] || 'המחיר לא התקבל' : 'ממתין לעדכון'}</small>`}</td>
          <td class="n">${moneyHtml(v, '—')}</td><td class="n share">${isNum(v) && !R.missing.length && R.v > 0 ? pct(v / R.v * 100) : ''}</td></tr>`).join('')}
        ${a.holdIls || a.holdUsd ? `<tr><td>מזומן ונכסים אחרים</td><td></td><td></td><td class="n">${moneyHtml(R.cash)}</td><td class="n share">${!R.missing.length && R.v > 0 ? pct(R.cash / R.v * 100) : ''}</td></tr>` : ''}
        </tbody><tfoot><tr><td colspan="3">סה״כ</td><td class="n">${R.missing.length ? '—' : moneyHtml(R.v)}</td><td class="share"></td></tr></tfoot></table></div>
        ${R.missing.length && prices ? '<p class="hint">חסר מחיר לפחות לנייר אחד, ולכן היתרה של החשבון לא מתעדכנת. אפשר לתקן את הסימול, או למחוק את הנייר ולרשום את השווי שלו ב״נכסים אחרים״.</p>' : ''}
      </section>`;
    }).join('')}`;
}
function bindPortfolio(el) { el.querySelectorAll('[data-hold]').forEach(b => b.onclick = () => openHoldings(b.dataset.hold)); }

/* ---------- Editor ---------- */
function openHoldings(id) {
  const acc = data.invest.accs.find(a => a.id === id); if (!acc) return;
  const blank = () => ({ s: '', q: '' });
  let rows = (acc.hold || []).map(h => ({ s: h.s, q: QF.format(h.q) }));
  if (!rows.length) rows = [blank(), blank(), blank()];
  let ils = cellText(acc.holdIls || null), usd = cellText(acc.holdUsd || null);
  const draw = focus => {
    const sh = openSheet(`<div class="head"><h3>📊 ניירות ערך: ${esc(acc.name)}</h3><button type="button" class="x" data-close aria-label="סגירה">✕</button></div>
      <p class="muted">רושמים כל נייר וכמה יחידות יש ממנו. המחיר מתעדכן לבד פעם ביום, והיתרה של החשבון מחושבת ממנו בשקלים. אחרי קנייה או מכירה מעדכנים כאן את הכמות.</p>
      <div class="hrow hhead"><span>סימול או מספר נייר</span><span>כמות</span><span></span></div>
      <div class="hlist">${rows.map((r, i) => { const x = prices?.q?.[holdKey(r.s)]; return `<div class="hrow" data-i="${i}">
        <input type="text" class="hs" list="holdList" value="${esc(r.s)}" maxlength="24" placeholder="VOO / 604611" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="סימול או מספר נייר">
        <input type="text" class="hq" inputmode="decimal" value="${esc(r.q)}" placeholder="0" aria-label="כמות">
        <button type="button" class="x" data-del="${i}" aria-label="הסרת הנייר">✕</button>
        ${x ? `<small class="${x.p > 0 ? 'muted' : 'neg'}">${x.p > 0 ? `<bdi>${esc(x.n)}</bdi> · <span class="n">${priceText(x.p, x.c)}</span>` : PRICE_ERR[x.e] || 'המחיר לא התקבל'}</small>` : ''}</div>`; }).join('')}</div>
      <datalist id="holdList">${HOLD_EXAMPLES.map(([s, n]) => `<option value="${s}">${esc(n)}</option>`).join('')}</datalist>
      <button type="button" class="btn ghost small" id="hAdd">+ נייר</button>
      <label>מזומן ונכסים אחרים בחשבון (לא חובה)</label>
      <div class="row three"><div class="unit"><input type="text" inputmode="decimal" id="hIls" value="${ils}" placeholder="0" aria-label="בשקלים"><span>₪</span></div>
        <div class="unit"><input type="text" inputmode="decimal" id="hUsd" value="${usd}" placeholder="0" aria-label="בדולרים"><span>$</span></div></div>
      <p class="hint">כאן רושמים גם קרנות נאמנות ישראליות: אין להן מחיר אוטומטי, ולכן מזינים את השווי שלהן ביד.</p>
      <details class="hhelp"><summary>איך מוצאים את הסימול?</summary>
        <ul><li><b>נייר ישראלי:</b> מספר הנייר שמופיע אצל הברוקר או הבנק (למשל 604611 ללאומי), או הסימול עם <bdi dir="ltr">.TA</bdi> בסוף.</li>
          <li><b>ארה״ב:</b> הסימול הרגיל, למשל VOO או AAPL.</li>
          <li><b>לונדון:</b> הסימול עם <bdi dir="ltr">.L</bdi> בסוף, למשל <bdi>CSPX.L</bdi>. <b>קריפטו:</b> BTC-USD.</li>
          <li>אפשר לחפש לפי שם ב-<a href="https://finance.yahoo.com/lookup/" target="_blank" rel="noopener">Yahoo Finance</a>. אחרי העדכון הראשון מופיע כאן שם הנייר, וכדאי לוודא שזה הנייר הנכון.</li></ul></details>
      <p class="hint">🔒 ל-Yahoo Finance נשלחים רק הסימולים. הכמויות והשווי נשארים ב-repository הפרטי. המחיר הוא מחיר העסקה האחרונה, לא בזמן אמת.</p>
      <p class="hint">קניתם ניירות בכסף חדש? רשמו אותו גם כהפקדה בדו״ח, אחרת הוא ייספר כרווח.</p>
      <div class="sheet-actions"><button type="button" class="btn ghost" data-close>ביטול</button><button type="button" class="btn" id="hSave">שמירה</button></div>`);
    const read = () => {
      sh.querySelectorAll('.hlist .hrow').forEach(d => { rows[+d.dataset.i] = { s: d.querySelector('.hs').value, q: d.querySelector('.hq').value }; });
      ils = $('#hIls').value; usd = $('#hUsd').value;
    };
    $('#hAdd').onclick = () => { read(); rows.push(blank()); draw(rows.length - 1); };
    sh.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { read(); rows.splice(+b.dataset.del, 1); if (!rows.length) rows = [blank()]; draw(); });
    $('#hSave').onclick = () => {
      read();
      const hold = [], seen = new Set(); let msg = '';
      const bad = (el, t) => { el.classList.add('bad'); msg ||= t; };
      sh.querySelectorAll('.hlist .hrow').forEach(d => {
        const sEl = d.querySelector('.hs'), qEl = d.querySelector('.hq');
        sEl.classList.remove('bad'); qEl.classList.remove('bad');
        if (!sEl.value.trim() && !qEl.value.trim()) return;
        const s = holdKey(sEl.value), q = parseRaw(qEl.value);
        if (!s) bad(sEl, 'הסימול צריך להיות באותיות לועזיות או מספר נייר');
        else if (seen.has(s)) bad(sEl, `הנייר ${s} מופיע פעמיים`);
        if (!isNum(q) || q === 0) bad(qEl, 'חסרה כמות תקינה');
        if (s) seen.add(s);
        hold.push({ s, q });
      });
      const cash = [['#hIls', parseNum(ils)], ['#hUsd', parseNum(usd)]];
      for (const [k, v] of cash) { $(k).classList.remove('bad'); if (Number.isNaN(v)) bad($(k), 'יש ערך לא תקין'); }
      if (msg) { toast(msg); return; }
      const patch = hold.length ? { hold, holdIls: cash[0][1], holdUsd: cash[1][1], holdAt: curMonth() }
        : { hold: null, holdIls: null, holdUsd: null, holdAt: null, hauto: null };
      const same = k => JSON.stringify(acc[k] ?? null) === JSON.stringify(patch[k] ?? null);
      closeSheet();
      if (['hold', 'holdIls', 'holdUsd'].every(same)) { toast('לא היה שינוי'); return; }
      change({ t: 'accSet', id: acc.id, patch });
      if (!hold.length) { toast('הניירות הוסרו. היתרה האחרונה נשארה.'); return; }
      if (applyPrices()) softRender();
      if (!cfg) { toast('נשמר. המחירים יתעדכנו אחרי חיבור ל-GitHub'); return; }
      if (hold.some(h => !prices?.q?.[h.s]) || (patch.holdUsd && !(prices?.fx?.USD > 0))) { toast('נשמר. מביא מחירים…'); requestPrices(); }
      else toast('נשמר');
    };
    const inp = sh.querySelectorAll('.hs')[focus ?? 0]; inp && (focus !== undefined || !inp.value) && inp.focus();
  };
  draw();
}
