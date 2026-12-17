# Pawan Shree Collection: Storefront & Admin (v7)

## Folder structure
- `server.js`: Express server, APIs, order and product storage
- `public/index.html`: customer storefront and order tracking
- `public/admin.html`: admin panel (`/admin`)
- `data.json`: created automatically at runtime (orders and products). Not in git.

## Setup
1. Copy `.env.example` to `.env` and set `ADMIN_PASSWORD` (required; admin login is disabled without it).
2. `npm install`
3. `npm start`

On Render, set these as Environment Variables instead of `.env`.

## URLs
- Storefront: `/`
- Admin: `/admin`

## Important
- **Storage:** `data.json` lives on the server disk. On Render's free tier the disk is ephemeral, so attach a persistent disk and point `DATA_FILE` to it, or move storage to a database (e.g. Neon).
- **Payments:** with `CASHFREE_APP_ID` unset or starting with `your_`, orders are created in demo mode and **no payment is taken**. With live keys, customers pay through Cashfree's checkout and the status is confirmed with Cashfree before the order is marked PAID. Only PAID orders can be dispatched.
- **Courier:** the AWB in `/api/admin/orders/:id/dispatch` is a local placeholder. Replace the `TODO` in `server.js` with the real PS Courier booking API call.
- **Security:** admin sessions last 12 hours and are kept in server memory (a restart logs admins out). Use HTTPS in production.
- **Product images:** the seed products use no image. Upload real photos from the admin panel.
