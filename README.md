# NFC & QR Rewriter Studio

A full-stack web application for **dynamic NFC tag reading/writing**, **rewritable QR codes**, and **website-locked QR → NFC mapping**.

## How It Works

1. **Fixed Managed Tag URL (`/r/<code>`)**:
   - Every QR code and NFC tag stores your website's managed URL (`<your-origin>/r/<code>`).
   - In **Link Mapper**, you set which destination website URL `/r/<code>` opens.
   - Change the destination URL anytime from the web app—your printed QR code and written NFC tag automatically open the new website without reprinting or rewriting.
2. **Website-Locked QR → NFC Workflow (`Scan QR → Write NFC`)**:
   - Scan a QR code using your camera or by uploading a QR image.
   - With **My Website Only** enabled (ON by default), the app only unlocks QR codes belonging to your website and blocks external third-party QR codes from being written or opened.
   - Edit the destination link or tap **Write to Physical NFC Tag** directly from the scanned QR.
3. **NFC Reader & Writer + Desktop Simulator**:
   - Reads physical NFC tags via the browser **Web NFC API (`NDEFReader`)** on Chrome for Android, recognizes your website tags (by URL or hardware UID), and writes only managed links from your website.
   - Includes a **Desktop Virtual NFC Tag Simulator** for testing on Windows/macOS.
4. **Security & Admin PIN**:
   - Optional **Admin PIN** locks dashboard edits and NFC writes while keeping `/r/<code>` redirects working for visitors.
   - Optional **Allowed Opening Websites** domain allowlist restricts where tags can redirect.

## Running Locally

```bash
npm start
```

Then open [http://localhost:3000](http://localhost:3000).

### Testing Real Physical NFC on Android Chrome

The browser Web NFC API (`NDEFReader`) requires **Chrome on Android** over `https://` or `http://localhost`.

- **USB option (easiest for local testing):** Connect your Android phone with USB debugging enabled, run:
  ```bash
  adb reverse tcp:3000 tcp:3000
  ```
  and open `http://localhost:3000` in Chrome on your Android phone.
- **Production / LAN HTTPS:** Host the app behind an HTTPS reverse proxy (or Cloudflare/ngrok/Caddy) and set **Canonical Website Origin** in **Security & Logs**.

## Running Tests

```bash
npm test
```
