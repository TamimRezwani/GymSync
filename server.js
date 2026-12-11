'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = Number.parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : ROOT;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const BACKUP_FILE = path.join(DATA_DIR, 'data.backup.json');

const MAX_USERS = 2;
const USER_COLORS = ['#c8ff5a', '#5fe1ff'];
const START_HOUR = 6;
const END_HOUR = 23; // last bookable hour ends at 23:00; grid runs 06:00-22:00
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 128 * 1024;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function freshData() {
  return {
    version: 1,
    users: [],
    availability: {}, // userId -> ["YYYY-MM-DDTHH", ...]
    requests: [],
    sessions: {}, // sha256(token) -> { userId, createdAt, expiresAt }
  };
}

function normalizeStoredData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('The data file is not a valid GymSync data object.');
  }

  const clean = freshData();

  if (Array.isArray(raw.users)) {
    clean.users = raw.users
      .filter((u) => u && typeof u === 'object' && typeof u.id === 'string' && typeof u.name === 'string')
      .slice(0, MAX_USERS)
      .map((u, index) => ({
        id: u.id,
        name: escapeCleanName(u.name),
        color: /^#[0-9a-f]{6}$/i.test(u.color || '') ? u.color : USER_COLORS[index % USER_COLORS.length],
        pinSalt: typeof u.pinSalt === 'string' ? u.pinSalt : '',
        pinHash: typeof u.pinHash === 'string' ? u.pinHash : '',
        createdAt: typeof u.createdAt === 'string' ? u.createdAt : new Date().toISOString(),
      }));
  }

  if (raw.availability && typeof raw.availability === 'object' && !Array.isArray(raw.availability)) {
    for (const user of clean.users) {
      const slots = raw.availability[user.id];
      if (Array.isArray(slots)) {
        clean.availability[user.id] = [...new Set(slots.filter(isValidSlot))].sort();
      } else {
        clean.availability[user.id] = [];
      }
    }
  }

  if (Array.isArray(raw.requests)) {
    clean.requests = raw.requests
      .filter((r) => {
        return (
          r &&
          typeof r === 'object' &&
          typeof r.id === 'string' &&
          typeof r.date === 'string' &&
          isValidDateISO(r.date) &&
          isHalfHourTime(r.start) &&
          isHalfHourTime(r.end) &&
          typeof r.from === 'string' &&
          typeof r.to === 'string'
        );
      })
      .map((r) => ({
        id: r.id,
        from: r.from,
        to: r.to,
        date: r.date,
        start: r.start,
        end: r.end,
        note: typeof r.note === 'string' ? r.note.slice(0, 120) : '',
        status: ['pending', 'approved', 'declined', 'cancelled', 'expired'].includes(r.status)
          ? r.status
          : 'pending',
        createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date().toISOString(),
        respondedAt: typeof r.respondedAt === 'string' ? r.respondedAt : null,
      }));
  }

  if (raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
    for (const [key, value] of Object.entries(raw.sessions)) {
      if (
        /^[a-f0-9]{64}$/.test(key) &&
        value &&
        typeof value === 'object' &&
        typeof value.userId === 'string' &&
        Number.isFinite(value.expiresAt)
      ) {
        clean.sessions[key] = {
          userId: value.userId,
          createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date().toISOString(),
          expiresAt: value.expiresAt,
        };
      }
    }
  }

  clean.requests = clean.requests.filter(
    (r) => clean.users.some((u) => u.id === r.from) && clean.users.some((u) => u.id === r.to),
  );

  return clean;
}

function loadData() {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  if (!fs.existsSync(DATA_FILE)) {
    const initial = freshData();
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2) + '\n', 'utf8');
    return initial;
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (error) {
    throw new Error(
      `Could not read ${DATA_FILE}. Fix or move the file, then start GymSync again.\n${error.message}`,
    );
  }

  return normalizeStoredData(parsed);
}

let data = loadData();
let saveChain = Promise.resolve();

function persist() {
  const snapshot = JSON.stringify(data, null, 2) + '\n';
  saveChain = saveChain
    .then(async () => {
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const tempFile = `${DATA_FILE}.tmp`;
      await fsp.writeFile(tempFile, snapshot, 'utf8');
      try {
        await fsp.copyFile(DATA_FILE, BACKUP_FILE);
      } catch {
        // First save has no previous file to back up.
      }
      await fsp.rename(tempFile, DATA_FILE);
    })
    .catch((error) => {
      console.error('[data] Could not save data:', error);
    });
  return saveChain;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function pad2(value) {
  return String(value).padStart(2, '0');
}

function escapeCleanName(name) {
  return name.replace(/\s+/g, ' ').trim().slice(0, 24);
}

function isValidDateISO(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return (
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day
  );
}

function isHalfHourTime(value) {
  return typeof value === 'string' && /^([01]\d|2[0-3]):(00|30)$/.test(value);
}

function isValidSlot(value) {
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})$/);
  if (!match) return false;
  const hour = Number(match[2]);
  return isValidDateISO(match[1]) && hour >= START_HOUR && hour <= END_HOUR - 1;
}

function dateISO(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function dateFromISO(value) {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day);
}

function addDaysISO(value, days) {
  const date = dateFromISO(value);
  date.setDate(date.getDate() + days);
  return dateISO(date);
}

function dayOfWeekISO(value) {
  return dateFromISO(value).getDay(); // 0 = Sunday
}

function minutesFromTime(time) {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function requestEndDate(request) {
  return new Date(`${request.date}T${request.end}:00`);
}

function overlaps(a, b) {
  if (a.date !== b.date) return false;
  return (
    minutesFromTime(a.start) < minutesFromTime(b.end) &&
    minutesFromTime(b.start) < minutesFromTime(a.end)
  );
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    color: user.color,
    createdAt: user.createdAt,
  };
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  return {
    pinSalt: salt,
    pinHash: crypto.scryptSync(pin, salt, 64).toString('hex'),
  };
}

function verifyPin(pin, user) {
  if (!user.pinHash || !user.pinSalt) return false;
  try {
    const computed = crypto.scryptSync(pin, user.pinSalt, 64);
    const stored = Buffer.from(user.pinHash, 'hex');
    return computed.length === stored.length && crypto.timingSafeEqual(computed, stored);
  } catch {
    return false;
  }
}

function parseCookies(header = '') {
  const result = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(value);
    } catch {
      result[key] = value;
    }
  }
  return result;
}

function isSecureRequest(req) {
  return (
    process.env.SECURE_COOKIES === '1' ||
    req.headers['x-forwarded-proto'] === 'https'
  );
}

function sessionCookie(req, token, maxAgeSeconds) {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  return `gym_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function getSessionToken(req) {
  return parseCookies(req.headers.cookie || '').gym_session || null;
}

function getAuth(req) {
  const token = getSessionToken(req);
  if (!token) return null;

  const key = hashToken(token);
  const session = data.sessions[key];
  if (!session) return null;

  if (session.expiresAt < Date.now()) {
    delete data.sessions[key];
    return null;
  }

  const user = data.users.find((candidate) => candidate.id === session.userId);
  if (!user) {
    delete data.sessions[key];
    return null;
  }

  return { user, tokenKey: key };
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();

  for (const [key, value] of Object.entries(data.sessions)) {
    if (value.expiresAt < now) delete data.sessions[key];
  }

  data.sessions[hashToken(token)] = {
    userId,
    createdAt: new Date(now).toISOString(),
    expiresAt: now + SESSION_TTL_MS,
  };

  return token;
}

function setLoginCookie(req, res, token) {
  res.setHeader('Set-Cookie', sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)));
}

function clearLoginCookie(req, res) {
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
}

async function expireStaleData() {
  const now = Date.now();
  let changed = false;

  for (const request of data.requests) {
    if (request.status === 'pending' && requestEndDate(request).getTime() < now) {
      request.status = 'expired';
      request.respondedAt = new Date(now).toISOString();
      changed = true;
    }
  }

  for (const [key, session] of Object.entries(data.sessions)) {
    if (session.expiresAt < now) {
      delete data.sessions[key];
      changed = true;
    }
  }

  if (changed) await persist();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.toLowerCase().startsWith('application/json')) {
      reject(new HttpError(415, 'Please send JSON.'));
      return;
    }

    let body = '';
    let bytes = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, 'That request is too large.'));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });

    req.on('end', () => {
      if (failed) return;
      try {
        const parsed = body.trim() ? JSON.parse(body) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'Invalid request body.'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON.'));
      }
    });

    req.on('error', (error) => {
      if (!failed) reject(error);
    });
  });
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function validatePin(value) {
  const pin = String(value ?? '');
  if (!/^\d{4,8}$/.test(pin)) {
    throw new HttpError(400, 'Your PIN must be 4 to 8 digits.');
  }
  return pin;
}

function validateName(value) {
  const name = escapeCleanName(String(value ?? ''));
  if (name.length < 1) throw new HttpError(400, 'Please enter a name.');
  if (name.length > 24) throw new HttpError(400, 'Names can be up to 24 characters.');
  return name;
}

function validateRequestTimes(body) {
  const date = String(body.date ?? '');
  const start = String(body.start ?? '');
  const end = String(body.end ?? '');
  const note = String(body.note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 120);

  if (!isValidDateISO(date)) throw new HttpError(400, 'Please choose a valid date.');
  if (!isHalfHourTime(start) || !isHalfHourTime(end)) {
    throw new HttpError(400, 'Please choose valid start and end times.');
  }

  const startMinutes = minutesFromTime(start);
  const endMinutes = minutesFromTime(end);

  if (startMinutes < START_HOUR * 60 || endMinutes > END_HOUR * 60) {
    throw new HttpError(400, `Sessions must be between ${pad2(START_HOUR)}:00 and ${pad2(END_HOUR)}:00.`);
  }
  if (endMinutes <= startMinutes) {
    throw new HttpError(400, 'The finish time needs to be after the start time.');
  }
  if (endMinutes - startMinutes < 30) {
    throw new HttpError(400, 'Sessions need to be at least 30 minutes.');
  }
  if (endMinutes - startMinutes > 6 * 60) {
    throw new HttpError(400, 'Sessions can be up to 6 hours.');
  }

  const startsAt = new Date(`${date}T${start}:00`);
  const endsAt = new Date(`${date}T${end}:00`);
  if (Number.isNaN(startsAt.getTime()) || startsAt.getTime() <= Date.now()) {
    throw new HttpError(400, 'That start time is in the past. Pick an upcoming session.');
  }
  if (Number.isNaN(endsAt.getTime()) || endsAt.getTime() <= Date.now()) {
    throw new HttpError(400, 'That time is in the past. Pick an upcoming session.');
  }

  return { date, start, end, note };
}

function applyLoginFailureLimit(ip) {
  const now = Date.now();
  const existing = loginAttempts.get(ip);
  if (!existing || existing.resetAt < now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  existing.count += 1;
}

const loginAttempts = new Map();

function checkLoginLimit(ip) {
  const now = Date.now();
  const existing = loginAttempts.get(ip);
  if (existing && existing.resetAt < now) {
    loginAttempts.delete(ip);
    return;
  }
  if (existing && existing.count >= LOGIN_MAX_FAILURES) {
    const minutes = Math.max(1, Math.ceil((existing.resetAt - now) / 60000));
    throw new HttpError(429, `Too many incorrect PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
  }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;

  try {
    await expireStaleData();

    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, now: new Date().toISOString() });
    }

    if (pathname === '/api/bootstrap' && method === 'GET') {
      return sendJson(res, 200, {
        app: 'GymSync',
        setupNeeded: data.users.length === 0,
        userCount: data.users.length,
        maxUsers: MAX_USERS,
        lanUrls: localAddresses().map((address) => `http://${address}:${PORT}`),
        serverTime: new Date().toISOString(),
      });
    }

    if (pathname === '/api/profiles' && method === 'GET') {
      return sendJson(res, 200, { profiles: data.users.map(publicUser) });
    }

    if (pathname === '/api/setup' && method === 'POST') {
      const body = await readJsonBody(req);

      if (data.users.length >= MAX_USERS) {
        throw new HttpError(409, 'Both profiles already exist. Log in instead.');
      }

      const name = validateName(body.name);
      const pin = validatePin(body.pin);

      if (data.users.some((user) => user.name.toLowerCase() === name.toLowerCase())) {
        throw new HttpError(409, 'That name is already taken. Pick another one.');
      }

      const { pinSalt, pinHash } = hashPin(pin);
      const user = {
        id: crypto.randomUUID(),
        name,
        color: USER_COLORS[data.users.length % USER_COLORS.length],
        pinSalt,
        pinHash,
        createdAt: new Date().toISOString(),
      };

      data.users.push(user);
      data.availability[user.id] = [];

      const token = createSession(user.id);
      await persist();
      setLoginCookie(req, res, token);

      return sendJson(res, 201, { ok: true, user: publicUser(user) });
    }

    if (pathname === '/api/login' && method === 'POST') {
      const ip = req.socket.remoteAddress || 'unknown';
      checkLoginLimit(ip);

      const body = await readJsonBody(req);
      const userId = String(body.userId ?? '');
      const pin = String(body.pin ?? '');
      const user = data.users.find((candidate) => candidate.id === userId);

      if (!user || !/^\d{4,8}$/.test(pin) || !verifyPin(pin, user)) {
        applyLoginFailureLimit(ip);
        throw new HttpError(401, 'Wrong PIN. Try again.');
      }

      loginAttempts.delete(ip);
      const token = createSession(user.id);
      await persist();
      setLoginCookie(req, res, token);

      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }

    if (pathname === '/api/logout' && method === 'POST') {
      const token = getSessionToken(req);
      if (token) {
        delete data.sessions[hashToken(token)];
        await persist();
      }
      clearLoginCookie(req, res);
      return sendJson(res, 200, { ok: true });
    }

    // Everything below requires a signed-in user.
    const auth = getAuth(req);
    if (!auth) {
      clearLoginCookie(req, res);
      return sendJson(res, 401, { error: 'Please log in.' });
    }

    if (pathname === '/api/state' && method === 'GET') {
      const partner = data.users.find((user) => user.id !== auth.user.id) || null;
      const availability = {};
      for (const user of data.users) {
        availability[user.id] = data.availability[user.id] || [];
      }

      return sendJson(res, 200, {
        me: publicUser(auth.user),
        partner: partner ? publicUser(partner) : null,
        users: data.users.map(publicUser),
        availability,
        requests: data.requests,
        serverTime: new Date().toISOString(),
      });
    }

    if (pathname === '/api/availability' && method === 'POST') {
      const body = await readJsonBody(req);
      const weekStart = String(body.weekStart ?? '');

      if (!isValidDateISO(weekStart) || dayOfWeekISO(weekStart) !== 1) {
        throw new HttpError(400, 'Week start must be a Monday.');
      }
      if (!Array.isArray(body.slots)) {
        throw new HttpError(400, 'Slots must be a list.');
      }
      if (body.slots.length > 7 * (END_HOUR - START_HOUR)) {
        throw new HttpError(400, 'Too many slots.');
      }

      const weekEnd = addDaysISO(weekStart, 6);
      const weekSlots = new Set();

      for (const rawSlot of body.slots) {
        if (!isValidSlot(rawSlot)) throw new HttpError(400, 'Invalid availability slot.');
        const date = rawSlot.slice(0, 10);
        if (date < weekStart || date > weekEnd) {
          throw new HttpError(400, 'That slot is outside the selected week.');
        }
        weekSlots.add(rawSlot);
      }

      const existing = data.availability[auth.user.id] || [];
      const kept = existing.filter((slot) => {
        const date = slot.slice(0, 10);
        return date < weekStart || date > weekEnd;
      });

      data.availability[auth.user.id] = [...kept, ...weekSlots].sort();
      await persist();

      return sendJson(res, 200, {
        ok: true,
        count: weekSlots.size,
        slots: data.availability[auth.user.id],
      });
    }

    if (pathname === '/api/requests' && method === 'POST') {
      const body = await readJsonBody(req);
      const { date, start, end, note } = validateRequestTimes(body);

      const partner = data.users.find((user) => user.id !== auth.user.id);
      if (!partner) {
        throw new HttpError(409, 'Your gym buddy needs to create a profile first.');
      }

      const duplicate = data.requests.some(
        (request) =>
          request.status === 'pending' &&
          request.from === auth.user.id &&
          request.to === partner.id &&
          request.date === date &&
          request.start === start &&
          request.end === end,
      );
      if (duplicate) {
        throw new HttpError(409, 'You already have a pending request for that time.');
      }

      const clash = data.requests.find(
        (request) =>
          request.status === 'approved' &&
          request.date === date &&
          overlaps({ date, start, end }, request),
      );
      if (clash) {
        throw new HttpError(409, 'You already have a confirmed session that overlaps this time.');
      }

      const request = {
        id: crypto.randomUUID(),
        from: auth.user.id,
        to: partner.id,
        date,
        start,
        end,
        note,
        status: 'pending',
        createdAt: new Date().toISOString(),
        respondedAt: null,
      };

      data.requests.push(request);
      await persist();

      return sendJson(res, 201, { ok: true, request });
    }

    const actionMatch = pathname.match(
      /^\/api\/requests\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(respond|cancel)$/,
    );

    if (actionMatch && method === 'POST') {
      const [, requestId, action] = actionMatch;
      const request = data.requests.find((candidate) => candidate.id === requestId);
      if (!request) throw new HttpError(404, 'That request was not found.');

      if (action === 'respond') {
        if (request.to !== auth.user.id) {
          throw new HttpError(403, 'Only the person who received this request can respond to it.');
        }
        if (request.status !== 'pending') {
          throw new HttpError(409, 'This request has already been handled.');
        }

        const body = await readJsonBody(req);
        const response = String(body.action ?? '');
        if (!['approve', 'decline'].includes(response)) {
          throw new HttpError(400, 'Choose approve or decline.');
        }

        if (response === 'approve') {
          const startsAt = new Date(`${request.date}T${request.start}:00`);
          if (requestEndDate(request).getTime() <= Date.now() || startsAt.getTime() <= Date.now()) {
            request.status = 'expired';
            request.respondedAt = new Date().toISOString();
            await persist();
            throw new HttpError(409, 'That session time has already passed.');
          }

          const clash = data.requests.find(
            (candidate) =>
              candidate.id !== request.id &&
              candidate.status === 'approved' &&
              candidate.date === request.date &&
              overlaps(request, candidate),
          );
          if (clash) {
            throw new HttpError(409, 'You already have a confirmed session that overlaps this time.');
          }

          request.status = 'approved';
        } else {
          request.status = 'declined';
        }

        request.respondedAt = new Date().toISOString();
        await persist();
        return sendJson(res, 200, { ok: true, request });
      }

      // Cancel
      const isCreator = request.from === auth.user.id;
      const isRecipient = request.to === auth.user.id;

      if (request.status === 'pending' && !isCreator) {
        throw new HttpError(403, 'Only the person who sent a pending request can cancel it.');
      }
      if (request.status === 'approved' && !isCreator && !isRecipient) {
        throw new HttpError(403, 'You cannot cancel this session.');
      }
      if (!['pending', 'approved'].includes(request.status)) {
        throw new HttpError(409, 'This request is already closed.');
      }
      if (request.status === 'approved' && requestEndDate(request).getTime() <= Date.now()) {
        throw new HttpError(409, 'That session has already passed.');
      }

      request.status = 'cancelled';
      request.respondedAt = new Date().toISOString();
      await persist();

      return sendJson(res, 200, { ok: true, request });
    }

    throw new HttpError(404, 'API route not found.');
  } catch (error) {
    if (error instanceof HttpError) {
      return sendJson(res, error.status, { error: error.message });
    }
    console.error('[api] Unexpected error:', error);
    return sendJson(res, 500, { error: 'Something went wrong on the server.' });
  }
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  if (decoded === '/' || decoded === '') decoded = '/index.html';
  if (decoded.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  const relative = decoded.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, relative);
  const normalizedPublic = path.resolve(PUBLIC_DIR);
  const normalizedFile = path.resolve(filePath);

  if (normalizedFile !== normalizedPublic && !normalizedFile.startsWith(normalizedPublic + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let stat;
  try {
    stat = fs.statSync(normalizedFile);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const extension = path.extname(normalizedFile).toLowerCase();
  const isHtml = extension === '.html';
  const isServiceWorker = path.basename(normalizedFile) === 'sw.js';
  const immutableAsset = normalizedFile.includes(`${path.sep}icons${path.sep}`);

  res.writeHead(200, {
    'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': isHtml || isServiceWorker
      ? 'no-store'
      : immutableAsset
        ? 'public, max-age=604800'
        : 'no-cache',
    'Service-Worker-Allowed': '/',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(normalizedFile);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Could not read file');
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; base-uri 'none'; form-action 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'",
  );

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((error) => {
      console.error('[server] Unexpected error:', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong.' });
      else res.end();
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }

  serveStatic(req, res, url.pathname);
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`\nPort ${PORT} is already in use. Close the other app or run with a different port:`);
    console.error(`  set PORT=3001 && node server.js\n`);
  } else {
    console.error('Could not start GymSync:', error);
  }
  process.exit(1);
});

function localAddresses() {
  const candidates = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue; // link-local, not useful from phones
      candidates.push({ name, address: entry.address });
    }
  }

  // Prefer real Wi-Fi/Ethernet adapters before virtual ones (Tailscale, WSL,
  // Docker, VPN) so the first printed/copied address is usually the phone one.
  const virtualAdapter = /(tailscale|tun\d|tap\d|vpn|wsl|vethernet|docker|vmware|virtualbox|hyper-v|bluetooth)/i;
  candidates.sort((a, b) => {
    const aVirtual = virtualAdapter.test(a.name) ? 1 : 0;
    const bVirtual = virtualAdapter.test(b.name) ? 1 : 0;
    if (aVirtual !== bVirtual) return aVirtual - bVirtual;
    return a.name.localeCompare(b.name);
  });

  return [...new Set(candidates.map((candidate) => candidate.address))];
}

server.listen(PORT, HOST, async () => {
  // Expire anything stale now that the app is booting.
  await expireStaleData();

  const addresses = localAddresses();
  console.log('');
  console.log('  ┌──────────────────────────────────────────────┐');
  console.log('  │  GymSync is running                          │');
  console.log('  └──────────────────────────────────────────────┘');
  console.log('');
  console.log(`  On this computer   http://localhost:${PORT}`);
  if (addresses.length) {
    console.log('');
    console.log('  On your phones (same Wi-Fi):');
    for (const address of addresses) {
      console.log(`                     http://${address}:${PORT}`);
    }
  }
  console.log('');
  console.log(`  Data saved in      ${DATA_FILE}`);
  console.log('');
  console.log('  Keep this window open while you use the app.');
  console.log('  Press Ctrl+C to stop.');
  console.log('');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
