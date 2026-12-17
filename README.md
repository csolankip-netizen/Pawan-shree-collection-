# Pawan Shree Collection — Storefront & Protected Admin (v8)

## Folder structure
- `server.js`: Express server, APIs, order and product storage
- `public/index.html`: Customer storefront (Free Home Delivery, hidden Cashfree/PS Courier, bottom Order Tracker)
- `public/admin.html`: Token-protected admin panel (`/admin`) with direct gallery photo upload
- `data.json`: Created automatically at runtime (orders and products). Not in git.

## Setup
1. Copy `.env.example` to `.env` (default `ADMIN_PASSWORD` is `Pawan@2026`; change it for production).
2. `npm install`
3. `npm start`

On Render, set `ADMIN_PASSWORD`, `PUBLIC_URL`, `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, and `CASHFREE_ENV` in Environment Variables.

## URLs
- Storefront: `/`
- Admin: `/admin`
