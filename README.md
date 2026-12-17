# Pawan Shree Collection — Storefront & Admin (v10.1 + Neon DB + Cancellation Lock)

## What's Updated in v10.1
- **Neon PostgreSQL Connectivity (`DATABASE_URL`):** Automatically stores and syncs all products and orders in Neon PostgreSQL so data persists across Render restarts/redeploys. If `DATABASE_URL` is not set, it falls back seamlessly to `./data.json`.
- **PAID Order Cancellation Lock:** Once an order's `paymentStatus` is `PAID`, `/api/admin/orders/:id/cancel` blocks cancellation (HTTP `403`) so paid orders cannot be accidentally cancelled.
- **Full PS Courier API & Cashfree Integration Preserved:** Auto-booking on `PAID`, live tracking sync, 4x6 PDF thermal labels, wallet balance, and pincode auto-fill.
- **Flat Root Structure:** All 7 files sit in the main folder (no `public/` folder needed).

## Render Environment Variables
- `DATABASE_URL` — Your Neon PostgreSQL connection string (recommended for permanent storage)
- `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_ENV=PRODUCTION`
- `PS_COURIER_BASE_URL=https://pscourier.in`, `PS_COURIER_API_KEY`
- `ADMIN_PASSWORD` — Your private admin password
