const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function createDatabase(dbPath, options = {}) {
  const { seedDemo = true } = options;

  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS links (
      code TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      destination_url TEXT NOT NULL,
      nfc_uid TEXT DEFAULT NULL,
      mapped_qr_value TEXT DEFAULT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      redirect_mode TEXT NOT NULL DEFAULT 'instant',
      allowed_source TEXT NOT NULL DEFAULT 'both',
      notes TEXT NOT NULL DEFAULT '',
      scan_count INTEGER NOT NULL DEFAULT 0,
      nfc_hits INTEGER NOT NULL DEFAULT 0,
      qr_hits INTEGER NOT NULL DEFAULT 0,
      last_hit_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS link_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      old_url TEXT,
      new_url TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'web-app',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      source TEXT NOT NULL,
      destination_url TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const columns = db.prepare('PRAGMA table_info(links)').all();
  if (!columns.some((c) => c.name === 'mapped_qr_value')) {
    db.exec('ALTER TABLE links ADD COLUMN mapped_qr_value TEXT DEFAULT NULL;');
  }

  const defaultSettings = {
    strict_site_only: 'true',
    allowed_destination_domains: '',
    default_redirect_mode: 'instant',
    canonical_origin: '',
    admin_pin_hash: '',
    session_secret: crypto.randomBytes(32).toString('hex')
  };

  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const [k, v] of Object.entries(defaultSettings)) {
    insertSetting.run(k, v);
  }

  if (seedDemo) {
    const row = db.prepare('SELECT COUNT(*) AS count FROM links').get();
    if (row.count === 0) {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO links (
          code, label, destination_url, nfc_uid, active, redirect_mode,
          allowed_source, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'welcome-tag',
        'Sample NFC + QR Tag',
        'https://example.com',
        null,
        1,
        'verified',
        'both',
        'Edit this destination link anytime. Your printed QR and written NFC tag stay the same!',
        now,
        now
      );
      db.prepare(`
        INSERT INTO link_history (code, old_url, new_url, action, actor, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('welcome-tag', null, 'https://example.com', 'created', 'system', now);
    }
  }

  function getSettingsRaw() {
    const rows = db.prepare('SELECT key, value FROM settings').all();
    const map = {};
    for (const r of rows) {
      map[r.key] = r.value;
    }
    return map;
  }

  function getPublicSettings() {
    const raw = getSettingsRaw();
    return {
      strictSiteOnly: raw.strict_site_only === 'true',
      allowedDestinationDomains: raw.allowed_destination_domains || '',
      defaultRedirectMode: raw.default_redirect_mode || 'instant',
      canonicalOrigin: raw.canonical_origin || '',
      pinEnabled: Boolean(raw.admin_pin_hash && raw.admin_pin_hash.length > 0)
    };
  }

  function setSetting(key, value) {
    db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  function formatLink(row) {
    if (!row) return null;
    return {
      code: row.code,
      label: row.label,
      destinationUrl: row.destination_url,
      nfcUid: row.nfc_uid,
      mappedQrValue: row.mapped_qr_value || null,
      active: row.active === 1,
      redirectMode: row.redirect_mode,
      allowedSource: row.allowed_source,
      notes: row.notes || '',
      scanCount: row.scan_count,
      nfcHits: row.nfc_hits,
      qrHits: row.qr_hits,
      lastHitAt: row.last_hit_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function listLinks(search = '') {
    let rows;
    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      rows = db.prepare(`
        SELECT * FROM links
        WHERE code LIKE ? OR label LIKE ? OR destination_url LIKE ? OR COALESCE(nfc_uid, '') LIKE ? OR COALESCE(mapped_qr_value, '') LIKE ?
        ORDER BY updated_at DESC
      `).all(q, q, q, q, q);
    } else {
      rows = db.prepare('SELECT * FROM links ORDER BY updated_at DESC').all();
    }
    return rows.map(formatLink);
  }

  function getLink(code) {
    const row = db.prepare('SELECT * FROM links WHERE code = ?').get(code);
    return formatLink(row);
  }

  function getLinkByNfcUid(uid) {
    if (!uid) return null;
    const row = db.prepare('SELECT * FROM links WHERE LOWER(nfc_uid) = LOWER(?)').get(uid.trim());
    return formatLink(row);
  }

  function getLinkByQrValue(qrValue) {
    if (!qrValue) return null;
    const trimmed = String(qrValue).trim();
    if (!trimmed) return null;
    const row = db.prepare('SELECT * FROM links WHERE mapped_qr_value = ?').get(trimmed);
    return formatLink(row);
  }

  function createLink({
    code,
    label,
    destinationUrl,
    nfcUid = null,
    mappedQrValue = null,
    active = true,
    redirectMode = 'instant',
    allowedSource = 'both',
    notes = ''
  }) {
    const now = new Date().toISOString();
    const cleanUid = nfcUid && String(nfcUid).trim() ? String(nfcUid).trim() : null;
    const cleanQr = mappedQrValue && String(mappedQrValue).trim() ? String(mappedQrValue).trim() : null;
    db.prepare(`
      INSERT INTO links (
        code, label, destination_url, nfc_uid, mapped_qr_value, active, redirect_mode,
        allowed_source, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      code,
      label,
      destinationUrl,
      cleanUid,
      cleanQr,
      active ? 1 : 0,
      redirectMode,
      allowedSource,
      notes,
      now,
      now
    );

    db.prepare(`
      INSERT INTO link_history (code, old_url, new_url, action, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(code, null, destinationUrl, 'created', 'web-app', now);

    return getLink(code);
  }

  function updateLink(code, patch) {
    const existing = getLink(code);
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextLabel = patch.label !== undefined ? String(patch.label).trim() : existing.label;
    const nextUrl = patch.destinationUrl !== undefined ? patch.destinationUrl : existing.destinationUrl;
    const nextUid =
      patch.nfcUid !== undefined
        ? patch.nfcUid && String(patch.nfcUid).trim()
          ? String(patch.nfcUid).trim()
          : null
        : existing.nfcUid;
    const nextMappedQr =
      patch.mappedQrValue !== undefined
        ? patch.mappedQrValue && String(patch.mappedQrValue).trim()
          ? String(patch.mappedQrValue).trim()
          : null
        : existing.mappedQrValue;
    const nextActive = patch.active !== undefined ? Boolean(patch.active) : existing.active;
    const nextMode = patch.redirectMode !== undefined ? patch.redirectMode : existing.redirectMode;
    const nextSource = patch.allowedSource !== undefined ? patch.allowedSource : existing.allowedSource;
    const nextNotes = patch.notes !== undefined ? String(patch.notes) : existing.notes;

    db.prepare(`
      UPDATE links
      SET label = ?, destination_url = ?, nfc_uid = ?, mapped_qr_value = ?, active = ?,
          redirect_mode = ?, allowed_source = ?, notes = ?, updated_at = ?
      WHERE code = ?
    `).run(
      nextLabel,
      nextUrl,
      nextUid,
      nextMappedQr,
      nextActive ? 1 : 0,
      nextMode,
      nextSource,
      nextNotes,
      now,
      code
    );

    if (nextUrl !== existing.destinationUrl) {
      db.prepare(`
        INSERT INTO link_history (code, old_url, new_url, action, actor, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(code, existing.destinationUrl, nextUrl, 'rewritten', 'web-app', now);
    } else if (nextUid !== existing.nfcUid && nextUid) {
      db.prepare(`
        INSERT INTO link_history (code, old_url, new_url, action, actor, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(code, existing.destinationUrl, nextUrl, `nfc_bound:${nextUid}`, 'web-app', now);
    } else if (nextActive !== existing.active) {
      db.prepare(`
        INSERT INTO link_history (code, old_url, new_url, action, actor, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        code,
        existing.destinationUrl,
        nextUrl,
        nextActive ? 'enabled' : 'paused',
        'web-app',
        now
      );
    }

    return getLink(code);
  }

  function deleteLink(code) {
    const existing = getLink(code);
    if (!existing) return false;
    db.prepare('DELETE FROM links WHERE code = ?').run(code);
    db.prepare('DELETE FROM link_history WHERE code = ?').run(code);
    db.prepare('DELETE FROM hit_logs WHERE code = ?').run(code);
    return true;
  }

  function recordHit(code, source, destinationUrl, userAgent = '') {
    const now = new Date().toISOString();
    const isNfc = source === 'nfc';
    const isQr = source === 'qr';
    db.prepare(`
      UPDATE links
      SET scan_count = scan_count + 1,
          nfc_hits = nfc_hits + ?,
          qr_hits = qr_hits + ?,
          last_hit_at = ?
      WHERE code = ?
    `).run(isNfc ? 1 : 0, isQr ? 1 : 0, now, code);

    db.prepare(`
      INSERT INTO hit_logs (code, source, destination_url, user_agent, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(code, source, destinationUrl, String(userAgent).slice(0, 240), now);
  }

  function getLinkHistory(code, limit = 25) {
    return db.prepare(`
      SELECT id, code, old_url AS oldUrl, new_url AS newUrl, action, actor, created_at AS createdAt
      FROM link_history
      WHERE code = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(code, limit);
  }

  function getRecentHits(code = null, limit = 30) {
    if (code) {
      return db.prepare(`
        SELECT id, code, source, destination_url AS destinationUrl, user_agent AS userAgent, created_at AS createdAt
        FROM hit_logs
        WHERE code = ?
        ORDER BY id DESC
        LIMIT ?
      `).all(code, limit);
    }
    return db.prepare(`
      SELECT id, code, source, destination_url AS destinationUrl, user_agent AS userAgent, created_at AS createdAt
      FROM hit_logs
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);
  }

  function close() {
    db.close();
  }

  return {
    db,
    getSettingsRaw,
    getPublicSettings,
    setSetting,
    listLinks,
    getLink,
    getLinkByNfcUid,
    getLinkByQrValue,
    createLink,
    updateLink,
    deleteLink,
    recordHit,
    getLinkHistory,
    getRecentHits,
    close
  };
}

module.exports = { createDatabase };
