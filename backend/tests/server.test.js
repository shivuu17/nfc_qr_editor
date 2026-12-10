const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../server');

async function startTestServer() {
  const app = createApp({ dbPath: ':memory:', seedDemo: false, port: 0 });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    app,
    server,
    baseUrl,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      app.db.close();
    }
  };
}

test('creates, rewrites, redirects, and tracks NFC vs QR hits', async () => {
  const srv = await startTestServer();
  try {
    const createRes = await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'desk-1',
        label: 'Reception Desk',
        destinationUrl: 'https://first.example.com/welcome',
        redirectMode: 'instant'
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.link.code, 'desk-1');
    assert.equal(created.link.destinationUrl, 'https://first.example.com/welcome');

    const qrHit = await fetch(`${srv.baseUrl}/r/desk-1?src=qr`, { redirect: 'manual' });
    assert.equal(qrHit.status, 302);
    assert.equal(qrHit.headers.get('location'), 'https://first.example.com/welcome');

    const patchRes = await fetch(`${srv.baseUrl}/api/links/desk-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        destinationUrl: 'https://second.example.com/menu',
        nfcUid: '04:AB:CD:12'
      })
    });
    assert.equal(patchRes.status, 200);

    const nfcHit = await fetch(`${srv.baseUrl}/r/desk-1?src=nfc`, { redirect: 'manual' });
    assert.equal(nfcHit.status, 302);
    assert.equal(nfcHit.headers.get('location'), 'https://second.example.com/menu');

    const detailRes = await fetch(`${srv.baseUrl}/api/links/desk-1`);
    const detail = await detailRes.json();
    assert.equal(detail.link.scanCount, 2);
    assert.equal(detail.link.qrHits, 1);
    assert.equal(detail.link.nfcHits, 1);
    assert.equal(detail.history.length, 2);
    assert.equal(detail.history[0].action, 'rewritten');

    const uidRes = await fetch(`${srv.baseUrl}/api/links/by-uid/04:ab:cd:12`);
    assert.equal(uidRes.status, 200);
    const uidBody = await uidRes.json();
    assert.equal(uidBody.link.code, 'desk-1');
  } finally {
    await srv.close();
  }
});

test('enforces My Website Only and existing QR mapping', async () => {
  const srv = await startTestServer();
  try {
    await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'my-tag',
        label: 'My Tag',
        destinationUrl: 'https://mysite.example/home'
      })
    });

    const okScan = await fetch(`${srv.baseUrl}/api/verify-scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: `${srv.baseUrl}/r/my-tag?src=qr` })
    });
    const okData = await okScan.json();
    assert.equal(okData.allowed, true);
    assert.equal(okData.isOwned, true);
    assert.equal(okData.link.code, 'my-tag');

    const extScan = await fetch(`${srv.baseUrl}/api/verify-scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: 'https://other-site.com/r/my-tag' })
    });
    const extData = await extScan.json();
    assert.equal(extData.allowed, false);
    assert.equal(extData.isOwned, false);
    assert.equal(extData.canMapExistingQr, true);

    const existingQrPayload = 'https://old-printed-card.example/id-99';
    const mapRes = await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'printed-card',
        label: 'Printed Card QR',
        destinationUrl: 'https://my-chosen-site.example/profile',
        mappedQrValue: existingQrPayload
      })
    });
    assert.equal(mapRes.status, 201);

    const mappedScan = await fetch(`${srv.baseUrl}/api/verify-scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: existingQrPayload, source: 'qr' })
    });
    const mappedData = await mappedScan.json();
    assert.equal(mappedData.allowed, true);
    assert.equal(mappedData.matchedBy, 'existing_qr');
    assert.equal(mappedData.link.code, 'printed-card');
    assert.equal(mappedData.link.destinationUrl, 'https://my-chosen-site.example/profile');
  } finally {
    await srv.close();
  }
});

test('validates URLs, domain allowlist, source locks, and paused state', async () => {
  const srv = await startTestServer();
  try {
    const xssRes = await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'bad-url',
        label: 'Bad',
        destinationUrl: 'javascript:alert(1)'
      })
    });
    assert.equal(xssRes.status, 400);

    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowedDestinationDomains: 'mybrand.com, *.mybrand.com'
      })
    });

    const blockedDomain = await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'unallowed',
        label: 'Other',
        destinationUrl: 'https://unrelated.org/page'
      })
    });
    assert.equal(blockedDomain.status, 400);

    const okDomain = await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'brand-nfc',
        label: 'Brand NFC',
        destinationUrl: 'https://shop.mybrand.com/item',
        allowedSource: 'nfc'
      })
    });
    assert.equal(okDomain.status, 201);

    const qrAttempt = await fetch(`${srv.baseUrl}/r/brand-nfc?src=qr`, { redirect: 'manual' });
    assert.equal(qrAttempt.status, 403);

    const nfcAttempt = await fetch(`${srv.baseUrl}/r/brand-nfc?src=nfc`, { redirect: 'manual' });
    assert.equal(nfcAttempt.status, 302);

    await fetch(`${srv.baseUrl}/api/links/brand-nfc`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false })
    });
    const pausedAttempt = await fetch(`${srv.baseUrl}/r/brand-nfc?src=nfc`, { redirect: 'manual' });
    assert.equal(pausedAttempt.status, 403);
  } finally {
    await srv.close();
  }
});

test('serves QR SVG/PNG, health endpoint, CORS, and cookie + Bearer PIN auth', async () => {
  const srv = await startTestServer();
  try {
    const healthRes = await fetch(`${srv.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);

    const corsRes = await fetch(`${srv.baseUrl}/api/info`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://my-frontend.vercel.app' }
    });
    assert.equal(corsRes.status, 204);
    assert.equal(corsRes.headers.get('access-control-allow-origin'), 'https://my-frontend.vercel.app');

    await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'pin-tag',
        label: 'Protected Tag',
        destinationUrl: 'https://example.com/protected'
      })
    });

    const svgRes = await fetch(`${srv.baseUrl}/api/links/pin-tag/qr?format=svg`);
    assert.equal(svgRes.status, 200);
    assert.ok((await svgRes.text()).includes('<svg'));

    const pngRes = await fetch(`${srv.baseUrl}/api/links/pin-tag/qr?format=png`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');

    const jsqrRes = await fetch(`${srv.baseUrl}/vendor/jsQR.js`);
    assert.equal(jsqrRes.status, 200);

    const pinRes = await fetch(`${srv.baseUrl}/api/auth/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPin: '4321' })
    });
    assert.equal(pinRes.status, 200);

    const unauthCreate = await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'blocked',
        label: 'Blocked',
        destinationUrl: 'https://example.com'
      })
    });
    assert.equal(unauthCreate.status, 401);

    const publicRedirect = await fetch(`${srv.baseUrl}/r/pin-tag?src=qr`, { redirect: 'manual' });
    assert.equal(publicRedirect.status, 302);
    assert.equal(publicRedirect.headers.get('location'), 'https://example.com/protected');

    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '4321' })
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.ok(loginBody.token);

    // Bearer token auth works across Vercel <-> Render without third-party cookies
    const bearerCreate = await fetch(`${srv.baseUrl}/api/links`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginBody.token}`
      },
      body: JSON.stringify({
        code: 'bearer-ok',
        label: 'Bearer Allowed',
        destinationUrl: 'https://example.com/ok'
      })
    });
    assert.equal(bearerCreate.status, 201);
  } finally {
    await srv.close();
  }
});
