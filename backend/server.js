const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const express = require('express');
const QRCode = require('qrcode');

const { createDatabase } = require('./src/db');
const {
  sanitizeCode,
  validateDestinationUrl,
  parseAllowedDomains,
  normalizeOrigin,
  verifyManagedLink,
  hashPin,
  verifyPin,
  signSessionToken,
  verifySessionToken,
  escapeHtml
} = require('./src/security');

const SESSION_COOKIE = 'nfc_qr_session';

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

function getRequestOrigin(req) {
  const proto = req.headers['x-forwarded-proto']
    ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
    : req.protocol || 'http';
  const host = req.headers['x-forwarded-host']
    ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
    : req.get('host');
  return `${proto}://${host}`;
}

function originAllowedByConfig(origin, configuredList) {
  if (!origin) return false;
  if (configuredList.length === 0) return true;
  const norm = normalizeOrigin(origin);
  if (!norm) return false;
  let host;
  try {
    host = new URL(norm).hostname.toLowerCase();
  } catch {
    return false;
  }
  return configuredList.some((entry) => {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) return false;
    if (trimmed === '*') return true;
    if (trimmed.startsWith('https://*.') || trimmed.startsWith('http://*.')) {
      const [proto, rest] = trimmed.split('://*.');
      return norm.startsWith(`${proto}://`) && (host === rest || host.endsWith(`.${rest}`));
    }
    return normalizeOrigin(trimmed) === norm;
  });
}

function buildExpectedOrigins(req, db, port) {
  const raw = db.getSettingsRaw();
  const origins = new Set();
  const reqOrigin = normalizeOrigin(getRequestOrigin(req));
  if (reqOrigin) origins.add(reqOrigin);

  if (raw.canonical_origin) {
    const can = normalizeOrigin(raw.canonical_origin);
    if (can) origins.add(can);
  }

  if (process.env.PUBLIC_BASE_URL) {
    const pub = normalizeOrigin(process.env.PUBLIC_BASE_URL);
    if (pub) origins.add(pub);
  }

  if (process.env.FRONTEND_ORIGIN) {
    for (const item of process.env.FRONTEND_ORIGIN.split(',')) {
      const f = normalizeOrigin(item);
      if (f) origins.add(f);
    }
  }

  const proto = req.protocol || 'http';
  const p = port || (req.socket && req.socket.localPort) || 3000;
  origins.add(`${proto}://localhost:${p}`);
  origins.add(`${proto}://127.0.0.1:${p}`);
  for (const ip of getLanAddresses()) {
    origins.add(`${proto}://${ip}:${p}`);
  }
  return Array.from(origins);
}

function renderStatusPage({ title, heading, message, status = 200, destinationUrl = null, label = null }) {
  const safeTitle = escapeHtml(title);
  const safeHeading = escapeHtml(heading);
  const safeMessage = escapeHtml(message);
  const safeLabel = label ? escapeHtml(label) : '';
  const safeDest = destinationUrl ? escapeHtml(destinationUrl) : '';

  const redirectMeta = destinationUrl
    ? `<meta http-equiv="refresh" content="1;url=${safeDest}">`
    : '';
  const redirectScript = destinationUrl
    ? `<script>setTimeout(function(){ window.location.replace(${JSON.stringify(destinationUrl)}); }, 750);</script>`
    : '';

  const destBlock = destinationUrl
    ? `
      <div class="dest-box">
        <span class="dest-label">Opening configured website:</span>
        <div class="dest-url">${safeDest}</div>
      </div>
      <a class="btn" href="${safeDest}" rel="noopener noreferrer">Open Website Now &rarr;</a>
    `
    : `<a class="btn secondary" href="/">Go Back</a>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  ${redirectMeta}
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: #f6f7f9;
      color: #101828;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: #ffffff;
      border: 1px solid #e4e7ec;
      border-radius: 12px;
      padding: 24px;
      text-align: center;
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: ${status >= 400 ? '#fef2f2' : '#ecfdf5'};
      color: ${status >= 400 ? '#991b1b' : '#065f46'};
      border: 1px solid ${status >= 400 ? '#fecaca' : '#a7f3d0'};
      margin-bottom: 12px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    .tag-name { font-size: 14px; color: #475467; margin-bottom: 8px; font-weight: 600; }
    p { margin: 0 0 18px; color: #667085; font-size: 14px; }
    .dest-box {
      text-align: left;
      background: #f9fafb;
      border: 1px solid #e4e7ec;
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 16px;
    }
    .dest-label { display: block; font-size: 11px; text-transform: uppercase; color: #667085; margin-bottom: 4px; }
    .dest-url { font-family: ui-monospace, Menlo, monospace; font-size: 13px; color: #2563eb; word-break: break-all; }
    .btn {
      display: inline-block;
      width: 100%;
      padding: 10px 16px;
      border-radius: 8px;
      text-decoration: none;
      font-weight: 600;
      font-size: 14px;
      background: #111827;
      color: #ffffff;
    }
    .btn.secondary { background: #ffffff; color: #101828; border: 1px solid #d0d5dd; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${status >= 400 ? 'Blocked' : 'Verified Redirect'}</div>
    ${safeLabel ? `<div class="tag-name">${safeLabel}</div>` : ''}
    <h1>${safeHeading}</h1>
    <p>${safeMessage}</p>
    ${destBlock}
  </main>
  ${redirectScript}
</body>
</html>`;
}

function createApp(options = {}) {
  const defaultDbPath = process.env.DB_PATH
    ? process.env.DB_PATH
    : process.env.DATA_DIR
      ? path.join(process.env.DATA_DIR, 'nfc-qr.db')
      : path.join(__dirname, 'data', 'nfc-qr.db');

  const dbPath = options.dbPath || defaultDbPath;
  const seedDemo = options.seedDemo !== undefined ? options.seedDemo : true;
  const portHint = options.port || Number(process.env.PORT) || 3000;

  const db = createDatabase(dbPath, { seedDemo });
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));

  // CORS middleware for Vercel frontend <-> Render backend
  const configuredCorsOrigins = (process.env.FRONTEND_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.use((req, res, next) => {
    const reqOrigin = req.headers.origin;
    if (reqOrigin && originAllowedByConfig(reqOrigin, configuredCorsOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    return next();
  });

  // Optionally serve sibling ../frontend when running locally
  const localFrontendDir = path.join(__dirname, '..', 'frontend');
  const shouldServeFrontend =
    process.env.SERVE_FRONTEND !== 'false' &&
    fs.existsSync(path.join(localFrontendDir, 'index.html'));

  if (shouldServeFrontend) {
    app.use(express.static(localFrontendDir));
  }

  function extractToken(req) {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    const cookies = parseCookies(req.headers.cookie);
    return cookies[SESSION_COOKIE] || '';
  }

  function isAuthenticated(req) {
    const raw = db.getSettingsRaw();
    if (!raw.admin_pin_hash) return true;
    const token = extractToken(req);
    return verifySessionToken(token, raw.session_secret);
  }

  function requireAdmin(req, res, next) {
    if (isAuthenticated(req)) return next();
    return res.status(401).json({
      error: 'Admin PIN required. Unlock to modify links or write tags.',
      code: 'AUTH_REQUIRED'
    });
  }

  function setSessionCookie(res, req, token, maxAgeSeconds = 60 * 60 * 24 * 7) {
    const isHttps =
      req.secure ||
      String(req.headers['x-forwarded-proto'] || '').includes('https');
    const sameSite = isHttps ? 'None; Secure' : 'Lax';
    const value = token ? encodeURIComponent(token) : '';
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAgeSeconds}`
    );
  }

  function getActiveBaseOrigin(req) {
    const raw = db.getSettingsRaw();
    if (raw.canonical_origin) {
      const normalized = normalizeOrigin(raw.canonical_origin);
      if (normalized) return normalized;
    }
    if (process.env.PUBLIC_BASE_URL) {
      const normalized = normalizeOrigin(process.env.PUBLIC_BASE_URL);
      if (normalized) return normalized;
    }
    return getRequestOrigin(req);
  }

  // --- Health Check for Render ---
  app.get('/health', (_req, res) => {
    res.json({ ok: true, status: 'healthy', timestamp: new Date().toISOString() });
  });

  // --- Auth Routes ---
  app.get('/api/auth/status', (req, res) => {
    const raw = db.getSettingsRaw();
    res.json({
      pinEnabled: Boolean(raw.admin_pin_hash),
      authenticated: isAuthenticated(req)
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const raw = db.getSettingsRaw();
    if (!raw.admin_pin_hash) {
      return res.json({ ok: true, pinEnabled: false, authenticated: true, token: null });
    }
    const pin = String(req.body?.pin || '');
    if (!verifyPin(pin, raw.admin_pin_hash)) {
      return res.status(401).json({ error: 'Incorrect Admin PIN.' });
    }
    const token = signSessionToken(raw.session_secret);
    setSessionCookie(res, req, token);
    return res.json({ ok: true, pinEnabled: true, authenticated: true, token });
  });

  app.post('/api/auth/logout', (req, res) => {
    setSessionCookie(res, req, '', 0);
    res.json({ ok: true });
  });

  app.post('/api/auth/pin', requireAdmin, (req, res) => {
    const newPin = req.body?.newPin !== undefined ? String(req.body.newPin).trim() : '';
    if (!newPin) {
      db.setSetting('admin_pin_hash', '');
      setSessionCookie(res, req, '', 0);
      return res.json({ ok: true, pinEnabled: false, authenticated: true, token: null });
    }
    if (newPin.length < 4 || newPin.length > 32) {
      return res.status(400).json({ error: 'PIN must be between 4 and 32 characters.' });
    }
    db.setSetting('admin_pin_hash', hashPin(newPin));
    const raw = db.getSettingsRaw();
    const token = signSessionToken(raw.session_secret);
    setSessionCookie(res, req, token);
    return res.json({ ok: true, pinEnabled: true, authenticated: true, token });
  });

  // --- App Info & Settings ---
  app.get('/api/info', (req, res) => {
    const requestOrigin = getRequestOrigin(req);
    const baseOrigin = getActiveBaseOrigin(req);
    const proto = req.protocol || 'http';
    const lanUrls = getLanAddresses().map((ip) => `${proto}://${ip}:${portHint}`);
    const settings = db.getPublicSettings();
    res.json({
      requestOrigin,
      baseOrigin,
      lanUrls,
      expectedOrigins: buildExpectedOrigins(req, db, portHint),
      settings,
      auth: {
        pinEnabled: settings.pinEnabled,
        authenticated: isAuthenticated(req)
      }
    });
  });

  app.get('/api/settings', (_req, res) => {
    res.json(db.getPublicSettings());
  });

  app.patch('/api/settings', requireAdmin, (req, res) => {
    const body = req.body || {};
    if (body.strictSiteOnly !== undefined) {
      db.setSetting('strict_site_only', body.strictSiteOnly ? 'true' : 'false');
    }
    if (body.allowedDestinationDomains !== undefined) {
      const cleaned = parseAllowedDomains(body.allowedDestinationDomains).join(', ');
      db.setSetting('allowed_destination_domains', cleaned);
    }
    if (body.defaultRedirectMode !== undefined) {
      const mode = body.defaultRedirectMode === 'verified' ? 'verified' : 'instant';
      db.setSetting('default_redirect_mode', mode);
    }
    if (body.canonicalOrigin !== undefined) {
      const rawCan = String(body.canonicalOrigin || '').trim();
      if (!rawCan) {
        db.setSetting('canonical_origin', '');
      } else {
        const norm = normalizeOrigin(rawCan);
        if (!norm) {
          return res.status(400).json({ error: 'Canonical origin must be a valid URL like https://tags.example.com' });
        }
        db.setSetting('canonical_origin', norm);
      }
    }
    return res.json(db.getPublicSettings());
  });

  // --- Links CRUD ---
  app.get('/api/links', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const baseOrigin = getActiveBaseOrigin(req);
    const links = db.listLinks(q).map((item) => ({
      ...item,
      managedUrl: `${baseOrigin}/r/${item.code}`,
      qrUrl: `${baseOrigin}/r/${item.code}?src=qr`,
      nfcUrl: `${baseOrigin}/r/${item.code}?src=nfc`
    }));
    res.json({ links, baseOrigin });
  });

  app.get('/api/links/by-uid/:uid', (req, res) => {
    const link = db.getLinkByNfcUid(req.params.uid);
    if (!link) {
      return res.status(404).json({ error: 'No tag mapping linked to this NFC UID.' });
    }
    const baseOrigin = getActiveBaseOrigin(req);
    return res.json({
      link: {
        ...link,
        managedUrl: `${baseOrigin}/r/${link.code}`,
        qrUrl: `${baseOrigin}/r/${link.code}?src=qr`,
        nfcUrl: `${baseOrigin}/r/${link.code}?src=nfc`
      }
    });
  });

  app.get('/api/links/:code', (req, res) => {
    const link = db.getLink(req.params.code);
    if (!link) {
      return res.status(404).json({ error: 'Tag mapping not found.' });
    }
    const baseOrigin = getActiveBaseOrigin(req);
    const history = db.getLinkHistory(link.code);
    const hits = db.getRecentHits(link.code);
    return res.json({
      link: {
        ...link,
        managedUrl: `${baseOrigin}/r/${link.code}`,
        qrUrl: `${baseOrigin}/r/${link.code}?src=qr`,
        nfcUrl: `${baseOrigin}/r/${link.code}?src=nfc`
      },
      history,
      hits
    });
  });

  app.post('/api/links', requireAdmin, (req, res) => {
    const body = req.body || {};
    const codeCheck = sanitizeCode(body.code);
    if (!codeCheck.ok) {
      return res.status(400).json({ error: codeCheck.error });
    }
    if (db.getLink(codeCheck.code)) {
      return res.status(409).json({ error: `Tag code "${codeCheck.code}" already exists.` });
    }

    const label = String(body.label || '').trim() || `Tag ${codeCheck.code}`;
    const rawSettings = db.getSettingsRaw();
    const urlCheck = validateDestinationUrl(
      body.destinationUrl,
      rawSettings.allowed_destination_domains
    );
    if (!urlCheck.ok) {
      return res.status(400).json({ error: urlCheck.error });
    }

    const redirectMode =
      body.redirectMode === 'verified' || body.redirectMode === 'instant'
        ? body.redirectMode
        : rawSettings.default_redirect_mode || 'instant';
    const allowedSource = ['both', 'nfc', 'qr'].includes(body.allowedSource)
      ? body.allowedSource
      : 'both';

    const mappedQrValue = body.mappedQrValue ? String(body.mappedQrValue).trim() : null;
    if (mappedQrValue && db.getLinkByQrValue(mappedQrValue)) {
      return res.status(409).json({ error: 'This existing QR code is already mapped to another link.' });
    }

    const created = db.createLink({
      code: codeCheck.code,
      label,
      destinationUrl: urlCheck.normalizedUrl,
      nfcUid: body.nfcUid || null,
      mappedQrValue,
      active: body.active !== undefined ? Boolean(body.active) : true,
      redirectMode,
      allowedSource,
      notes: body.notes ? String(body.notes) : ''
    });

    const baseOrigin = getActiveBaseOrigin(req);
    return res.status(201).json({
      link: {
        ...created,
        managedUrl: `${baseOrigin}/r/${created.code}`,
        qrUrl: `${baseOrigin}/r/${created.code}?src=qr`,
        nfcUrl: `${baseOrigin}/r/${created.code}?src=nfc`
      }
    });
  });

  app.patch('/api/links/:code', requireAdmin, (req, res) => {
    const existing = db.getLink(req.params.code);
    if (!existing) {
      return res.status(404).json({ error: 'Tag mapping not found.' });
    }

    const body = req.body || {};
    const rawSettings = db.getSettingsRaw();
    const patch = {};

    if (body.label !== undefined) {
      const lbl = String(body.label).trim();
      if (!lbl) return res.status(400).json({ error: 'Label cannot be empty.' });
      patch.label = lbl;
    }

    if (body.destinationUrl !== undefined) {
      const urlCheck = validateDestinationUrl(
        body.destinationUrl,
        rawSettings.allowed_destination_domains
      );
      if (!urlCheck.ok) {
        return res.status(400).json({ error: urlCheck.error });
      }
      patch.destinationUrl = urlCheck.normalizedUrl;
    }

    if (body.nfcUid !== undefined) {
      patch.nfcUid = body.nfcUid;
    }
    if (body.mappedQrValue !== undefined) {
      const nextQr = body.mappedQrValue ? String(body.mappedQrValue).trim() : null;
      if (nextQr) {
        const conflict = db.getLinkByQrValue(nextQr);
        if (conflict && conflict.code !== existing.code) {
          return res.status(409).json({ error: 'This existing QR code is already mapped to another link.' });
        }
      }
      patch.mappedQrValue = nextQr;
    }
    if (body.active !== undefined) {
      patch.active = Boolean(body.active);
    }
    if (body.redirectMode !== undefined) {
      patch.redirectMode = body.redirectMode === 'verified' ? 'verified' : 'instant';
    }
    if (body.allowedSource !== undefined) {
      patch.allowedSource = ['both', 'nfc', 'qr'].includes(body.allowedSource)
        ? body.allowedSource
        : existing.allowedSource;
    }
    if (body.notes !== undefined) {
      patch.notes = String(body.notes);
    }

    const updated = db.updateLink(req.params.code, patch);
    const baseOrigin = getActiveBaseOrigin(req);
    return res.json({
      link: {
        ...updated,
        managedUrl: `${baseOrigin}/r/${updated.code}`,
        qrUrl: `${baseOrigin}/r/${updated.code}?src=qr`,
        nfcUrl: `${baseOrigin}/r/${updated.code}?src=nfc`
      }
    });
  });

  app.delete('/api/links/:code', requireAdmin, (req, res) => {
    const deleted = db.deleteLink(req.params.code);
    if (!deleted) {
      return res.status(404).json({ error: 'Tag mapping not found.' });
    }
    return res.json({ ok: true });
  });

  app.get('/api/hits', (_req, res) => {
    res.json({ hits: db.getRecentHits(null, 40) });
  });

  // --- Strict "My Website Only" Scan & Write Verifier ---
  app.post('/api/verify-scan', (req, res) => {
    const payload = String(req.body?.payload || '').trim();
    const expectedOrigins = buildExpectedOrigins(req, db, portHint);
    const settings = db.getPublicSettings();
    const baseOrigin = getActiveBaseOrigin(req);

    const mappedExisting = db.getLinkByQrValue(payload);
    if (mappedExisting) {
      return res.json({
        allowed: true,
        strictSiteOnly: settings.strictSiteOnly,
        isOwned: true,
        matchedBy: 'existing_qr',
        code: mappedExisting.code,
        link: {
          ...mappedExisting,
          managedUrl: `${baseOrigin}/r/${mappedExisting.code}`,
          qrUrl: `${baseOrigin}/r/${mappedExisting.code}?src=qr`,
          nfcUrl: `${baseOrigin}/r/${mappedExisting.code}?src=nfc`
        }
      });
    }

    const check = verifyManagedLink(payload, expectedOrigins);
    if (!check.isOwned) {
      return res.json({
        allowed: false,
        strictSiteOnly: settings.strictSiteOnly,
        isOwned: false,
        canMapExistingQr: Boolean(payload),
        reason: check.reason,
        rawPayload: payload
      });
    }

    const link = db.getLink(check.code);
    if (!link) {
      return res.json({
        allowed: false,
        strictSiteOnly: settings.strictSiteOnly,
        isOwned: true,
        notFound: true,
        code: check.code,
        reason: `Recognized your website tag "${check.code}", but it is not registered in the database yet.`
      });
    }

    return res.json({
      allowed: true,
      strictSiteOnly: settings.strictSiteOnly,
      isOwned: true,
      code: link.code,
      sourceHint: check.sourceHint,
      link: {
        ...link,
        managedUrl: `${baseOrigin}/r/${link.code}`,
        qrUrl: `${baseOrigin}/r/${link.code}?src=qr`,
        nfcUrl: `${baseOrigin}/r/${link.code}?src=nfc`
      }
    });
  });

  // --- QR Code Generation ---
  app.get('/api/links/:code/qr', async (req, res) => {
    const link = db.getLink(req.params.code);
    if (!link) {
      return res.status(404).json({ error: 'Tag mapping not found.' });
    }
    const baseOrigin = getActiveBaseOrigin(req);
    const targetUrl = `${baseOrigin}/r/${link.code}?src=qr`;
    const format = req.query.format === 'png' ? 'png' : 'svg';
    const size = Math.min(1024, Math.max(120, Number(req.query.size) || 320));

    if (format === 'png') {
      const buf = await QRCode.toBuffer(targetUrl, {
        width: size,
        margin: 2,
        errorCorrectionLevel: 'M'
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Disposition', `inline; filename="${link.code}-qr.png"`);
      return res.send(buf);
    }

    const svg = await QRCode.toString(targetUrl, {
      type: 'svg',
      width: size,
      margin: 2,
      errorCorrectionLevel: 'M'
    });
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.send(svg);
  });

  app.get('/api/connect-qr', async (req, res) => {
    const rawTarget = String(req.query.url || getActiveBaseOrigin(req));
    const expected = buildExpectedOrigins(req, db, portHint);
    const norm = normalizeOrigin(rawTarget);
    if (!norm || !expected.includes(norm)) {
      return res.status(400).json({ error: 'Connect QR only encodes an allowed app origin.' });
    }
    const svg = await QRCode.toString(rawTarget, {
      type: 'svg',
      width: 240,
      margin: 2
    });
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.send(svg);
  });

  // --- Export Backup ---
  app.get('/api/export', requireAdmin, (_req, res) => {
    const data = {
      exportedAt: new Date().toISOString(),
      settings: db.getPublicSettings(),
      links: db.listLinks('')
    };
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="nfc-qr-mappings-backup.json"');
    res.send(JSON.stringify(data, null, 2));
  });

  // --- Dynamic Redirect Engine (/r/:code and /go/:code) ---
  function handleRedirect(req, res) {
    const code = req.params.code;
    const link = db.getLink(code);
    if (!link) {
      return res.status(404).send(
        renderStatusPage({
          title: 'Tag Not Found',
          heading: 'Unknown NFC / QR Tag',
          message: `The tag code "${code}" is not registered on this website.`,
          status: 404
        })
      );
    }

    if (!link.active) {
      return res.status(403).send(
        renderStatusPage({
          title: 'Tag Paused',
          heading: 'This Tag Is Paused',
          label: link.label,
          message: 'The owner has temporarily disabled this NFC/QR link.',
          status: 403
        })
      );
    }

    const rawSrc = String(req.query.src || '').toLowerCase();
    const source = rawSrc === 'nfc' ? 'nfc' : rawSrc === 'qr' ? 'qr' : 'direct';

    if (link.allowedSource === 'nfc' && source === 'qr') {
      return res.status(403).send(
        renderStatusPage({
          title: 'Source Blocked',
          heading: 'NFC-Only Tag',
          label: link.label,
          message: 'This tag is configured to open only via NFC tap.',
          status: 403
        })
      );
    }
    if (link.allowedSource === 'qr' && source === 'nfc') {
      return res.status(403).send(
        renderStatusPage({
          title: 'Source Blocked',
          heading: 'QR-Only Tag',
          label: link.label,
          message: 'This tag is configured to open only via QR scan.',
          status: 403
        })
      );
    }

    const rawSettings = db.getSettingsRaw();
    const urlCheck = validateDestinationUrl(
      link.destinationUrl,
      rawSettings.allowed_destination_domains
    );
    if (!urlCheck.ok) {
      return res.status(403).send(
        renderStatusPage({
          title: 'Destination Blocked',
          heading: 'Website Blocked by Policy',
          label: link.label,
          message: urlCheck.error,
          status: 403
        })
      );
    }

    db.recordHit(link.code, source, urlCheck.normalizedUrl, req.headers['user-agent'] || '');

    if (link.redirectMode === 'verified') {
      return res.status(200).send(
        renderStatusPage({
          title: `Opening ${link.label}`,
          heading: 'Opening Configured Website',
          label: link.label,
          message: 'This NFC/QR tag opens only the destination URL set by the owner.',
          status: 200,
          destinationUrl: urlCheck.normalizedUrl
        })
      );
    }

    return res.redirect(302, urlCheck.normalizedUrl);
  }

  app.get('/r/:code', handleRedirect);
  app.get('/go/:code', handleRedirect);

  if (!shouldServeFrontend) {
    app.get('/', (_req, res) => {
      res.json({
        service: 'nfc-qr-backend',
        status: 'ok',
        health: '/health'
      });
    });
  }

  app.db = db;
  return app;
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';
  const app = createApp({ port: PORT });

  const server = http.createServer(app);
  server.listen(PORT, HOST, () => {
    const lans = getLanAddresses();
    console.log(`NFC & QR Backend running at http://localhost:${PORT}`);
    if (lans.length > 0) {
      console.log(`LAN URLs: ${lans.map((ip) => `http://${ip}:${PORT}`).join(', ')}`);
    }
  });
}

module.exports = { createApp };
