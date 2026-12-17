# Pawan Shree Collection — Storefront & Protected Admin (v5)

## Separate URLs
- **Customer Storefront:** `https://your-site.onrender.com/`
- **Admin Panel (Password Locked):** `https://your-site.onrender.com/admin`

## Default Admin Password
- Default password: `Pawan@2026`
- To change it, add `ADMIN_PASSWORD` in Render -> Environment Variables.

## Files Included
- `public/index.html` — Customer storefront & order tracking (no admin link visible)
- `public/admin.html` — Admin dashboard with Direct Gallery Photo Upload, Auto-Compress, and Password Lock
- `server.js` — Express backend with `/admin` route & server-side password check
- `package.json`, `.env.example`, `.gitignore`, `README.md`
