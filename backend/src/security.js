const crypto = require('node:crypto');

const CODE_REGEX = /^[a-zA-Z0-9_-]{2,40}$/;

function generateTagCode(prefix = 'tag') {
  const randomPart = crypto.randomBytes(4).toString('hex').slice(0, 6);
  return `${prefix}-${randomPart}`;
}

function sanitizeCode(rawCode) {
  if (rawCode === undefined || rawCode === null || String(rawCode).trim() === '') {
    return { ok: true, code: generateTagCode() };
  }
  const trimmed = String(rawCode).trim();
  if (!CODE_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: 'Tag code must be 2-40 characters using only letters, numbers, "-" or "_".'
    };
  }
  return { ok: true, code: trimmed };
}

function parseAllowedDomains(raw) {
  if (Array.isArray(raw)) {
    return raw.map((d) => String(d).trim().toLowerCase()).filter(Boolean);
  }
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[\n,]+/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

function hostnameMatchesPattern(hostname, pattern) {
  const host = hostname.toLowerCase();
  const pat = pattern.toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  if (!pat) return false;
  if (pat.startsWith('*.')) {
    const base = pat.slice(2);
    return host === base || host.endsWith(`.${base}`);
  }
  return host === pat || host.endsWith(`.${pat}`);
}

function validateDestinationUrl(rawUrl, allowedDomains = []) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, error: 'Destination URL is required.' };
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Please enter a valid URL including https:// or http://.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// destination URLs are permitted.' };
  }

  const domains = parseAllowedDomains(allowedDomains);
  if (domains.length > 0) {
    const matched = domains.some((pattern) => hostnameMatchesPattern(parsed.hostname, pattern));
    if (!matched) {
      return {
        ok: false,
        error: `Destination host "${parsed.hostname}" is not in the allowed websites list (${domains.join(', ')}).`
      };
    }
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    hostname: parsed.hostname.toLowerCase()
  };
}

function normalizeOrigin(originStr) {
  if (!originStr || typeof originStr !== 'string') return null;
  try {
    const u = new URL(originStr.trim());
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function verifyManagedLink(rawInput, expectedOrigins = []) {
  if (!rawInput || typeof rawInput !== 'string') {
    return { isOwned: false, reason: 'Empty QR or NFC payload.' };
  }
  const trimmed = rawInput.trim();

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      isOwned: false,
      reason: 'Scanned payload is not a valid URL from this website.',
      rawValue: trimmed
    };
  }

  const scannedOrigin = `${parsed.protocol}//${parsed.host}`.toLowerCase();
  const normalizedExpected = expectedOrigins
    .map(normalizeOrigin)
    .filter(Boolean);

  if (!normalizedExpected.includes(scannedOrigin)) {
    return {
      isOwned: false,
      reason: `Blocked external website (${parsed.origin}). Only links from your website are allowed.`,
      rawValue: trimmed,
      scannedOrigin: parsed.origin
    };
  }

  const match = parsed.pathname.match(/^\/r\/([a-zA-Z0-9_-]{2,40})\/?$/);
  if (!match) {
    return {
      isOwned: false,
      reason: 'URL matches this domain, but is not a managed /r/<code> tag link.',
      rawValue: trimmed,
      scannedOrigin: parsed.origin
    };
  }

  return {
    isOwned: true,
    code: match[1],
    sourceHint: parsed.searchParams.get('src') || null,
    url: parsed.toString(),
    origin: parsed.origin
  };
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPin(pin, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = crypto.scryptSync(String(pin), salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function signSessionToken(secret, ttlMs = 1000 * 60 * 60 * 24 * 7) {
  const payload = {
    iat: Date.now(),
    exp: Date.now() + ttlMs
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return false;
  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return false;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return false;

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' && payload.exp > Date.now();
  } catch {
    return false;
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

module.exports = {
  generateTagCode,
  sanitizeCode,
  parseAllowedDomains,
  validateDestinationUrl,
  normalizeOrigin,
  verifyManagedLink,
  hashPin,
  verifyPin,
  signSessionToken,
  verifySessionToken,
  escapeHtml
};
