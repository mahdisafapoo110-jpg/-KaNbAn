"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const Database = require("better-sqlite3");

const app = express();
const PORT = Number(process.env.PORT) || 4173;
const isProduction = process.env.NODE_ENV === "production";
const SESSION_COOKIE = "kanban_session";
const SESSION_DAYS = 30;
const OTP_TTL_MS = 5 * 60 * 1000;
const otpSecret = process.env.OTP_SECRET || (isProduction ? "" : "development-only-otp-secret");

if (isProduction && !otpSecret) {
  throw new Error("OTP_SECRET must be configured in production.");
}

fs.mkdirSync(path.join(__dirname, "data"), { recursive: true });
const db = new Database(path.join(__dirname, "data", "kanban.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    phone_hash TEXT NOT NULL UNIQUE,
    phone_e164 TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS otp_requests (
    phone_hash TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT "",
    status TEXT NOT NULL CHECK(status IN ('todo', 'doing', 'done')),
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "256kb" }));
app.use(express.static(__dirname));

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "تعداد درخواست‌های ورود زیاد شده است." }
});

const verifyLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 12,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "تعداد تلاش‌های ورود زیاد شده است." }
});

function normalizeIranPhone(input) {
  const digits = String(input || "").replace(/\D/g, "");
  let e164 = "";

  if (/^09\d{9}$/.test(digits)) e164 = `+98${digits.slice(1)}`;
  else if (/^989\d{9}$/.test(digits)) e164 = `+${digits}`;
  else if (/^98\d{10}$/.test(digits)) e164 = `+${digits}`;
  else if (/^00989\d{9}$/.test(digits)) e164 = `+${digits.slice(2)}`;

  return /^\+989\d{9}$/.test(e164) ? e164 : null;
}

function hashValue(value) {
  return crypto.createHmac("sha256", otpSecret).update(value).digest("hex");
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function parseCookies(cookieHeader) {
  const cookies = {};
  for (const part of String(cookieHeader || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) {
      cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return cookies;
}

function getSession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const now = Date.now();
  const row = db.prepare(`
    SELECT u.id, u.phone_e164
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `).get(hashValue(token), now);
  return row || null;
}

function setSession(res, userId) {
  const token = randomToken();
  const now = Date.now();
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(hashValue(token), userId, now + SESSION_DAYS * 24 * 60 * 60 * 1000, now);

  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 24 * 60 * 60}${isProduction ? "; Secure" : ""}`);
}

function clearSession(req, res) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashValue(token));
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${isProduction ? "; Secure" : ""}`);
}

function requireSession(req, res, next) {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: "ابتدا وارد حساب خود شوید." });
  req.session = session;
  next();
}

async function sendSms(phone, code) {
  const url = process.env.SMS_API_URL;
  if (!url) {
    if (isProduction) throw new Error("SMS_API_URL is not configured.");
    console.log(`[development OTP] ${phone}: ${code}`);
    return;
  }

  const template = process.env.SMS_API_BODY || '{"to":"{{phone}}","text":"کد ورود: {{code}}"}';
  const body = template.replaceAll("{{phone}}", phone).replaceAll("{{code}}", code);
  const headers = { "Content-Type": "application/json" };
  if (process.env.SMS_API_TOKEN) headers.Authorization = `Bearer ${process.env.SMS_API_TOKEN}`;
  if (process.env.SMS_API_KEY_HEADER && process.env.SMS_API_KEY) {
    headers[process.env.SMS_API_KEY_HEADER] = process.env.SMS_API_KEY;
  }

  const response = await fetch(url, {
    method: process.env.SMS_API_METHOD || "POST",
    headers,
    body: JSON.stringify(JSON.parse(body))
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("SMS provider error:", response.status, detail.slice(0, 500));
    throw new Error("پیامک ارسال نشد.");
  }
}

app.post("/api/auth/request", otpLimiter, async (req, res) => {
  const phone = normalizeIranPhone(req.body && req.body.phone);
  if (!phone) return res.status(400).json({ error: "شماره تلفن معتبر نیست." });

  const phoneHash = hashValue(phone);
  const existing = db.prepare("SELECT created_at FROM otp_requests WHERE phone_hash = ?").get(phoneHash);
  const now = Date.now();
  if (existing && now - existing.created_at < 60 * 1000) {
    return res.status(429).json({ error: "لطفاً چند لحظه دیگر دوباره تلاش کنید." });
  }

  const code = String(crypto.randomInt(100000, 1000000));
  db.prepare(`
    INSERT INTO otp_requests (phone_hash, code_hash, expires_at, attempts, created_at)
    VALUES (?, ?, ?, 0, ?)
    ON CONFLICT(phone_hash) DO UPDATE SET
      code_hash = excluded.code_hash,
      expires_at = excluded.expires_at,
      attempts = 0,
      created_at = excluded.created_at
  `).run(phoneHash, hashValue(code), now + OTP_TTL_MS, now);

  try {
    await sendSms(phone, code);
  } catch (error) {
    return res.status(502).json({ error: "ارسال کد ورود انجام نشد." });
  }

  res.json({ ok: true });
});

app.post("/api/auth/verify", verifyLimiter, (req, res) => {
  const phone = normalizeIranPhone(req.body && req.body.phone);
  const code = String(req.body && req.body.code || "").trim();
  if (!phone || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "شماره یا کد ورود معتبر نیست." });

  const phoneHash = hashValue(phone);
  const request = db.prepare("SELECT * FROM otp_requests WHERE phone_hash = ?").get(phoneHash);
  if (!request || request.expires_at < Date.now()) {
    return res.status(400).json({ error: "کد منقضی شده است. کد تازه درخواست کنید." });
  }
  if (request.attempts >= 5) return res.status(429).json({ error: "تعداد تلاش‌های کد پایان یافته است." });

  if (request.code_hash !== hashValue(code)) {
    db.prepare("UPDATE otp_requests SET attempts = attempts + 1 WHERE phone_hash = ?").run(phoneHash);
    return res.status(401).json({ error: "کد ورود اشتباه است." });
  }

  let user = db.prepare("SELECT id, phone_e164 FROM users WHERE phone_hash = ?").get(phoneHash);
  if (!user) {
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO users (id, phone_hash, phone_e164, created_at) VALUES (?, ?, ?, ?)")
      .run(id, phoneHash, phone, Date.now());
    user = { id, phone_e164: phone };
  }

  db.prepare("DELETE FROM otp_requests WHERE phone_hash = ?").run(phoneHash);
  setSession(res, user.id);
  res.json({ ok: true, user: { phone: user.phone_e164 } });
});

app.post("/api/auth/logout", (req, res) => {
  clearSession(req, res);
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: "وارد نشده‌اید." });
  res.json({ user: { phone: session.phone_e164 } });
});

app.get("/api/tasks", requireSession, (req, res) => {
  const tasks = db.prepare(`
    SELECT id, title, note, status
    FROM tasks
    WHERE user_id = ?
    ORDER BY updated_at ASC
  `).all(req.session.id);
  res.json({ tasks });
});

app.put("/api/tasks", requireSession, (req, res) => {
  const incoming = req.body && req.body.tasks;
  if (!Array.isArray(incoming) || incoming.length > 500) {
    return res.status(400).json({ error: "لیست کارها معتبر نیست." });
  }

  const validStatuses = new Set(["todo", "doing", "done"]);
  const now = Date.now();
  const transaction = db.transaction(() => {
    db.prepare("DELETE FROM tasks WHERE user_id = ?").run(req.session.id);
    const insert = db.prepare(`
      INSERT INTO tasks (id, user_id, title, note, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const task of incoming) {
      if (
        !task ||
        typeof task.id !== "string" ||
        task.id.length > 100 ||
        typeof task.title !== "string" ||
        task.title.trim().length === 0 ||
        task.title.length > 120 ||
        typeof task.note !== "string" ||
        task.note.length > 500 ||
        !validStatuses.has(task.status)
      ) continue;
      insert.run(task.id, req.session.id, task.title.trim(), task.note, task.status, now);
    }
  });
  transaction();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`Kanban server running at http://127.0.0.1:${PORT}`);
});
