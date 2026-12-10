# NFC & QR Linker

Split into two deployment-ready folders:

- **`frontend/`** — Static web app for **Vercel**
- **`backend/`** — Node.js + SQLite API and `/r/:code` redirect server for **Render**

## Project Structure

```text
├── frontend/          # Deploy on Vercel (Root Directory: frontend)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   ├── config.js      # Set your Render backend URL here
│   ├── vercel.json
│   └── vendor/jsQR.js
├── backend/           # Deploy on Render (Root Directory: backend)
│   ├── server.js
│   ├── package.json
│   ├── .node-version  # Node 22.18.0 (required for node:sqlite)
│   ├── src/
│   ├── tests/
│   └── data/          # gitignored SQLite database
└── render.yaml
```

## Deploy Backend on Render

1. Create a **New Web Service** on Render connected to this repository.
2. Set **Root Directory** to `backend`.
3. **Build Command:** `npm install`
4. **Start Command:** `npm start`
5. **Health Check Path:** `/health`
6. Optional environment variables on Render:
   - `FRONTEND_ORIGIN` — your Vercel URL (e.g. `https://your-app.vercel.app`)
   - `DB_PATH` — path on a Render Persistent Disk (e.g. `/var/data/nfc-qr.db`) so your mappings persist across redeploys.

## Deploy Frontend on Vercel

1. Set your Render URL in [frontend/config.js](frontend/config.js) (`API_BASE_URL: 'https://your-backend.onrender.com'`), **or** configure it directly in the **Settings** modal after opening the deployed site.
2. Create a **New Project** on Vercel connected to this repository.
3. Set **Root Directory** to `frontend`.
4. Leave Build Command empty (Framework Preset: **Other** / static) and deploy.

## Run Locally

```bash
cd backend
npm start
```

Open `http://localhost:3000` (when running locally, `backend/server.js` automatically serves `../frontend`).

## Run Backend Tests

```bash
cd backend
npm test
```
