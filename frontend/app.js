(() => {
  'use strict';

  const state = {
    info: null,
    links: [],
    editingCode: null,
    selectedScanLink: null,
    pendingRawQr: null,
    cameraStream: null,
    cameraTimer: null,
    scanningPaused: false,
    nfcAbortController: null,
    lastReadNfcUid: null
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    $('#toast-container').appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  function getApiBase() {
    const saved = (localStorage.getItem('nfc_qr_api_base') || '').trim();
    const configured = (window.APP_CONFIG?.API_BASE_URL || '').trim();
    return (saved || configured).replace(/\/+$/, '');
  }

  function apiUrl(path) {
    const base = getApiBase();
    return base ? `${base}${path}` : path;
  }

  function getAuthToken() {
    return sessionStorage.getItem('nfc_qr_token') || '';
  }

  function setAuthToken(token) {
    if (token) sessionStorage.setItem('nfc_qr_token', token);
    else sessionStorage.removeItem('nfc_qr_token');
  }

  async function api(url, options = {}) {
    const token = getAuthToken();
    const res = await fetch(apiUrl(url), {
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {})
      },
      ...options
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    if (!res.ok) {
      const err = new Error(data?.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.code = data?.code;
      throw err;
    }
    return data;
  }

  // --- Tabs ---
  function switchTab(tabName) {
    $$('.tab').forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('.panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tabName}`);
    });
    if (tabName !== 'scan-qr') stopCameraScanner();
  }

  $$('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // --- Modal ---
  function openModal(title, html) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = html;
    $('#modal-backdrop').classList.remove('hidden');
  }

  function closeModal() {
    $('#modal-backdrop').classList.add('hidden');
    $('#modal-body').innerHTML = '';
  }

  let backdropDown = null;
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-backdrop').addEventListener('mousedown', (e) => {
    backdropDown = e.target;
  });
  $('#modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('#modal-backdrop') && backdropDown === $('#modal-backdrop')) {
      closeModal();
    }
    backdropDown = null;
  });

  // --- App Info & Auth ---
  async function refreshInfo() {
    const info = await api('/api/info');
    state.info = info;

    const lockBadge = $('#badge-site-lock');
    if (info.settings.strictSiteOnly) {
      lockBadge.textContent = 'My website only';
      lockBadge.className = 'badge badge-green';
    } else {
      lockBadge.textContent = 'All URLs allowed';
      lockBadge.className = 'badge badge-amber';
    }

    const authBtn = $('#btn-auth-action');
    const lockedBanner = $('#locked-banner');
    if (!info.auth.pinEnabled) {
      authBtn.textContent = 'Set PIN';
      lockedBanner.classList.add('hidden');
    } else if (info.auth.authenticated) {
      authBtn.textContent = 'Lock';
      lockedBanner.classList.add('hidden');
    } else {
      authBtn.textContent = 'Unlock';
      lockedBanner.classList.remove('hidden');
    }
  }

  function showLoginModal() {
    openModal(
      'Unlock',
      `
      <form id="modal-login-form" class="stack">
        <div class="field">
          <label for="modal-pin-input">Enter Admin PIN</label>
          <input id="modal-pin-input" type="password" required placeholder="PIN">
        </div>
        <button class="btn btn-primary" type="submit">Unlock</button>
      </form>
      `
    );
    $('#modal-pin-input').focus();
    $('#modal-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const loginRes = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ pin: $('#modal-pin-input').value })
        });
        if (loginRes.token) setAuthToken(loginRes.token);
        closeModal();
        await refreshInfo();
        toast('Unlocked', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  $('#btn-unlock-banner').addEventListener('click', showLoginModal);
  $('#btn-auth-action').addEventListener('click', async () => {
    if (!state.info) return;
    if (!state.info.auth.pinEnabled) {
      openSettingsModal();
      return;
    }
    if (state.info.auth.authenticated) {
      await api('/api/auth/logout', { method: 'POST' });
      setAuthToken('');
      await refreshInfo();
      toast('Locked');
    } else {
      showLoginModal();
    }
  });

  // --- Phone QR Modal ---
  $('#btn-mobile-connect').addEventListener('click', () => {
    const info = state.info;
    if (!info) return;
    const url = info.lanUrls[0] || window.location.origin;
    openModal(
      'Open on Phone',
      `
      <div class="stack">
        <div class="qr-modal-card">
          <div>Scan with your phone camera</div>
          <img src="${esc(apiUrl(`/api/connect-qr?url=${encodeURIComponent(url)}`))}" alt="Phone QR">
          <code>${esc(url)}</code>
        </div>
        <div class="muted">
          For Android USB NFC testing: run <code>adb reverse tcp:3000 tcp:3000</code> and open <code>http://localhost:3000</code>.
        </div>
      </div>
      `
    );
  });

  // --- Settings Modal ---
  function openSettingsModal() {
    const s = state.info?.settings || {};
    const currentApiBase = getApiBase();
    openModal(
      'Settings',
      `
      <form id="modal-settings-form" class="stack">
        <div class="field">
          <label for="set-api-base">Render Backend URL <span class="muted">(blank = same origin)</span></label>
          <input id="set-api-base" type="url" value="${esc(currentApiBase)}" placeholder="https://your-backend.onrender.com">
        </div>
        <label class="toggle-row">
          <div>
            <strong>My website only</strong>
            <div class="muted">Only allow QR and NFC links from this website</div>
          </div>
          <input id="set-strict-site" type="checkbox" ${s.strictSiteOnly ? 'checked' : ''}>
        </label>
        <div class="field">
          <label for="set-allowed-domains">Allowed destination websites (optional)</label>
          <input id="set-allowed-domains" type="text" value="${esc(s.allowedDestinationDomains || '')}" placeholder="e.g. mysite.com, *.mysite.com">
        </div>
        <div class="field">
          <label for="set-canonical-origin">Public website URL (optional)</label>
          <input id="set-canonical-origin" type="url" value="${esc(s.canonicalOrigin || '')}" placeholder="https://tags.mysite.com">
        </div>
        <button class="btn btn-primary" type="submit">Save Settings</button>
      </form>
      <hr style="border:none;border-top:1px solid var(--border);margin:16px 0;">
      <form id="modal-pin-form" class="stack">
        <div class="field">
          <label for="set-pin-input">Admin PIN (4+ chars, leave blank to remove)</label>
          <div class="row-gap" style="margin-top:0;">
            <input id="set-pin-input" type="password" minlength="4" maxlength="32" placeholder="New PIN">
            <button class="btn btn-secondary" type="submit">Save PIN</button>
          </div>
        </div>
      </form>
      `
    );

    $('#modal-settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const nextApiBase = $('#set-api-base').value.trim().replace(/\/+$/, '');
      if (nextApiBase) localStorage.setItem('nfc_qr_api_base', nextApiBase);
      else localStorage.removeItem('nfc_qr_api_base');
      try {
        await api('/api/settings', {
          method: 'PATCH',
          body: JSON.stringify({
            strictSiteOnly: $('#set-strict-site').checked,
            allowedDestinationDomains: $('#set-allowed-domains').value,
            canonicalOrigin: $('#set-canonical-origin').value.trim()
          })
        });
        await refreshInfo();
        await loadLinks($('#search-links').value);
        closeModal();
        toast('Settings saved', 'success');
      } catch (err) {
        if (err.code === 'AUTH_REQUIRED') showLoginModal();
        toast(err.message, 'error');
      }
    });

    $('#modal-pin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const newPin = $('#set-pin-input').value.trim();
        const pinRes = await api('/api/auth/pin', {
          method: 'POST',
          body: JSON.stringify({ newPin })
        });
        setAuthToken(pinRes.token || '');
        await refreshInfo();
        closeModal();
        toast(newPin ? 'PIN saved' : 'PIN removed', 'success');
      } catch (err) {
        if (err.code === 'AUTH_REQUIRED') showLoginModal();
        toast(err.message, 'error');
      }
    });
  }

  $('#btn-open-settings').addEventListener('click', openSettingsModal);

  // --- Links List ---
  async function loadLinks(query = '') {
    const data = await api(`/api/links?q=${encodeURIComponent(query)}`);
    state.links = data.links;
    renderLinksList();
    populateNfcSelect();
  }

  function populateNfcSelect() {
    const sel = $('#nfc-write-select');
    const prev = sel.value;
    if (state.links.length === 0) {
      sel.innerHTML = '<option value="">No links yet</option>';
      return;
    }
    sel.innerHTML = state.links
      .map((l) => `<option value="${esc(l.code)}">${esc(l.label)} (/r/${esc(l.code)})</option>`)
      .join('');
    if (prev && state.links.some((l) => l.code === prev)) sel.value = prev;
  }

  function renderLinksList() {
    const box = $('#links-list');
    if (state.links.length === 0) {
      box.innerHTML = '<div class="empty-msg">No links yet. Add one above.</div>';
      return;
    }

    box.innerHTML = state.links
      .map((link) => {
        const editing = state.editingCode === link.code;
        return `
          <div class="link-card">
            <div class="link-row">
              <div class="link-info">
                <div class="link-title">${esc(link.label)}</div>
                <a class="link-dest" href="${esc(link.destinationUrl)}" target="_blank" rel="noopener noreferrer">
                  ${esc(link.destinationUrl)}
                </a>
                <div class="link-meta">
                  <code>/r/${esc(link.code)}</code>
                  ${link.mappedQrValue ? '<span class="badge">Existing QR mapped</span>' : ''}
                  <span>${link.scanCount} opens</span>
                </div>
              </div>
              <div class="link-actions">
                <button class="btn btn-primary btn-sm" data-action="edit" data-code="${esc(link.code)}">
                  ${editing ? 'Close' : 'Change URL'}
                </button>
                <button class="btn btn-secondary btn-sm" data-action="qr" data-code="${esc(link.code)}">QR</button>
                <button class="btn btn-secondary btn-sm" data-action="nfc" data-code="${esc(link.code)}">Write NFC</button>
                <button class="btn btn-danger btn-sm" data-action="delete" data-code="${esc(link.code)}">Delete</button>
              </div>
            </div>
            ${
              editing
                ? `
              <form class="inline-edit" data-code="${esc(link.code)}">
                <div class="inline-edit-fields">
                  <div class="field">
                    <label>Name</label>
                    <input name="label" type="text" required value="${esc(link.label)}">
                  </div>
                  <div class="field" style="flex:2;">
                    <label>Website URL</label>
                    <input name="destinationUrl" type="url" required value="${esc(link.destinationUrl)}">
                  </div>
                  <button class="btn btn-primary btn-sm" type="submit">Save</button>
                  <button class="btn btn-secondary btn-sm" data-action="cancel-edit" type="button">Cancel</button>
                </div>
              </form>
            `
                : ''
            }
          </div>
        `;
      })
      .join('');
  }

  $('#search-links').addEventListener('input', (e) => {
    loadLinks(e.target.value).catch((err) => toast(err.message, 'error'));
  });

  $('#form-create-link').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/links', {
        method: 'POST',
        body: JSON.stringify({
          label: $('#create-label').value.trim(),
          destinationUrl: $('#create-dest').value.trim()
        })
      });
      e.target.reset();
      await loadLinks($('#search-links').value);
      toast(`Added "${res.link.label}"`, 'success');
    } catch (err) {
      if (err.code === 'AUTH_REQUIRED') showLoginModal();
      toast(err.message, 'error');
    }
  });

  $('#links-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, code } = btn.dataset;

    if (action === 'cancel-edit') {
      state.editingCode = null;
      renderLinksList();
      return;
    }

    const link = state.links.find((l) => l.code === code);
    if (!link) return;

    if (action === 'edit') {
      state.editingCode = state.editingCode === code ? null : code;
      renderLinksList();
      if (state.editingCode === code) {
        const input = $('#links-list .inline-edit input[name="destinationUrl"]');
        if (input) input.focus();
      }
    } else if (action === 'qr') {
      openQrModal(link);
    } else if (action === 'nfc') {
      $('#nfc-write-select').value = code;
      switchTab('nfc');
    } else if (action === 'delete') {
      if (!confirm(`Delete "${link.label}"?`)) return;
      try {
        await api(`/api/links/${encodeURIComponent(code)}`, { method: 'DELETE' });
        if (state.editingCode === code) state.editingCode = null;
        await loadLinks($('#search-links').value);
        toast('Deleted', 'success');
      } catch (err) {
        if (err.code === 'AUTH_REQUIRED') showLoginModal();
        toast(err.message, 'error');
      }
    }
  });

  $('#links-list').addEventListener('submit', async (e) => {
    const form = e.target.closest('.inline-edit');
    if (!form) return;
    e.preventDefault();
    const code = form.dataset.code;
    try {
      await api(`/api/links/${encodeURIComponent(code)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          label: form.elements.label.value.trim(),
          destinationUrl: form.elements.destinationUrl.value.trim()
        })
      });
      state.editingCode = null;
      await loadLinks($('#search-links').value);
      toast('Saved new URL', 'success');
    } catch (err) {
      if (err.code === 'AUTH_REQUIRED') showLoginModal();
      toast(err.message, 'error');
    }
  });

  function openQrModal(link) {
    const svgUrl = apiUrl(`/api/links/${encodeURIComponent(link.code)}/qr?format=svg&size=320`);
    const pngUrl = apiUrl(`/api/links/${encodeURIComponent(link.code)}/qr?format=png&size=512`);
    openModal(
      link.label,
      `
      <div class="qr-modal-card">
        <strong>${esc(link.label)}</strong>
        <img src="${svgUrl}" alt="QR Code">
        <code class="code-block">${esc(link.qrUrl)}</code>
        <div class="muted" style="margin-top:6px;">Opens: ${esc(link.destinationUrl)}</div>
      </div>
      <div class="btn-group no-print">
        <a class="btn btn-primary" href="${pngUrl}" download="${esc(link.code)}-qr.png">Download PNG</a>
        <button class="btn btn-secondary" id="btn-copy-qr" type="button">Copy Link</button>
        <button class="btn btn-text" id="btn-print-qr" type="button">Print</button>
      </div>
      `
    );
    $('#btn-copy-qr').addEventListener('click', async () => {
      await navigator.clipboard.writeText(link.qrUrl);
      toast('Copied link', 'success');
    });
    $('#btn-print-qr').addEventListener('click', () => window.print());
  }

  // --- Scan QR -> NFC ---
  async function handleScannedQrPayload(rawPayload) {
    if (!rawPayload) return;
    $('#manual-qr-input').value = rawPayload;
    const pill = $('#scan-status-pill');
    $('#scan-empty-state').classList.add('hidden');
    $('#scan-blocked-box').classList.add('hidden');
    $('#scan-verified-box').classList.add('hidden');
    state.pendingRawQr = null;

    try {
      const res = await api('/api/verify-scan', {
        method: 'POST',
        body: JSON.stringify({ payload: rawPayload, source: 'qr' })
      });

      if (!res.allowed || !res.link) {
        state.selectedScanLink = null;
        state.pendingRawQr = rawPayload;
        pill.textContent = 'Not mapped';
        pill.className = 'badge badge-amber';
        $('#scan-blocked-box').classList.remove('hidden');
        $('#scan-blocked-reason').textContent = res.reason || 'This QR is not mapped on your website yet.';
        $('#scan-blocked-raw').textContent = rawPayload;
        $('#map-qr-label').value = '';
        $('#map-qr-dest').value = '';
        toast('QR not mapped yet — set a link below', 'info');
        return;
      }

      const link = res.link;
      state.selectedScanLink = link;
      pill.textContent = res.matchedBy === 'existing_qr' ? 'Mapped QR' : 'Verified';
      pill.className = 'badge badge-green';
      $('#scan-verified-box').classList.remove('hidden');
      $('#sv-label').textContent = link.label;
      $('#sv-managed-url').textContent = `${link.managedUrl} -> ${link.destinationUrl}`;
      $('#sv-dest-input').value = link.destinationUrl;
      $('#btn-scan-open-set-url').href = link.qrUrl;
      $('#scan-nfc-feedback').textContent = '';
      toast(`Found "${link.label}"`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  $('#form-map-existing-qr').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.pendingRawQr) return;
    try {
      const created = await api('/api/links', {
        method: 'POST',
        body: JSON.stringify({
          label: $('#map-qr-label').value.trim(),
          destinationUrl: $('#map-qr-dest').value.trim(),
          mappedQrValue: state.pendingRawQr
        })
      });
      await loadLinks($('#search-links').value);
      await handleScannedQrPayload(state.pendingRawQr);
      toast(`Mapped QR to "${created.link.label}"`, 'success');
    } catch (err) {
      if (err.code === 'AUTH_REQUIRED') showLoginModal();
      toast(err.message, 'error');
    }
  });

  $('#form-scan-rewrite').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedScanLink) return;
    try {
      const updated = await api(`/api/links/${encodeURIComponent(state.selectedScanLink.code)}`, {
        method: 'PATCH',
        body: JSON.stringify({ destinationUrl: $('#sv-dest-input').value.trim() })
      });
      state.selectedScanLink = updated.link;
      $('#sv-managed-url').textContent = `${updated.link.managedUrl} -> ${updated.link.destinationUrl}`;
      $('#btn-scan-open-set-url').href = updated.link.qrUrl;
      await loadLinks($('#search-links').value);
      toast('Saved new URL', 'success');
    } catch (err) {
      if (err.code === 'AUTH_REQUIRED') showLoginModal();
      toast(err.message, 'error');
    }
  });

  $('#form-manual-qr').addEventListener('submit', (e) => {
    e.preventDefault();
    handleScannedQrPayload($('#manual-qr-input').value.trim());
  });

  async function startCameraScanner() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Camera unavailable. Upload a QR image instead.', 'error');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false
      });
      state.cameraStream = stream;
      state.scanningPaused = false;
      const video = $('#qr-video');
      video.srcObject = stream;
      await video.play();

      video.classList.remove('hidden');
      $('#qr-placeholder').classList.add('hidden');
      $('#btn-start-camera').classList.add('hidden');
      $('#btn-stop-camera').classList.remove('hidden');

      const canvas = $('#qr-canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const detector =
        'BarcodeDetector' in window ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;

      const scanFrame = async () => {
        if (!state.cameraStream) return;
        if (video.readyState >= 2 && !state.scanningPaused) {
          if (detector) {
            try {
              const codes = await detector.detect(video);
              if (codes?.[0]?.rawValue) {
                state.scanningPaused = true;
                await handleScannedQrPayload(codes[0].rawValue);
                setTimeout(() => { state.scanningPaused = false; }, 1800);
              }
            } catch {
              // Fallback to jsQR
            }
          }
          if (!state.scanningPaused && typeof window.jsQR === 'function') {
            canvas.width = video.videoWidth || 480;
            canvas.height = video.videoHeight || 360;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const decoded = window.jsQR(imgData.data, imgData.width, imgData.height, {
              inversionAttempts: 'dontInvert'
            });
            if (decoded?.data) {
              state.scanningPaused = true;
              await handleScannedQrPayload(decoded.data);
              setTimeout(() => { state.scanningPaused = false; }, 1800);
            }
          }
        }
        state.cameraTimer = requestAnimationFrame(scanFrame);
      };
      state.cameraTimer = requestAnimationFrame(scanFrame);
    } catch (err) {
      toast(`Camera error: ${err.message}`, 'error');
    }
  }

  function stopCameraScanner() {
    if (state.cameraTimer) cancelAnimationFrame(state.cameraTimer);
    state.cameraTimer = null;
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
      state.cameraStream = null;
    }
    const video = $('#qr-video');
    video.srcObject = null;
    video.classList.add('hidden');
    $('#qr-placeholder').classList.remove('hidden');
    $('#btn-start-camera').classList.remove('hidden');
    $('#btn-stop-camera').classList.add('hidden');
  }

  $('#btn-start-camera').addEventListener('click', startCameraScanner);
  $('#btn-stop-camera').addEventListener('click', stopCameraScanner);

  $('#qr-file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        const canvas = $('#qr-canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        canvas.width = img.width;
        canvas.height = img.height;
        ctx.drawImage(img, 0, 0);
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = typeof window.jsQR === 'function'
          ? window.jsQR(imgData.data, imgData.width, imgData.height)
          : null;
        if (!decoded?.data) {
          toast('No QR code found in image.', 'error');
          return;
        }
        await handleScannedQrPayload(decoded.data);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  // --- Web NFC ---
  function logNfc(text, kind = 'info') {
    const box = $('#nfc-activity-log');
    if (box.querySelector('.muted')) box.innerHTML = '';
    const el = document.createElement('div');
    el.className = `log-entry ${kind}`;
    el.textContent = `${new Date().toLocaleTimeString()} — ${text}`;
    box.prepend(el);
  }

  async function writeNfc(link, feedbackEl) {
    if (!link) return;
    if (state.info?.auth?.pinEnabled && !state.info?.auth?.authenticated) {
      showLoginModal();
      throw new Error('Unlock with PIN first.');
    }
    if (!('NDEFReader' in window) || !window.isSecureContext) {
      throw new Error('NFC writing works in Chrome on Android (open via Phone QR).');
    }
    feedbackEl.textContent = 'Hold your NFC tag to the back of your phone...';
    const ndef = new window.NDEFReader();
    await ndef.write({ records: [{ recordType: 'url', data: link.nfcUrl }] });
    feedbackEl.textContent = `Written! Tag now opens ${link.destinationUrl}`;
    logNfc(`Wrote ${link.nfcUrl}`, 'ok');
    toast('NFC tag written', 'success');
  }

  $('#btn-scan-write-nfc').addEventListener('click', async () => {
    if (!state.selectedScanLink) return;
    const fb = $('#scan-nfc-feedback');
    try {
      await writeNfc(state.selectedScanLink, fb);
    } catch (err) {
      fb.textContent = err.message;
      toast(err.message, 'error');
    }
  });

  $('#btn-nfc-write').addEventListener('click', async () => {
    const link = state.links.find((l) => l.code === $('#nfc-write-select').value);
    if (!link) return;
    const fb = $('#nfc-write-status');
    try {
      await writeNfc(link, fb);
    } catch (err) {
      fb.textContent = err.message;
      toast(err.message, 'error');
    }
  });

  async function processReadNfc(serialNumber, records) {
    state.lastReadNfcUid = serialNumber || null;
    const resultBox = $('#nfc-read-result');
    resultBox.classList.remove('hidden');

    const urlRec = records.find((r) => r.recordType === 'url' && r.url);
    let matchedLink = null;
    let blockedReason = null;

    if (urlRec) {
      const check = await api('/api/verify-scan', {
        method: 'POST',
        body: JSON.stringify({ payload: urlRec.url, source: 'nfc' })
      });
      if (check.allowed && check.link) matchedLink = check.link;
      else blockedReason = check.reason;
    }

    if (!matchedLink && serialNumber) {
      try {
        const res = await api(`/api/links/by-uid/${encodeURIComponent(serialNumber)}`);
        matchedLink = res.link;
      } catch {
        // Not bound
      }
    }

    if (matchedLink) {
      logNfc(`Read "${matchedLink.label}"`, 'ok');
      resultBox.innerHTML = `
        <div class="alert-box alert-ok">
          <strong>${esc(matchedLink.label)}</strong>
          <div>Opens: <a class="link-dest" href="${esc(matchedLink.destinationUrl)}" target="_blank">${esc(matchedLink.destinationUrl)}</a></div>
        </div>
        <button class="btn btn-secondary btn-sm" id="btn-read-edit" type="button">Change URL</button>
      `;
      $('#btn-read-edit').addEventListener('click', () => {
        state.editingCode = matchedLink.code;
        switchTab('links');
        renderLinksList();
      });
    } else {
      logNfc(`Blocked or unknown tag`, 'err');
      resultBox.innerHTML = `
        <div class="alert-box alert-err">
          <strong>${blockedReason ? 'Blocked: External website' : 'Empty or unknown NFC tag'}</strong>
          <div>${esc(blockedReason || 'Write one of your links using the panel on the right.')}</div>
        </div>
      `;
    }
  }

  $('#btn-nfc-read').addEventListener('click', async () => {
    if (!('NDEFReader' in window) || !window.isSecureContext) {
      toast('NFC reading works in Chrome on Android (use Phone QR).', 'error');
      return;
    }
    try {
      state.nfcAbortController = new AbortController();
      const ndef = new window.NDEFReader();
      await ndef.scan({ signal: state.nfcAbortController.signal });
      $('#btn-nfc-read').classList.add('hidden');
      $('#btn-nfc-stop-read').classList.remove('hidden');
      toast('Tap an NFC tag to your phone');

      ndef.addEventListener('reading', ({ serialNumber, message }) => {
        const decoder = new TextDecoder();
        const records = [];
        for (const rec of message.records) {
          if (rec.recordType === 'url') records.push({ recordType: 'url', url: decoder.decode(rec.data) });
        }
        processReadNfc(serialNumber, records).catch((err) => toast(err.message, 'error'));
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-nfc-stop-read').addEventListener('click', () => {
    if (state.nfcAbortController) state.nfcAbortController.abort();
    state.nfcAbortController = null;
    $('#btn-nfc-read').classList.remove('hidden');
    $('#btn-nfc-stop-read').classList.add('hidden');
  });

  // Simulator
  $('#btn-sim-tap-read').addEventListener('click', () => {
    const uid = $('#sim-uid').value.trim();
    const url = $('#sim-ndef-url').value.trim();
    processReadNfc(uid, url ? [{ recordType: 'url', url }] : []);
  });

  $('#btn-sim-write-selected').addEventListener('click', async () => {
    const link = state.links.find((l) => l.code === $('#nfc-write-select').value);
    if (!link) return;
    $('#sim-ndef-url').value = link.nfcUrl;
    $('#nfc-write-status').textContent = `Simulated write: ${link.nfcUrl}`;
    logNfc(`Simulated write of "${link.label}"`, 'ok');
    toast('Simulated write done', 'success');
  });

  $('#btn-sim-foreign').addEventListener('click', () => {
    $('#sim-ndef-url').value = 'https://other-website.example/login';
    toast('Loaded external URL — click Simulate Read');
  });

  // --- Boot ---
  async function init() {
    try {
      await refreshInfo();
      await loadLinks();
      if (state.links.length > 0) {
        $('#sim-ndef-url').value = state.links[0].nfcUrl;
      }
    } catch (err) {
      toast(`Backend not connected: ${err.message}. Set your Render Backend URL in Settings.`, 'error');
      openSettingsModal();
    }
  }

  init();
})();
