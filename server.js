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

function buildExpectedOrigins(req, db, port) {
  const raw = db.getSettingsRaw();
  const origins = new Set();
  const reqOrigin = normalizeOrigin(getRequestOrigin(req));
  if (reqOrigin) origins.add(reqOrigin);

  if (raw.canonical_origin) {
    const can = normalizeOrigin(raw.canonical_origin);
    if (can) origins.add(can);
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
        <span class="dest-label">Opening your configured website:</span>
        <div class="dest-url">${safeDest}</div>
      </div>
      <a class="btn" href="${safeDest}" rel="noopener noreferrer">Open Website Now &rarr;</a>
    `
    : `<a class="btn secondary" href="/">Open Tag Manager</a>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  ${redirectMeta}
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: radial-gradient(circle at top, #1b254b 0%, #0b1020 65%);
      color: #eef2ff;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: rgba(17, 24, 46, 0.9);
      border: 1px solid rgba(129, 140, 248, 0.25);
      border-radius: 20px;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
      text-align: center;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.03em;
      background: ${status >= 400 ? 'rgba(244, 63, 94, 0.16)' : 'rgba(16, 185, 129, 0.16)'};
      color: ${status >= 400 ? '#fda4af' : '#6ee7b7'};
      border: 1px solid ${status >= 400 ? 'rgba(244, 63, 94, 0.35)' : 'rgba(16, 185, 129, 0.35)'};
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 22px;
      line-height: 1.25;
    }
    .tag-name {
      font-size: 14px;
      color: #a5b4fc;
      margin-bottom: 10px;
      font-weight: 600;
    }
    p {
      margin: 0 0 20px;
      color: #cbd5e1;
      font-size: 14px;
      line-height: 1.5;
    }
    .dest-box {
      text-align: left;
      background: rgba(15, 23, 42, 0.85);
      border: 1px solid rgba(148, 163, 184, 0.2);
      border-radius: 12px;
      padding: 12px 14px;
      margin-bottom: 18px;
    }
    .dest-label {
      display: block;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #94a3b8;
      margin-bottom: 4px;
    }
    .dest-url {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      color: #93c5fd;
      word-break: break-all;
    }
    .btn {
      display: inline-block;
      width: 100%;
      padding: 12px 18px;
      border-radius: 12px;
      text-decoration: none;
      font-weight: 600;
      font-size: 14px;
      background: linear-gradient(135deg, #6366f1, #3b82f6);
      color: #ffffff;
    }
    .btn.secondary {
      background: rgba(148, 163, 184, 0.14);
      color: #e2e8f0;
      border: 1px solid rgba(148, 163, 184, 0.25);
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${status >= 400 ? 'Access Blocked' : 'Verified Redirect'}</div>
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
  const dbPath = options.dbPath || path.join(__dirname, 'data', 'nfc-qr.db');
  const seedDemo = options.seedDemo !== undefined ? options.seedDemo : true;
  const portHint = options.port || Number(process.env.PORT) || 3000;

  const db = createDatabase(dbPath, { seedDemo });
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));

  // Serve local jsQR library for offline/camera scanning
  const jsqrPath = path.join(__dirname, 'node_modules', 'jsqr', 'dist', 'jsQR.js');
  app.get('/vendor/jsQR.js', (_req, res) => {
    res.sendFile(jsqrPath);
  });

  app.use(express.static(path.join(__dirname, 'public')));

  function isAuthenticated(req) {
    const raw = db.getSettingsRaw();
    if (!raw.admin_pin_hash) return true;
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    return verifySessionToken(token, raw.session_secret);
  }

  function requireAdmin(req, res, next) {
    if (isAuthenticated(req)) return next();
    return res.status(401).json({
      error: 'Admin PIN required. Unlock the web app to modify links or write tags.',
      code: 'AUTH_REQUIRED'
    });
  }

  function getActiveBaseOrigin(req) {
    const raw = db.getSettingsRaw();
    if (raw.canonical_origin) {
      const normalized = normalizeOrigin(raw.canonical_origin);
      if (normalized) return normalized;
    }
    return getRequestOrigin(req);
  }

  // --- Auth Routes ---
  app.get('/api/auth/status', (req, res) => {
    const raw = db.getSettingsRaw();
    const pinEnabled = Boolean(raw.admin_pin_hash);
    res.json({
      pinEnabled,
      authenticated: isAuthenticated(req)
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const raw = db.getSettingsRaw();
    if (!raw.admin_pin_hash) {
      return res.json({ ok: true, pinEnabled: false, authenticated: true });
    }
    const pin = String(req.body?.pin || '');
    if (!verifyPin(pin, raw.admin_pin_hash)) {
      return res.status(401).json({ error: 'Incorrect Admin PIN.' });
    }
    const token = signSessionToken(raw.session_secret);
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 7}`
    );
    return res.json({ ok: true, pinEnabled: true, authenticated: true });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
    );
    res.json({ ok: true });
  });

  app.post('/api/auth/pin', requireAdmin, (req, res) => {
    const newPin = req.body?.newPin !== undefined ? String(req.body.newPin).trim() : '';
    if (!newPin) {
      db.setSetting('admin_pin_hash', '');
      res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
      );
      return res.json({ ok: true, pinEnabled: false, authenticated: true });
    }
    if (newPin.length < 4 || newPin.length > 32) {
      return res.status(400).json({ error: 'PIN must be between 4 and 32 characters.' });
    }
    db.setSetting('admin_pin_hash', hashPin(newPin));
    const raw = db.getSettingsRaw();
    const token = signSessionToken(raw.session_secret);
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 7}`
    );
    return res.json({ ok: true, pinEnabled: true, authenticated: true });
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

    // 1. Check if this existing QR payload is already mapped to a link on this website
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

    // 2. Check if it's a managed /r/<code> URL from this website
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
      return res.status(400).json({ error: 'Connect QR only encodes this web app origin.' });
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
          message: 'This NFC/QR tag is verified by your web app and opens only the destination URL you set.',
          status: 200,
          destinationUrl: urlCheck.normalizedUrl
        })
      );
    }

    return res.redirect(302, urlCheck.normalizedUrl);
  }

  app.get('/r/:code', handleRedirect);
  app.get('/go/:code', handleRedirect);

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
    console.log(`NFC & QR Rewriter running at http://localhost:${PORT}`);
    if (lans.length > 0) {
      console.log(`LAN URLs: ${lans.map((ip) => `http://${ip}:${PORT}`).join(', ')}`);
    }
  });
}

module.exports = { createApp };
