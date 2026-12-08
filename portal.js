// Multi-company Daily Report Portal - the web app (API + static files).
// Used by server.js (run on your own PC/server) and netlify/functions/api.js (Netlify).
// Flow: Company -> Department -> Report
// Roles:
//   super_admin   - manages everything (companies, departments, forms, users). Does not submit reports.
//   director      - views every report in the software. Submits own report.
//   asst_director - same as director.
//   management    - C-D & Management (CEO, Manager, Executives of ONE company): views every report of their own company.
//   hr            - views all reports of their company, EXCEPT director / asst director / management reports.
//   team_lead     - views their own department's reports (not leadership's).
//   employee      - submits and views own reports.

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { openDb, nowUtc, isUniqueError } = require('./db');
const { sendReportPdf, sendReportsPdf, fmtDate } = require('./pdf');

const ROLES = ['super_admin', 'director', 'asst_director', 'management', 'hr', 'team_lead', 'employee'];
const LEADERSHIP = ['director', 'asst_director']; // see every company
const HIDDEN_FROM_STAFF = ['director', 'asst_director', 'management']; // reports HR / team leads can't see
const FIELD_TYPES = ['section', 'text', 'textarea', 'number', 'date', 'time', 'select', 'checkboxes', 'yesno', 'rating'];
const SESSION_DAYS = 14;
// "today" is the date in this time zone (Netlify's servers run on UTC)
const TIME_ZONE = process.env.APP_TIMEZONE || 'Asia/Karachi';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

let db; // set by the first request (see ensureDb)

// ---------- helpers ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(pw, salt, 64);
  const known = Buffer.from(hash, 'hex');
  return known.length === test.length && crypto.timingSafeEqual(known, test);
}
const localDate = (d = new Date()) => dayFormat.format(d); // YYYY-MM-DD
function shiftDate(iso, n) { // pure calendar arithmetic, no time zones involved
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isSetupDone = async () => !!(await db.get("SELECT 1 AS ok FROM users WHERE role = 'super_admin' LIMIT 1"));
function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
const isHttps = (req) => process.env.COOKIE_SECURE === '1' || req.headers['x-forwarded-proto'] === 'https';
async function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', [token, userId, Date.now() + SESSION_DAYS * 864e5]);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`);
}
const deptRow = (d) => (d ? { ...d, fields: JSON.parse(d.fields || '[]') } : null);
const getDept = async (id) => deptRow(await db.get('SELECT d.*, c.name AS company_name FROM departments d JOIN companies c ON c.id = d.company_id WHERE d.id = ?', [Number(id)]));

// users with their company / department names in one query
const USER_SELECT = `SELECT u.*, c.name AS company_name, d.name AS department_name
  FROM users u LEFT JOIN companies c ON c.id = u.company_id LEFT JOIN departments d ON d.id = u.department_id`;
function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, name: u.name, email: u.email, role: u.role, active: !!u.active,
    company_id: u.company_id, company_name: u.company_name || null,
    department_id: u.department_id, department_name: u.department_name || null,
  };
}
const getUser = async (id) => publicUser(await db.get(`${USER_SELECT} WHERE u.id = ?`, [Number(id)]));

// ---------- permissions ----------
const seesAll = (u) => ['super_admin', ...LEADERSHIP].includes(u.role);
function canViewCompany(u, companyId) {
  return seesAll(u) || (['management', 'hr', 'team_lead'].includes(u.role) && u.company_id === Number(companyId));
}
function canViewDept(u, dept) {
  if (seesAll(u)) return true;
  if (u.role === 'management' || u.role === 'hr') return dept.company_id === u.company_id;
  if (u.role === 'team_lead') return dept.id === u.department_id;
  return false;
}
// SQL condition: which people's reports/records can this viewer see?
// ua = alias of the author (users), da = alias of the department the record belongs to.
function visClause(u, ua = 'u', da = 'd') {
  if (seesAll(u)) return { sql: '1=1', args: [] };
  const own = `${ua}.id = ?`;
  const notLeadership = `${ua}.role NOT IN (${HIDDEN_FROM_STAFF.map((r) => `'${r}'`).join(',')})`;
  if (u.role === 'management') return { sql: `(${da}.company_id = ? OR ${own})`, args: [u.company_id, u.id] };
  if (u.role === 'hr') return { sql: `((${da}.company_id = ? AND ${notLeadership}) OR ${own})`, args: [u.company_id, u.id] };
  if (u.role === 'team_lead') return { sql: `((${da}.id = ? AND ${notLeadership}) OR ${own})`, args: [u.department_id, u.id] };
  return { sql: own, args: [u.id] };
}
function bad(res, msg, code = 400) { return res.status(code).json({ error: msg }); }

function cleanFields(fields) {
  if (!Array.isArray(fields)) throw new Error('Fields must be a list');
  const seen = new Set();
  return fields.map((f) => {
    const label = String(f.label || '').trim();
    if (!label) throw new Error('Every question needs a label');
    if (!FIELD_TYPES.includes(f.type)) throw new Error(`Unknown field type: ${f.type}`);
    let id = String(f.id || '').trim() || 'f_' + crypto.randomBytes(4).toString('hex');
    if (seen.has(id)) id = 'f_' + crypto.randomBytes(4).toString('hex');
    seen.add(id);
    const out = { id, label, type: f.type, required: !!f.required, help: String(f.help || '').trim() };
    if ((f.type === 'text' || f.type === 'textarea') && f.mention) out.mention = true; // every line must @mention who it's pending on
    if (f.type === 'select' || f.type === 'checkboxes') {
      out.options = (Array.isArray(f.options) ? f.options : String(f.options || '').split('\n')).map((o) => String(o).trim()).filter(Boolean);
      if (!out.options.length) throw new Error(`"${label}" needs at least one option`);
    }
    return out;
  });
}
function cleanReportData(fields, data) {
  const out = {};
  let answered = 0;
  for (const f of fields) {
    if (f.type === 'section') continue; // headings hold no answer
    let v = data ? data[f.id] : undefined;
    if (f.type === 'checkboxes') {
      v = Array.isArray(v) ? v.filter((x) => f.options.includes(x)) : [];
      if (f.required && !v.length) throw new Error(`"${f.label}" is required`);
    } else if (f.type === 'yesno') {
      v = v === 'yes' || v === 'no' ? v : '';
      if (f.required && !v) throw new Error(`"${f.label}" is required`);
    } else {
      v = v === undefined || v === null ? '' : String(v).trim();
      if (f.required && v === '') throw new Error(`"${f.label}" is required`);
      if (v !== '' && f.type === 'number' && isNaN(Number(v))) throw new Error(`"${f.label}" must be a number`);
      if (v !== '' && f.type === 'select' && !f.options.includes(v)) throw new Error(`"${f.label}" has an invalid choice`);
      if (v !== '' && f.type === 'rating' && !['1', '2', '3', '4', '5'].includes(v)) throw new Error(`"${f.label}" must be 1-5`);
    }
    out[f.id] = v;
    if (Array.isArray(v) ? v.length : v !== '') answered++;
  }
  if (!answered) throw new Error('Please fill in at least one answer before submitting');
  return out;
}
const REPORT_SELECT = `SELECT r.*, u.name AS user_name, u.role AS user_role, d.name AS department_name, d.company_id, c.name AS company_name
  FROM reports r JOIN users u ON u.id = r.user_id JOIN departments d ON d.id = r.department_id JOIN companies c ON c.id = d.company_id`;
function reportOut(r) {
  return {
    id: r.id, user_id: r.user_id, user_name: r.user_name, user_role: r.user_role,
    company_id: r.company_id, company_name: r.company_name,
    department_id: r.department_id, department_name: r.department_name, report_date: r.report_date,
    data: JSON.parse(r.data), fields: JSON.parse(r.fields_snapshot), created_at: r.created_at, updated_at: r.updated_at,
  };
}
// Per-department counts (people / submitted on a date / all reports), counting only what the viewer can see.
// Three grouped queries instead of a few per department - much faster with an online database.
async function deptCounts(viewer, date) {
  const v = visClause(viewer);
  const toMap = (rows) => new Map(rows.map((x) => [x.department_id, Number(x.n)]));
  const [members, submitted, total] = await Promise.all([
    db.all(`SELECT u.department_id, COUNT(*) AS n FROM users u JOIN departments d ON d.id = u.department_id
      WHERE u.active = 1 AND ${v.sql} GROUP BY u.department_id`, v.args),
    db.all(`SELECT r.department_id, COUNT(*) AS n FROM reports r JOIN users u ON u.id = r.user_id JOIN departments d ON d.id = r.department_id
      WHERE r.report_date = ? AND u.active = 1 AND ${v.sql} GROUP BY r.department_id`, [date, ...v.args]),
    db.all(`SELECT r.department_id, COUNT(*) AS n FROM reports r JOIN users u ON u.id = r.user_id JOIN departments d ON d.id = r.department_id
      WHERE ${v.sql} GROUP BY r.department_id`, v.args),
  ]);
  const m = toMap(members), s = toMap(submitted), t = toMap(total);
  return (id) => ({ members: m.get(id) || 0, submitted: s.get(id) || 0, total_reports: t.get(id) || 0 });
}

// ---------- @mentions: "pending on" a specific person ----------
// Stored in report answers as  @[Full Name](userId)  ; people type "@Full Name" and the server resolves it.
const MENTION_TOKEN_RE = /@\[([^\]\n]{1,80})\]\((\d+)\)/g;
const EMPTY_ANSWER_RE = /^(none|no|nil|n\/?a|-+|nothing|na|no blockers?|nothing pending)\.?$/i;
const PENDING_DAYS = 14;
function statusRank(s) {
  if (/off track|blocked|behind/i.test(s)) return 0;
  if (/attention/i.test(s)) return 1;
  if (/no status/i.test(s)) return 3;
  return 2;
}
function answerText(v) { return (Array.isArray(v) ? v.join(', ') : String(v ?? '')).trim(); }
const mentionIds = (text) => [...String(text).matchAll(MENTION_TOKEN_RE)].map((m) => Number(m[2]));
const plainMentions = (text) => String(text ?? '').replace(MENTION_TOKEN_RE, '@$1');

// people this user may @mention: everyone active in their company, plus Directors / Asst. Directors / Super Admins.
// Super Admin, Directors and Asst. Directors can mention anyone.
async function mentionable(u) {
  const all = await db.all(`SELECT u.id, u.name, u.role, u.company_id, d.name AS department_name, c.name AS company_name
    FROM users u LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN companies c ON c.id = u.company_id
    WHERE u.active = 1 ORDER BY u.name`);
  if (seesAll(u)) return all;
  return all.filter((p) => p.company_id === u.company_id || ['super_admin', 'director', 'asst_director'].includes(p.role));
}
// Turn "@Full Name" into tokens. Returns { text, unknown: [names typed that match nobody] }.
function resolveMentions(text, people) {
  const sorted = [...people].sort((a, b) => b.name.length - a.name.length); // longest name first
  const unknown = [];
  const out = String(text).replace(/@(?!\[)([^\n@]{0,80})/g, (whole, after) => {
    const p = sorted.find((x) => after.toLowerCase().startsWith(x.name.toLowerCase())
      && !/[\p{L}\p{N}]/u.test(after.charAt(x.name.length)));
    if (!p) {
      const guess = (after.match(/^[\p{L}.'-]+(?: [\p{L}.'-]+)?/u) || [''])[0];
      if (guess) unknown.push(guess);
      return whole;
    }
    return `@[${p.name}](${p.id})${after.slice(p.name.length)}`;
  });
  return { text: out, unknown };
}
// Apply mentions to a cleaned report; enforce "must mention" questions line by line.
function applyMentions(fields, clean, people) {
  const allowed = new Set(people.map((p) => p.id));
  for (const f of fields) {
    if (!['text', 'textarea'].includes(f.type) || !clean[f.id]) continue;
    const { text, unknown } = resolveMentions(clean[f.id], people);
    if (unknown.length) throw new Error(`"${f.label}": couldn't find @${unknown[0]}. Type @ and pick the person from the list.`);
    if (mentionIds(text).some((id) => !allowed.has(id))) throw new Error(`"${f.label}" mentions someone you can't mention`);
    if (f.mention) {
      const missing = text.split('\n').map((l) => l.trim()).filter((l) => l && !EMPTY_ANSWER_RE.test(l) && !mentionIds(l).length);
      if (missing.length) throw new Error(`"${f.label}": every line must @mention who it's pending on. Missing on: "${missing[0].slice(0, 60)}"`);
    }
    clean[f.id] = text;
  }
  return clean;
}

// "Pending on me": everything where someone @mentioned me (last 14 days), plus my own missing report today
async function pendingOnMe(u) {
  const today = localDate();
  const items = [];
  const done = new Set((await db.all('SELECT report_id, field_id FROM pending_done WHERE user_id = ?', [u.id])).map((r) => `${r.report_id}|${r.field_id}`));

  if (u.role !== 'super_admin' && u.department_id && !(await db.get('SELECT 1 AS ok FROM reports WHERE user_id = ? AND report_date = ?', [u.id, today]))) {
    items.push({ kind: 'report', key: 'report-today', date: today });
  }

  const v = visClause(u);
  const from = shiftDate(today, -(PENDING_DAYS - 1));
  const reps = (await db.all(`${REPORT_SELECT} WHERE r.report_date BETWEEN ? AND ? AND u.active = 1 AND r.data LIKE ?
    ORDER BY r.report_date DESC, r.updated_at DESC LIMIT 500`, [from, today, `%](${u.id})%`])).map(reportOut);
  const visibleIds = new Set(reps.length ? (await db.all(`SELECT r.id FROM reports r JOIN users u ON u.id = r.user_id JOIN departments d ON d.id = r.department_id
    WHERE r.id IN (${reps.map(() => '?').join(',')}) AND ${v.sql}`, [...reps.map((r) => r.id), ...v.args])).map((x) => x.id) : []);
  for (const r of reps) {
    for (const f of r.fields) {
      if (!['text', 'textarea'].includes(f.type) || done.has(`${r.id}|${f.id}`)) continue;
      // only the lines that mention me, so nothing else from a report I can't open is shown
      const lines = answerText(r.data[f.id]).split('\n').filter((l) => mentionIds(l).includes(u.id));
      if (!lines.length) continue;
      items.push({
        kind: r.user_id === u.id ? 'self' : 'mention', key: `${r.id}|${f.id}`, report_id: r.id, field_id: f.id, field: f.label,
        text: lines.join('\n'), from: r.user_name, from_role: r.user_role, dept: r.department_name, company: r.company_name,
        date: r.report_date, can_open: r.user_id === u.id || visibleIds.has(r.id),
      });
    }
  }
  const order = { report: 0, mention: 1, self: 2 };
  items.sort((a, b) => order[a.kind] - order[b.kind] || (b.date || '').localeCompare(a.date || ''));
  return { count: items.length, items: items.slice(0, 50), more: Math.max(0, items.length - 50) };
}

// --- reports (viewing) ---
async function queryReports(user, q) {
  const where = []; const args = [];
  if (q.company_id) { where.push('d.company_id = ?'); args.push(Number(q.company_id)); }
  if (q.department_id) { where.push('r.department_id = ?'); args.push(Number(q.department_id)); }
  if (q.user_id) { where.push('r.user_id = ?'); args.push(Number(q.user_id)); }
  if (q.from) { where.push('r.report_date >= ?'); args.push(String(q.from)); }
  if (q.to) { where.push('r.report_date <= ?'); args.push(String(q.to)); }
  const v = visClause(user); where.push(v.sql); args.push(...v.args);
  return (await db.all(`${REPORT_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.report_date DESC, u.name LIMIT 2000`, args)).map(reportOut);
}
function pdfRange(q) {
  const from = DATE_RE.test(q.from || '') ? q.from : localDate();
  const to = DATE_RE.test(q.to || '') ? q.to : from;
  return { from, to, label: from === to ? fmtDate(from) : `${fmtDate(from)} to ${fmtDate(to)}` };
}
const byDateDeptName = (a, b) => b.report_date.localeCompare(a.report_date) || a.department_name.localeCompare(b.department_name) || a.user_name.localeCompare(b.user_name);
// Returns {role, company_id, department_id} or throws
async function placement(b, existing = {}) {
  const role = b.role || existing.role;
  if (!ROLES.includes(role)) throw new Error('Choose a valid role');
  if (role === 'super_admin') return { role, company_id: null, department_id: null };
  const deptId = Number(b.department_id !== undefined ? b.department_id : existing.department_id);
  const d = deptId ? await db.get('SELECT * FROM departments WHERE id = ?', [deptId]) : null;
  if (!d) throw new Error('Choose a department — everyone except Super Admin submits a daily report in a department');
  return { role, company_id: d.company_id, department_id: d.id };
}

// =====================================================================
function createApp({ serveStatic = true } = {}) {
  const app = express();
  // let route handlers be async: errors go to the error handler instead of crashing
  for (const m of ['get', 'post', 'put', 'delete', 'use']) {
    const orig = app[m].bind(app);
    app[m] = (...args) => (m === 'get' && args.length === 1 ? orig(...args) : orig(...args.map((h) => (typeof h === 'function' && h.length < 4
      ? (req, res, next) => { try { const p = h(req, res, next); if (p && p.catch) p.catch(next); } catch (e) { next(e); } }
      : h))));
  }
  // Netlify sends function calls as /.netlify/functions/api/... ; the app expects /api/...
  app.use((req, res, next) => {
    if (req.url.startsWith('/.netlify/functions/api')) req.url = '/api' + req.url.slice('/.netlify/functions/api'.length);
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.use(async (req, res, next) => { db = await openDb(); next(); });

  // who is logged in (one query: session + user + names)
  app.use(async (req, res, next) => {
    const token = parseCookies(req.headers.cookie).sid;
    if (token) {
      const s = await db.get(`SELECT s.expires_at, s.user_id, u.*, c.name AS company_name, d.name AS department_name
        FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN companies c ON c.id = u.company_id LEFT JOIN departments d ON d.id = u.department_id
        WHERE s.token = ?`, [token]);
      if (s && Number(s.expires_at) > Date.now() && s.active) { req.user = publicUser(s); req.sid = token; }
      else if (s) await db.run('DELETE FROM sessions WHERE token = ?', [token]);
    }
    next();
  });
  const auth = (req, res, next) => (req.user ? next() : bad(res, 'Please log in', 401));
  const superOnly = (req, res, next) => (req.user && req.user.role === 'super_admin' ? next() : bad(res, 'Super Admin only', 403));

  // --- setup & auth ---
  app.get('/api/state', async (req, res) => res.json({ setupDone: await isSetupDone(), user: req.user || null, today: localDate() }));

  app.post('/api/setup', async (req, res) => {
    if (await isSetupDone()) return bad(res, 'Setup already completed', 409);
    const { name, email, password } = req.body || {};
    if (!name || !email || !password) return bad(res, 'All fields are required');
    if (String(password).length < 8) return bad(res, 'Password must be at least 8 characters');
    const r = await db.get("INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'super_admin', ?) RETURNING id",
      [String(name).trim(), String(email).trim(), hashPassword(password), nowUtc()]);
    await createSession(req, res, r.id);
    res.json({ ok: true });
  });

  const loginAttempts = new Map();
  app.post('/api/login', async (req, res) => {
    const { email, password } = req.body || {};
    const key = String(email || '').toLowerCase();
    const att = loginAttempts.get(key) || { n: 0, t: 0 };
    if (att.n >= 5 && Date.now() - att.t < 5 * 60e3) return bad(res, 'Too many attempts. Try again in a few minutes.', 429);
    const u = await db.get(`${USER_SELECT} WHERE lower(u.email) = lower(?)`, [String(email || '').trim()]);
    if (!u || !u.active || !verifyPassword(String(password || ''), u.password_hash)) {
      loginAttempts.set(key, { n: att.n + 1, t: Date.now() });
      return bad(res, 'Wrong email or password', 401);
    }
    loginAttempts.delete(key);
    await createSession(req, res, u.id);
    res.json({ ok: true, user: publicUser(u) });
  });
  app.post('/api/logout', async (req, res) => {
    if (req.sid) await db.run('DELETE FROM sessions WHERE token = ?', [req.sid]);
    res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    res.json({ ok: true });
  });
  app.put('/api/me/password', auth, async (req, res) => {
    const { current, next } = req.body || {};
    const u = await db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!verifyPassword(String(current || ''), u.password_hash)) return bad(res, 'Current password is wrong');
    if (String(next || '').length < 8) return bad(res, 'New password must be at least 8 characters');
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(next), u.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token != ?', [u.id, req.sid]);
    res.json({ ok: true });
  });

  // --- companies ---
  app.get('/api/companies', auth, async (req, res) => {
    const date = DATE_RE.test(req.query.date || '') ? req.query.date : localDate();
    const [companies, depts, counts] = await Promise.all([
      db.all('SELECT * FROM companies ORDER BY name'), db.all('SELECT * FROM departments'), deptCounts(req.user, date),
    ]);
    res.json({
      date,
      companies: companies.filter((c) => canViewCompany(req.user, c.id)).map((c) => {
        const vis = depts.filter((d) => d.company_id === c.id && canViewDept(req.user, d));
        let members = 0, submitted = 0;
        for (const d of vis) { const s = counts(d.id); members += s.members; submitted += s.submitted; }
        return { ...c, departments: vis.length, members, submitted };
      }),
    });
  });
  app.get('/api/companies/:id', auth, async (req, res) => {
    const c = await db.get('SELECT * FROM companies WHERE id = ?', [Number(req.params.id)]);
    if (!c) return bad(res, 'Company not found', 404);
    if (!canViewCompany(req.user, c.id)) return bad(res, 'Not allowed', 403);
    const date = DATE_RE.test(req.query.date || '') ? req.query.date : localDate();
    const [depts, counts] = await Promise.all([db.all('SELECT * FROM departments WHERE company_id = ? ORDER BY name', [c.id]), deptCounts(req.user, date)]);
    const departments = depts.filter((d) => canViewDept(req.user, d)).map((d) => {
      const dr = deptRow(d);
      return { id: dr.id, name: dr.name, description: dr.description, field_count: dr.fields.length, ...counts(d.id) };
    });
    res.json({ ...c, date, departments });
  });
  async function saveCompany(req, res, id) {
    const name = String((req.body || {}).name || '').trim();
    if (!name) return bad(res, 'Company name is required');
    try {
      if (id) await db.run('UPDATE companies SET name = ? WHERE id = ?', [name, id]);
      else id = (await db.get('INSERT INTO companies (name, created_at) VALUES (?, ?) RETURNING id', [name, nowUtc()])).id;
    } catch (e) {
      if (isUniqueError(e)) return bad(res, 'A company with this name already exists');
      throw e;
    }
    res.json(await db.get('SELECT * FROM companies WHERE id = ?', [id]));
  }
  app.post('/api/companies', superOnly, (req, res) => saveCompany(req, res, null));
  app.put('/api/companies/:id', superOnly, (req, res) => saveCompany(req, res, Number(req.params.id)));
  app.delete('/api/companies/:id', superOnly, async (req, res) => {
    const id = Number(req.params.id);
    const n = (await db.get('SELECT COUNT(*) AS c FROM departments WHERE company_id = ?', [id])).c;
    if (n) return bad(res, `This company still has ${n} department(s). Delete those first.`);
    await db.run('UPDATE users SET company_id = NULL WHERE company_id = ?', [id]);
    await db.run('DELETE FROM companies WHERE id = ?', [id]);
    res.json({ ok: true });
  });

  // --- departments ---
  app.get('/api/departments', auth, async (req, res) => {
    const where = req.query.company_id ? 'WHERE d.company_id = ?' : '';
    const args = req.query.company_id ? [Number(req.query.company_id)] : [];
    const [rows, counts] = await Promise.all([
      db.all(`SELECT d.*, c.name AS company_name FROM departments d JOIN companies c ON c.id = d.company_id ${where} ORDER BY c.name, d.name`, args),
      deptCounts(req.user, localDate()),
    ]);
    res.json(rows.filter((d) => req.user.role === 'super_admin' || canViewDept(req.user, d)).map(deptRow)
      .map((d) => ({ ...d, members: counts(d.id).members })));
  });
  app.get('/api/departments/:id', auth, async (req, res) => {
    const d = await getDept(req.params.id);
    if (!d) return bad(res, 'Department not found', 404);
    if (!canViewDept(req.user, d)) return bad(res, 'Not allowed', 403);
    const v = visClause(req.user);
    const members = await db.all(`SELECT u.id, u.name, u.email, u.role, u.active FROM users u JOIN departments d ON d.id = u.department_id
      WHERE u.department_id = ? AND ${v.sql} ORDER BY u.name`, [d.id, ...v.args]);
    res.json({ ...d, members });
  });
  async function saveDept(req, res, id) {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return bad(res, 'Department name is required');
    const companyId = Number(b.company_id);
    if (!companyId || !(await db.get('SELECT 1 AS ok FROM companies WHERE id = ?', [companyId]))) return bad(res, 'Choose a company');
    let fields;
    try { fields = cleanFields(b.fields || []); } catch (e) { return bad(res, e.message); }
    try {
      if (id) {
        const old = await db.get('SELECT company_id FROM departments WHERE id = ?', [id]);
        if (old.company_id !== companyId && await db.get('SELECT 1 AS ok FROM reports WHERE department_id = ? LIMIT 1', [id]))
          return bad(res, "This department already has reports, so it can't be moved to another company.");
        await db.run('UPDATE departments SET company_id = ?, name = ?, description = ?, fields = ? WHERE id = ?',
          [companyId, name, String(b.description || ''), JSON.stringify(fields), id]);
        await db.run('UPDATE users SET company_id = ? WHERE department_id = ?', [companyId, id]);
      } else {
        id = (await db.get('INSERT INTO departments (company_id, name, description, fields, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
          [companyId, name, String(b.description || ''), JSON.stringify(fields), nowUtc()])).id;
      }
    } catch (e) {
      if (isUniqueError(e)) return bad(res, 'This company already has a department with that name');
      throw e;
    }
    res.json(await getDept(id));
  }
  app.post('/api/departments', superOnly, (req, res) => saveDept(req, res, null));
  app.put('/api/departments/:id', superOnly, async (req, res) => {
    if (!(await db.get('SELECT 1 AS ok FROM departments WHERE id = ?', [Number(req.params.id)]))) return bad(res, 'Department not found', 404);
    return saveDept(req, res, Number(req.params.id));
  });
  app.delete('/api/departments/:id', superOnly, async (req, res) => {
    const id = Number(req.params.id);
    const reports = (await db.get('SELECT COUNT(*) AS c FROM reports WHERE department_id = ?', [id])).c;
    if (reports) return bad(res, `This department has ${reports} report(s). Departments with reports can't be deleted.`);
    const users = (await db.get('SELECT COUNT(*) AS c FROM users WHERE department_id = ?', [id])).c;
    if (users) return bad(res, `Move this department's ${users} team member(s) to another department first.`);
    await db.run('DELETE FROM departments WHERE id = ?', [id]);
    res.json({ ok: true });
  });

  // --- users (super admin) ---
  app.get('/api/users', superOnly, async (req, res) => {
    const where = req.query.company_id ? 'WHERE u.company_id = ?' : '';
    const args = req.query.company_id ? [Number(req.query.company_id)] : [];
    res.json((await db.all(`${USER_SELECT} ${where} ORDER BY u.name`, args)).map(publicUser));
  });
  app.post('/api/users', superOnly, async (req, res) => {
    const b = req.body || {};
    if (!b.name || !b.email || !b.password) return bad(res, 'Name, email and password are required');
    if (String(b.password).length < 8) return bad(res, 'Password must be at least 8 characters');
    let p; try { p = await placement(b); } catch (e) { return bad(res, e.message); }
    try {
      const r = await db.get('INSERT INTO users (name, email, password_hash, role, company_id, department_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
        [String(b.name).trim(), String(b.email).trim(), hashPassword(b.password), p.role, p.company_id, p.department_id, nowUtc()]);
      res.json(await getUser(r.id));
    } catch (e) {
      if (isUniqueError(e)) return bad(res, 'A user with this email already exists');
      throw e;
    }
  });
  app.put('/api/users/:id', superOnly, async (req, res) => {
    const b = req.body || {};
    const u = await db.get('SELECT * FROM users WHERE id = ?', [Number(req.params.id)]);
    if (!u) return bad(res, 'User not found', 404);
    let p; try { p = await placement(b, u); } catch (e) { return bad(res, e.message); }
    const active = b.active === undefined ? u.active : (b.active ? 1 : 0);
    if (u.role === 'super_admin' && (p.role !== 'super_admin' || !active)) {
      const n = (await db.get("SELECT COUNT(*) AS c FROM users WHERE role = 'super_admin' AND active = 1")).c;
      if (n <= 1) return bad(res, 'You need at least one active Super Admin');
    }
    if (b.password && String(b.password).length < 8) return bad(res, 'Password must be at least 8 characters');
    try {
      await db.run('UPDATE users SET name = ?, email = ?, role = ?, company_id = ?, department_id = ?, active = ? WHERE id = ?', [
        String(b.name ?? u.name).trim(), String(b.email ?? u.email).trim(), p.role, p.company_id, p.department_id, active, u.id]);
    } catch (e) {
      if (isUniqueError(e)) return bad(res, 'A user with this email already exists');
      throw e;
    }
    if (b.password) {
      await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(b.password), u.id]);
      await db.run('DELETE FROM sessions WHERE user_id = ?', [u.id]);
    }
    if (!active) await db.run('DELETE FROM sessions WHERE user_id = ?', [u.id]);
    res.json(await getUser(u.id));
  });

  // --- my report (everyone except super admin) ---
  app.get('/api/my/report', auth, async (req, res) => {
    const date = DATE_RE.test(req.query.date || '') ? req.query.date : localDate();
    if (req.user.role === 'super_admin' || !req.user.department_id) return res.json({ department: null, report: null, date, history: [] });
    const [d, r, history] = await Promise.all([
      getDept(req.user.department_id),
      db.get(`${REPORT_SELECT} WHERE r.user_id = ? AND r.report_date = ?`, [req.user.id, date]),
      db.all('SELECT id, report_date, updated_at FROM reports WHERE user_id = ? ORDER BY report_date DESC LIMIT 60', [req.user.id]),
    ]);
    res.json({ department: d, report: r ? reportOut(r) : null, date, history });
  });
  app.post('/api/my/report', auth, async (req, res) => {
    const { date, data } = req.body || {};
    if (req.user.role === 'super_admin') return bad(res, "Super Admins don't submit daily reports");
    if (!req.user.department_id) return bad(res, 'You are not in a department yet. Ask the Super Admin.');
    if (!DATE_RE.test(String(date))) return bad(res, 'Invalid date');
    if (date > localDate()) return bad(res, "You can't submit a report for a future date");
    const d = await getDept(req.user.department_id);
    const existing = await db.get('SELECT * FROM reports WHERE user_id = ? AND report_date = ?', [req.user.id, date]);
    const fields = existing ? JSON.parse(existing.fields_snapshot) : d.fields; // edits keep the original form
    if (!fields.length) return bad(res, 'Your department has no report form yet. Ask the Super Admin to build one.');
    let clean;
    try { clean = applyMentions(fields, cleanReportData(fields, data), await mentionable(req.user)); } catch (e) { return bad(res, e.message); }
    const now = nowUtc();
    if (existing) await db.run('UPDATE reports SET data = ?, updated_at = ? WHERE id = ?', [JSON.stringify(clean), now, existing.id]);
    else await db.run('INSERT INTO reports (user_id, department_id, report_date, data, fields_snapshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [req.user.id, d.id, date, JSON.stringify(clean), JSON.stringify(fields), now, now]);
    res.json({ ok: true });
  });

  // --- viewing reports ---
  app.get('/api/reports', auth, async (req, res) => res.json(await queryReports(req.user, req.query)));
  app.get('/api/reports/:id', auth, async (req, res) => {
    const v = visClause(req.user);
    const r = await db.get(`${REPORT_SELECT} WHERE r.id = ? AND ${v.sql}`, [Number(req.params.id), ...v.args]);
    if (!r) return bad(res, 'Report not found, or you are not allowed to see it', 404);
    res.json(reportOut(r));
  });

  // --- Dashboard: one call with everything the home screen needs ---
  const ATTENTION_RE = /attention|off track|blocked|behind/i;
  app.get('/api/dashboard', auth, async (req, res) => {
    const u = req.user;
    const today = localDate();
    const date = DATE_RE.test(req.query.date || '') && req.query.date <= today ? req.query.date : today;
    const v = visClause(u);
    const canSeeOthers = u.role !== 'employee';
    const out = { date, today, canSeeOthers };
    const statusOf = (r) => { const sf = r.fields.find((f) => f.type === 'select' && /status/i.test(f.label)); return sf ? r.data[sf.id] : ''; };

    const jobs = [
      db.all(`${REPORT_SELECT} WHERE ${v.sql} ORDER BY r.updated_at DESC LIMIT 8`, v.args),
      pendingOnMe(u),
    ];
    if (canSeeOthers) {
      const days = Array.from({ length: 7 }, (_, i) => shiftDate(date, i - 6));
      jobs.push(
        db.all(`SELECT u.id, u.name, u.role, d.id AS dept_id, d.name AS dept_name, c.id AS company_id, c.name AS company_name
          FROM users u JOIN departments d ON d.id = u.department_id JOIN companies c ON c.id = d.company_id
          WHERE u.active = 1 AND ${v.sql}`, v.args),
        db.all(`${REPORT_SELECT} WHERE r.report_date BETWEEN ? AND ? AND u.active = 1 AND ${v.sql}`, [days[0], date, ...v.args]),
        db.all('SELECT id, name FROM companies ORDER BY name'),
        Promise.resolve(days),
      );
    }
    const [recent, pending, people, repRows, companies, days] = await Promise.all(jobs);
    out.recent = recent.map(reportOut).map((o) => ({ id: o.id, user_name: o.user_name, department_name: o.department_name, company_name: o.company_name, report_date: o.report_date, updated_at: o.updated_at }));
    out.pending = pending;

    if (canSeeOthers) {
      const reps = repRows.map(reportOut);
      const ids = new Set(people.map((p) => p.id));
      const subBy = {}; // date -> Set(user ids)
      for (const r of reps) if (ids.has(r.user_id)) (subBy[r.report_date] ||= new Set()).add(r.user_id);
      const subToday = subBy[date] || new Set();
      out.totals = { people: people.length, submitted: subToday.size };
      out.week = days.map((d) => ({ date: d, submitted: (subBy[d] || new Set()).size, people: people.length }));

      // progress per company (multi-company viewers) or per department
      const byCompany = seesAll(u) && new Set(people.map((p) => p.company_id)).size !== 1;
      const groups = new Map();
      const addGroup = (key, init) => { if (!groups.has(key)) groups.set(key, { ...init, people: 0, submitted: 0 }); return groups.get(key); };
      if (byCompany) for (const c of companies) addGroup(c.id, { id: c.id, name: c.name, type: 'company' });
      for (const p of people) {
        const g = byCompany ? addGroup(p.company_id, { id: p.company_id, name: p.company_name, type: 'company' })
          : addGroup(p.dept_id, { id: p.dept_id, name: p.dept_name, sub: p.company_name, type: 'dept' });
        g.people++; if (subToday.has(p.id)) g.submitted++;
      }
      out.groups = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
      out.groupType = byCompany ? 'company' : 'dept';
      out.missing = people.filter((p) => !subToday.has(p.id))
        .sort((a, b) => a.company_name.localeCompare(b.company_name) || a.dept_name.localeCompare(b.dept_name) || a.name.localeCompare(b.name))
        .map((p) => ({ id: p.id, name: p.name, dept: p.dept_name, company: p.company_name, dept_id: p.dept_id }));

      const dayReps = reps.filter((r) => r.report_date === date);
      // today's reports flagged by their own Status answer
      out.attention = dayReps.map((r) => {
        const status = statusOf(r);
        if (!status || !ATTENTION_RE.test(status)) return null;
        const sumF = r.fields.find((f) => /in short/i.test(f.label)) || r.fields.find((f) => f.type === 'textarea' && r.data[f.id]);
        return { id: r.id, user_name: r.user_name, department_name: r.department_name, company_name: r.company_name, status, summary: sumF ? String(r.data[sumF.id] || '') : '' };
      }).filter(Boolean);
      // how people rated their day
      const counts = {};
      for (const r of dayReps) { const s = statusOf(r) || 'No status'; counts[s] = (counts[s] || 0) + 1; }
      out.statusCounts = Object.entries(counts).map(([status, n]) => ({ status, n }))
        .sort((a, b) => statusRank(a.status) - statusRank(b.status) || b.n - a.n);
    }

    // the viewer's own reporting (everyone except Super Admin)
    if (u.role !== 'super_admin' && u.department_id) {
      const rows = await db.all('SELECT id, report_date FROM reports WHERE user_id = ? AND report_date >= ? ORDER BY report_date DESC', [u.id, shiftDate(date, -400)]);
      const mine = new Set(rows.map((r) => r.report_date));
      const todayRep = rows.find((r) => r.report_date === date);
      let streak = 0, d = mine.has(date) ? date : shiftDate(date, -1);
      while (mine.has(d)) { streak++; d = shiftDate(d, -1); }
      out.me = { submitted: !!todayRep, report_id: todayRep ? todayRep.id : null, streak, month: [...mine].filter((x) => x.slice(0, 7) === date.slice(0, 7) && x <= date).length };
    }
    res.json(out);
  });

  app.get('/api/pending', auth, async (req, res) => res.json(await pendingOnMe(req.user)));
  // people I can @mention (for the autocomplete)
  app.get('/api/mentionable', auth, async (req, res) => {
    res.json((await mentionable(req.user)).filter((p) => p.id !== req.user.id || req.user.role !== 'super_admin')
      .map((p) => ({ id: p.id, name: p.name, role: p.role, department_name: p.department_name, company_name: p.company_name, me: p.id === req.user.id })));
  });
  // mark a pending item as done (or undo) - allowed if I can see the report or the answer @mentions me
  app.post('/api/pending/done', auth, async (req, res) => {
    const { report_id, field_id, undo } = req.body || {};
    const v = visClause(req.user);
    const r = await db.get(`${REPORT_SELECT} WHERE r.id = ?`, [Number(report_id)]);
    const visible = r && await db.get(`${REPORT_SELECT} WHERE r.id = ? AND ${v.sql}`, [r.id, ...v.args]);
    const mentioned = r && mentionIds(answerText(JSON.parse(r.data)[field_id])).includes(req.user.id);
    if (!r || !(visible || mentioned) || !JSON.parse(r.fields_snapshot).some((f) => f.id === field_id)) return bad(res, 'Item not found', 404);
    if (undo) await db.run('DELETE FROM pending_done WHERE user_id = ? AND report_id = ? AND field_id = ?', [req.user.id, r.id, field_id]);
    else await db.run('INSERT INTO pending_done (user_id, report_id, field_id, done_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [req.user.id, r.id, field_id, nowUtc()]);
    res.json({ ok: true });
  });

  // --- Filter options: the people whose reports this viewer may see ---
  app.get('/api/people', auth, async (req, res) => {
    const v = visClause(req.user);
    const where = ['u.department_id IS NOT NULL', v.sql]; const args = [...v.args];
    if (req.query.company_id) { where.push('d.company_id = ?'); args.push(Number(req.query.company_id)); }
    if (req.query.department_id) { where.push('u.department_id = ?'); args.push(Number(req.query.department_id)); }
    res.json(await db.all(`SELECT u.id, u.name, u.role, u.active, d.id AS department_id, d.name AS department_name, d.company_id
      FROM users u JOIN departments d ON d.id = u.department_id WHERE ${where.join(' AND ')} ORDER BY u.name`, args));
  });

  // --- PDF / CSV downloads (same visibility rules as viewing) ---
  app.get('/api/reports/:id/pdf', auth, async (req, res) => {
    const v = visClause(req.user);
    const r = await db.get(`${REPORT_SELECT} WHERE r.id = ? AND ${v.sql}`, [Number(req.params.id), ...v.args]);
    if (!r) return bad(res, 'Report not found, or you are not allowed to see it', 404);
    await sendReportPdf(res, reportOut(r));
  });
  app.get('/api/departments/:id/export.pdf', auth, async (req, res) => {
    const d = await getDept(req.params.id);
    if (!d) return bad(res, 'Department not found', 404);
    if (!canViewDept(req.user, d)) return bad(res, 'Not allowed', 403);
    const range = pdfRange(req.query);
    const reports = (await queryReports(req.user, { from: range.from, to: range.to, user_id: req.query.user_id, department_id: d.id })).sort(byDateDeptName);
    await sendReportsPdf(res, { title: `${d.name} - Daily Reports`, subtitle: `${d.company_name}  ·  ${range.label}`, filename: `${d.company_name}-${d.name}-${range.from}${range.to !== range.from ? '-to-' + range.to : ''}`, reports });
  });
  // any filter combination from the Reports page: company / department / person / dates
  app.get('/api/reports.pdf', auth, async (req, res) => {
    const range = pdfRange(req.query);
    const q = { from: range.from, to: range.to, company_id: req.query.company_id, department_id: req.query.department_id, user_id: req.query.user_id };
    const reports = (await queryReports(req.user, q)).sort(byDateDeptName);
    const parts = [];
    if (q.company_id) { const c = await db.get('SELECT name FROM companies WHERE id = ?', [Number(q.company_id)]); if (c) parts.push(c.name); }
    if (q.department_id) { const d = await db.get('SELECT name FROM departments WHERE id = ?', [Number(q.department_id)]); if (d) parts.push(d.name); }
    if (q.user_id && reports[0]) parts.push(reports[0].user_name);
    const label = parts.join(' - ') || 'All reports';
    await sendReportsPdf(res, { title: `${label} - Daily Reports`, subtitle: range.label, filename: `${label}-${range.from}${range.to !== range.from ? '-to-' + range.to : ''}`, reports });
  });
  app.get('/api/companies/:id/export.pdf', auth, async (req, res) => {
    const c = await db.get('SELECT * FROM companies WHERE id = ?', [Number(req.params.id)]);
    if (!c) return bad(res, 'Company not found', 404);
    if (!canViewCompany(req.user, c.id)) return bad(res, 'Not allowed', 403);
    const range = pdfRange(req.query);
    const reports = (await queryReports(req.user, { from: range.from, to: range.to, company_id: c.id })).sort(byDateDeptName);
    await sendReportsPdf(res, { title: `${c.name} - Daily Reports`, subtitle: range.label, filename: `${c.name}-${range.from}${range.to !== range.from ? '-to-' + range.to : ''}`, reports });
  });
  app.get('/api/departments/:id/export.csv', auth, async (req, res) => {
    const d = await getDept(req.params.id);
    if (!d) return bad(res, 'Department not found', 404);
    if (!canViewDept(req.user, d)) return bad(res, 'Not allowed', 403);
    const reports = await queryReports(req.user, { ...req.query, department_id: d.id });
    const cols = d.fields.filter((f) => f.type !== 'section');
    for (const r of reports) for (const f of r.fields) if (f.type !== 'section' && !cols.find((c) => c.id === f.id)) cols.push(f);
    const esc = (v) => {
      let s = plainMentions(Array.isArray(v) ? v.join('; ') : String(v ?? ''));
      if (/^[=+\-@]/.test(s)) s = "'" + s; // avoid spreadsheet formula injection
      return `"${s.replace(/"/g, '""')}"`;
    };
    const lines = [['Company', 'Department', 'Date', 'Member', 'Last updated (UTC)', ...cols.map((c) => c.label)].map(esc).join(',')];
    for (const r of reports) lines.push([d.company_name, d.name, r.report_date, r.user_name, r.updated_at, ...cols.map((c) => r.data[c.id])].map(esc).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${`${d.company_name}-${d.name}`.replace(/[^a-z0-9]+/gi, '-')}-reports.csv"`);
    res.send('﻿' + lines.join('\r\n'));
  });

  // --- static frontend (Netlify serves /public itself, so the function skips this) ---
  if (serveStatic) app.use(express.static(path.join(__dirname, 'public')));
  app.use('/api', (req, res) => bad(res, 'Not found', 404));
  if (serveStatic) app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
  app.use((err, req, res, next) => { console.error(err); if (!res.headersSent) bad(res, 'Server error', 500); }); // eslint-disable-line no-unused-vars
  return app;
}

module.exports = { createApp };
