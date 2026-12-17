# Pawan Shree Collection — E-Commerce Storefront & Backend

Complete web application for **Pawan Shree Collection (पवन श्री कलेक्शन)** with:
- Instagram post sync simulation & product catalog
- **Cashfree Payment Gateway** (Prepaid checkout)
- **PS Courier** (`pscourier.in` / `ps-courier.onrender.com`) parcel booking, weight-based pricing (`₹100/kg`), and 4x6 thermal label generator
- Admin Dashboard & Live Order Tracking

## Folder Structure
- `public/index.html` — Complete frontend storefront & admin panel
- `server.js` — Node.js / Express backend for Cashfree & PS Courier APIs
- `package.json` — Dependencies & start script
- `.env.example` — Environment variable template

## Deploy on Render (Web Service)
1. Upload all files to a GitHub repository.
2. On Render, click **New +** > **Web Service** and connect your GitHub repo.
3. Settings:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
4. Add Environment Variables from `.env.example`:
   - `CASHFREE_ENV` (`SANDBOX` or `PRODUCTION`)
   - `CASHFREE_APP_ID`
   - `CASHFREE_SECRET_KEY`
   - `PS_COURIER_API_URL`
   - `PS_COURIER_API_KEY`
