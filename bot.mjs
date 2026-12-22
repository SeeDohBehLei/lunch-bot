// Lunch Spinner Telegram bot — long polling, no dependencies (Node 18+)
// Env: BOT_TOKEN, SHEET_CSV_URL, ALLOWED_IDS (comma-separated user/group IDs; blank = anyone),
//      RUN_MINUTES (stop after N minutes; 0 = run forever)
// Sheet columns: A Name | B Area | C Cuisine | D Weight | E Active | F Maps

const TOKEN = process.env.BOT_TOKEN;
const SHEET_CSV_URL = process.env.SHEET_CSV_URL;
const ALLOWED = (process.env.ALLOWED_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const RUN_MINUTES = Number(process.env.RUN_MINUTES || 0);
const AVOID_LAST = 3;

if (!TOKEN || !SHEET_CSV_URL) {
  console.error('Missing BOT_TOKEN or SHEET_CSV_URL');
  process.exit(1);
}

const API = `https://api.telegram.org/bot${TOKEN}`;
const BTN = { SPIN: '🎰 Spin', CUISINE: '🍜 By Cuisine', AREA: '📍 By Area', LIST: '📋 All Places' };
const MENU = {
  keyboard: [[{ text: BTN.SPIN }], [{ text: BTN.CUISINE }, { text: BTN.AREA }], [{ text: BTN.LIST }]],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'Hungry? Tap Spin 🎰',
};

const recent = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- Telegram ----------
// Retries network blips (ECONNRESET etc.) up to 5 times
async function tg(method, payload = {}, tries = 5) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(`${API}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!json.ok && method !== 'getUpdates') console.error(method, json.description);
      return json;
    } catch (err) {
      console.error(`${method} network error (try ${i}/${tries}):`, err.cause?.code || err.message);
      if (i >= tries) return { ok: false, description: err.message };
      await sleep(2000 * i);
    }
  }
}
const send = (chat_id, text, extra = {}) => tg('sendMessage', { chat_id, text, ...extra });

// ---------- Sheet ----------
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Columns are matched by HEADER NAME (any order, any missing, extra columns ignored).
// Order matters: maps is checked before area so "Google Maps" never becomes area.
const COLS = {
  maps:    /map|link|url/i,
  name:    /name|restaurant|place|shop|kedai|nama|店/i,
  area:    /area|location|kawasan|where|地区/i,
  cuisine: /cuisine|type|food|category|makanan|菜/i,
  weight:  /weight|chance/i,
  active:  /active|enable|show|on$/i,
};
const OFF = new Set(['FALSE', 'NO', 'N', '0', 'OFF', 'X', '✗', '❌']);

async function getPlaces() {
  const sep = SHEET_CSV_URL.includes('?') ? '&' : '?';
  const res = await fetch(`${SHEET_CSV_URL}${sep}_=${Date.now()}`, { redirect: 'follow' }); // bust cache
  const body = await res.text();
  if (!res.ok || /^\s*<(!doctype|html)/i.test(body)) {
    throw new Error(`Can't read the sheet (HTTP ${res.status}). Is it still published as CSV?`);
  }

  // Trim cells, drop fully empty rows (deleted/cleared rows are fine)
  const rows = parseCsv(body).map(r => r.map(c => c.trim())).filter(r => r.some(Boolean));
  if (!rows.length) return [];

  // Find the header row (first row with a "name"-like cell); map columns by header text
  const hIdx = rows.findIndex(r => r.some(c => COLS.name.test(c)));
  const col = {};
  if (hIdx >= 0) {
    rows[hIdx].forEach((h, i) => {
      if (!h) return;
      const key = Object.keys(COLS).find(k => col[k] === undefined && COLS[k].test(h));
      if (key) col[key] = i;
    });
  } else {
    Object.assign(col, { name: 0, area: 1, cuisine: 2, weight: 3, active: 4, maps: 5 }); // no header: old layout
  }
  const data = hIdx >= 0 ? rows.slice(hIdx + 1) : rows;
  const get = (r, k) => (col[k] === undefined ? '' : r[col[k]] || '');

  const places = data
    .filter(r => get(r, 'name') && !OFF.has(get(r, 'active').toUpperCase()))
    .map(r => {
      const w = parseFloat(get(r, 'weight'));
      return {
        name: get(r, 'name'),
        area: get(r, 'area'),
        cuisine: get(r, 'cuisine'),
        weight: Number.isFinite(w) && w >= 0 ? w : 1,
        maps: get(r, 'maps'),
      };
    });
  // If every weight is 0, treat all as equal
  if (places.length && places.every(p => p.weight === 0)) places.forEach(p => (p.weight = 1));
  return places.filter(p => p.weight > 0);
}

// Escape for parse_mode HTML (names with _ * [ & < > no longer break messages)
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Telegram callback_data max is 64 BYTES (Chinese/emoji take 3-4 bytes each)
function cbData(str) {
  const enc = new TextEncoder();
  while (enc.encode(str).length > 64) str = str.slice(0, -1);
  return str;
}

// Accept "maps.app.goo.gl/xx" or full URLs; return null if unusable
function fixUrl(u) {
  if (!u) return null;
  u = u.trim().split(/\s+/).find(t => /^(https?:\/\/)?[\w-]+(\.[\w-]+)+/.test(t)) || '';
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try { return new URL(u).href; } catch { return null; }
}

function weightedPick(arr) {
  const total = arr.reduce((s, p) => s + p.weight, 0);
  let r = Math.random() * total;
  for (const p of arr) if ((r -= p.weight) <= 0) return p;
  return arr[arr.length - 1];
}

// ---------- Actions ----------
async function spin(chatId, filter) {
  let places = await getPlaces();
  if (filter) {
    const v = filter.value.toLowerCase();
    places = places.filter(p => (p[filter.field] || '').toLowerCase().startsWith(v));
  }
  if (!places.length) return send(chatId, 'Nothing matches 🤷', { reply_markup: MENU });

  const fresh = places.filter(p => !recent.includes(p.name));
  const pool = fresh.length ? fresh : places;

  const m = await send(chatId, '🎰 Spinning…');
  if (!m.ok) return;
  const msgId = m.result.message_id;
  for (let i = 0; i < 5; i++) {
    const r = pool[Math.floor(Math.random() * pool.length)];
    await tg('editMessageText', { chat_id: chatId, message_id: msgId, text: `🎰 ${r.name}…` });
    await sleep(300 + i * 120);
  }

  const pick = weightedPick(pool);
  recent.unshift(pick.name);
  recent.length = Math.min(recent.length, AVOID_LAST);

  const text = [`🎉 <b>${esc(pick.name)}</b>`, pick.cuisine && `🍜 ${esc(pick.cuisine)}`, pick.area && `📍 ${esc(pick.area)}`]
    .filter(Boolean).join('\n');
  const again = filter ? cbData(`s|${filter.field}|${filter.value}`) : 's';
  const kb = { inline_keyboard: [[{ text: '🎰 Spin again', callback_data: again }]] };
  const url = fixUrl(pick.maps);
  if (url) kb.inline_keyboard.unshift([{ text: '🗺 Open Maps', url }]);

  const res = await tg('editMessageText', { chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: kb });
  if (!res.ok) {
    // Fallback: plain text, no Maps button — the result always shows
    await tg('editMessageText', {
      chat_id: chatId, message_id: msgId,
      text: `🎉 ${pick.name}` + (url ? `\n🗺 ${url}` : ''),
      reply_markup: { inline_keyboard: [[{ text: '🎰 Spin again', callback_data: again }]] },
    });
  }
}

async function pickFilter(chatId, field) {
  const values = [...new Set((await getPlaces()).map(p => p[field]).filter(Boolean))].sort();
  if (!values.length) return send(chatId, `No ${field} set in the sheet yet.`, { reply_markup: MENU });
  const btns = values.map(v => ({ text: v, callback_data: cbData(`s|${field}|${v}`) }));
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([{ text: '🎲 Anything', callback_data: 's' }]);
  await send(chatId, field === 'cuisine' ? '🍜 What are you craving?' : '📍 Where are you?', {
    reply_markup: { inline_keyboard: rows },
  });
}

async function list(chatId) {
  const places = await getPlaces();
  if (!places.length) return send(chatId, 'No places yet. Add rows to the sheet.', { reply_markup: MENU });
  const text = places.map(p => {
    const meta = [p.cuisine, p.area].filter(Boolean).join(' · ');
    return `• ${p.name}${meta ? ' — ' + meta : ''}`;
  }).join('\n');
  await send(chatId, `📋 ${places.length} places\n\n${text}`, { reply_markup: MENU });
}

// ---------- Router ----------
async function handle(u) {
  const chatId = (u.message || u.callback_query?.message)?.chat.id;
  try {
    await route(u);
  } catch (err) {
    console.error('handle error:', err);
    if (chatId) await send(chatId, `⚠️ ${err.message}`);
  }
}

async function route(u) {
  const cb = u.callback_query;
  const msg = u.message || cb?.message;
  if (!msg) return;
  const from = u.message ? u.message.from : cb.from;
  const chatId = msg.chat.id;
  const text = (u.message?.text || '').trim();
  const cmd = text.split('@')[0].toLowerCase();

  if (cmd === '/id') return send(chatId, `Chat ID: ${chatId}\nYour user ID: ${from.id}`);
  if (ALLOWED.length && !ALLOWED.includes(String(from.id)) && !ALLOWED.includes(String(chatId))) return;

  if (cb) {
    await tg('answerCallbackQuery', { callback_query_id: cb.id });
    const [action, field, value] = cb.data.split('|');
    if (action === 's') await spin(chatId, field ? { field, value } : null);
    return;
  }

  switch (text) {
    case BTN.SPIN: return spin(chatId, null);
    case BTN.CUISINE: return pickFilter(chatId, 'cuisine');
    case BTN.AREA: return pickFilter(chatId, 'area');
    case BTN.LIST: return list(chatId);
  }
  if (msg.chat.type === 'private' || cmd === '/start' || cmd === '/lunch') {
    await send(chatId, '🍽 *Lunch Spinner*\nCan\'t decide? Tap a button below.', {
      parse_mode: 'Markdown', reply_markup: MENU,
    });
  }
}

// ---------- Main loop ----------
async function main() {
  await tg('deleteWebhook', { drop_pending_updates: true }); // polling needs no webhook
  await tg('setMyCommands', { commands: [
    { command: 'lunch', description: 'Show the lunch menu' },
    { command: 'id', description: 'Show chat ID' },
  ]});

  const stopAt = RUN_MINUTES > 0 ? Date.now() + RUN_MINUTES * 60_000 : Infinity;
  let offset = 0;
  console.log(`Bot running${RUN_MINUTES ? ` for ${RUN_MINUTES} min` : ''}…`);

  while (Date.now() < stopAt) {
    try {
      const res = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
      if (!res.ok) { console.error('getUpdates:', res.description); await sleep(5000); continue; }
      for (const u of res.result) {
        offset = u.update_id + 1;
        handle(u).catch(err => console.error('handle error:', err));
      }
    } catch (err) {
      console.error('poll error:', err.message);
      await sleep(5000);
    }
  }
  console.log('Time window over, exiting.');
}

main();
