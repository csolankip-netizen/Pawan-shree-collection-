# Pawan Shree Collection — Storefront & Admin (v9 Fixed)

## Important fix in v9
- All files are flat in the main (root) folder — no `public/` folder needed when uploading to GitHub.
- `server.js` checks `index.html` and `admin.html` in root, `public/`, and `Public/`, so Render won't throw `ENOENT: no such file or directory`.
- Fixed the `index.html` script crash bug from v7.
- Default admin password fallback (`Pawan@2026`) restored (override via `ADMIN_PASSWORD` in Render Environment Variables).
- Storefront hides Cashfree and PS Courier completely (both run silently in the background) and shows **Free Home Delivery** everywhere with an inline Order Tracker at the bottom.
- Admin panel supports direct gallery photo upload with auto-compression and live preview.
- `Cache-Control: no-store` added on pages so browsers don't show stale cached errors.
- Cashfree SDK loads only when live payment is triggered so the storefront opens faster.
- Auto-detects `RENDER_EXTERNAL_URL` / request host for Cashfree return URL if `PUBLIC_URL` isn't set.
- `data.json` is never exposed over HTTP.

## Files
- `server.js` — Express backend & APIs
- `package.json` — Dependencies & start script (`node server.js`)
- `index.html` — Customer storefront & order tracking
- `admin.html` — Admin dashboard (`/admin`)
- `.env.example`, `.gitignore`, `README.md`

## URLs
- Storefront: `/`
- Admin Panel: `/admin` (Default password: `Pawan@2026`)
- Health Check: `/api/health`

## Notes
- On Render's free tier, local `data.json` resets on restart/redeploy. Attach a persistent disk (and set `DATA_FILE`) or connect a database (e.g. Firebase/MongoDB/Neon) for permanent data storage.
- Without live `CASHFREE_APP_ID` and `CASHFREE_SECRET_KEY`, checkout runs in Demo mode (no payment charged).
- Courier AWB in `/api/admin/orders/:id/dispatch` is currently a local placeholder; replace the `TODO` in `server.js` with your real PS Courier API call when ready.
