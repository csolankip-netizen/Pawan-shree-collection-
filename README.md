# Pawan Shree Collection — Storefront & Admin (v10 + PS Courier Live API)

## What's New in v10
- **Real PS Courier API Integration (`server.js`):**
  - Books parcels via `POST /api/book` with `x-api-key` header and exact `{ sender, parcels }` payload matching `lib.js`.
  - **Auto-Booking in Background:** As soon as Cashfree confirms `PAID` (via redirect verify or `/api/cashfree-webhook`), the order is booked automatically in PS Courier without showing any courier/gateway names to customers.
  - **Live Tracking Sync:** `GET /api/orders/:id` syncs live status from PS Courier (`GET /api/track/:awb`, cached 2 minutes) and sanitizes carrier names before showing status to customers.
  - **Official 4x6 PDF Labels:** Admin panel fetches real 4x6 thermal PDF labels via `GET /api/ps-label/:awb` (proxied through backend so the API key stays secret) and also retains the built-in HTML thermal print backup.
  - **Cancel & Wallet Balance:** Admin panel shows live PS Courier wallet balance (`GET /api/wallet`) and supports real parcel cancellation (`POST /api/cancel`).
  - **Auto-Fill City & State from Pincode:** Checkout form includes `State` (required by PS Courier `lib.js`) and auto-fills city/state from `/api/pincode/:pin`.
- **Flat Root Structure:** All 7 files sit in the main folder (no `public/` folder needed), while `server.js` checks root, `public/`, and `Public/` safely.
- **No Third-Party Branding on Storefront:** Customer page only shows product photos, price with **Free Home Delivery**, and Order Tracking.

## Render Environment Variables Required for Live Booking
1. `PS_COURIER_BASE_URL` = `https://pscourier.in` (or `https://ps-courier.onrender.com` if `pscourier.in` redirects)
2. `PS_COURIER_API_KEY` = Your `psc_live_...` key generated in PS Courier Admin (`POST /api/admin/api-key`)
3. `ADMIN_PASSWORD` = Your private admin password (defaults to `Pawan@2026` if unset)
4. Cashfree live keys (`CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_ENV=PRODUCTION`) when ready to accept real payments.

## Important Notes
- Make sure your PS Courier shop wallet has sufficient balance (and is not negative), otherwise PS Courier returns HTTP `402` and auto-booking will show the error inside Admin Panel for manual retry.
- On Render free tier, local `data.json` resets on restart/redeploy; attach a persistent disk (and set `DATA_FILE`) or migrate storage to a database (PostgreSQL/Neon/Firebase/MongoDB) for permanent history.
- Health check URL: `/api/health`
