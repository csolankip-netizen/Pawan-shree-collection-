'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || 'Pawan@2026').trim();
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const SESSION_MS = 12 * 60 * 60 * 1000;
const TRACK_SYNC_COOLDOWN_MS = 2 * 60 * 1000;
const FINAL_STATUS_RE = /delivered$|^cancel|^rto|^rts/i;

const sessions = new Map(); // token -> expiry
const bookingInFlight = new Set(); // orderId lock to prevent double booking/wallet debit
const pinCache = new Map(); // pin -> { city, state }

// ---------- Cashfree Config ----------
const CF_ENV = (process.env.CASHFREE_ENV || 'SANDBOX').trim().toUpperCase();
const CF_BASE = CF_ENV === 'PRODUCTION'
  ? 'https://api.cashfree.com/pg/orders'
  : 'https://sandbox.cashfree.com/pg/orders';
const CF_API_VERSION = (process.env.CASHFREE_API_VERSION || '2025-01-01').trim();
const STORE_CONTACT_EMAIL = (process.env.STORE_CONTACT_EMAIL || 'orders@pawanshreecollection.in').trim();

// ---------- PS Courier Config ----------
const PS_COURIER_BASE = (process.env.PS_COURIER_BASE_URL || 'https://pscourier.in').trim().replace(/\/+$/, '');
const PS_COURIER_KEY = (process.env.PS_COURIER_API_KEY || '').trim();
const PS_AUTO_BOOK = String(process.env.PS_COURIER_AUTO_BOOK || '1').trim() !== '0';

const PS_SENDER = {
  name: (process.env.PS_SENDER_NAME || 'Pawan Shree Collection').trim().slice(0, 80),
  phone: (process.env.PS_SENDER_PHONE || '9001495411').replace(/\D/g, '').slice(-10),
  addr: (process.env.PS_SENDER_ADDR || 'Main Bazaar, Peepaliya Kalan, Pali').trim().slice(0, 250),
  pin: (process.env.PS_SENDER_PIN || '306307').replace(/\D/g, '').slice(0, 6),
  city: (process.env.PS_SENDER_CITY || 'Pali').trim().slice(0, 60),
  state: (process.env.PS_SENDER_STATE || 'Rajasthan').trim().slice(0, 60)
};

// Regex rules matching PS Courier lib.js exactly
const PIN_RE = /^[1-9]\d{5}$/;
const PH_RE = /^[6-9]\d{9}$/;

const KESARIYA_SVG = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="700" viewBox="0 0 600 700">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#b45309"/>
        <stop offset="100%" stop-color="#78350f"/>
      </linearGradient>
    </defs>
    <rect width="600" height="700" fill="url(#g)"/>
    <rect x="28" y="28" width="544" height="644" rx="24" fill="none" stroke="#fde68a" stroke-width="3" opacity="0.7"/>
    <text x="300" y="330" text-anchor="middle" fill="#fef3c7" font-family="sans-serif" font-size="38" font-weight="bold">Pawan Shree</text>
    <text x="300" y="378" text-anchor="middle" fill="#fde68a" font-family="sans-serif" font-size="24">Collection</text>
    <text x="300" y="430" text-anchor="middle" fill="#fef3c7" font-family="sans-serif" font-size="18" opacity="0.85">Kesariya Kurti Kanchli Set</text>
  </svg>`
);

const DEFAULT_PRODUCTS = [
  {
    id: 'P101',
    name: 'रानी पिंक राजपूती पोशाक (Gota Patti)',
    price: 2499,
    weight: 1.0,
    img: 'https://images.unsplash.com/photo-1610030469983-98e550d6193c?auto=format&fit=crop&w=600&q=80'
  },
  {
    id: 'P102',
    name: 'केसरिया पीला कुर्ती कांचली व ओढ़नी',
    price: 1599,
    weight: 0.7,
    img: KESARIYA_SVG
  },
  {
    id: 'P103',
    name: 'गजरी रंग लहंगा सेट (Pure Cotton)',
    price: 1899,
    weight: 0.9,
    img: 'https://images.unsplash.com/photo-1595777457583-95e059d581b8?auto=format&fit=crop&w=600&q=80'
  }
];

// ---------- Storage (Neon PostgreSQL + data.json Fallback) ----------
const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    })
  : null;

let dbReady = false;

function loadFileDb() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const d = JSON.parse(raw);
    return {
      products: Array.isArray(d.products) ? d.products : DEFAULT_PRODUCTS.map(p => ({ ...p })),
      orders: Array.isArray(d.orders) ? d.orders : []
    };
  } catch {
    return { products: DEFAULT_PRODUCTS.map(p => ({ ...p })), orders: [] };
  }
}

const db = loadFileDb();

async function initPostgres() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ps_store_kv (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    const res = await pool.query(`SELECT value FROM ps_store_kv WHERE key = 'store_data'`);
    if (res.rows.length > 0 && res.rows[0].value) {
      const d = res.rows[0].value;
      if (Array.isArray(d.products)) db.products = d.products;
      if (Array.isArray(d.orders)) db.orders = d.orders;
    } else {
      await pool.query(
        `INSERT INTO ps_store_kv (key, value, updated_at)
         VALUES ('store_data', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(db)]
      );
    }
    dbReady = true;
    console.log('Neon PostgreSQL connected & store data synced.');
  } catch (err) {
    console.error('Neon PostgreSQL init error (falling back to data.json):', err.message);
  }
}

initPostgres();

function save() {
  // Always persist to local data.json
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Data save error:', err.message);
  }
  // Also sync to Neon PostgreSQL when configured
  if (pool && dbReady) {
    pool.query(
      `INSERT INTO ps_store_kv (key, value, updated_at)
       VALUES ('store_data', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(db)]
    ).catch(err => console.error('Neon PostgreSQL save error:', err.message));
  }
}

// ---------- Helpers ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function requireAdmin(req, res, next) {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const s = sessions.get(token);
  if (!s || s.exp < Date.now()) {
    sessions.delete(token);
    return res.status(401).json({ success: false, message: 'लॉगिन ज़रूरी है' });
  }
  next();
}

function cashfreeReady() {
  const id = (process.env.CASHFREE_APP_ID || '').trim();
  const secret = (process.env.CASHFREE_SECRET_KEY || '').trim();
  return Boolean(id && secret && !id.startsWith('your_') && !secret.startsWith('your_'));
}

function psCourierReady() {
  return Boolean(PS_COURIER_KEY && !PS_COURIER_KEY.startsWith('your_'));
}

function cfHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-version': CF_API_VERSION,
    'x-client-id': process.env.CASHFREE_APP_ID.trim(),
    'x-client-secret': process.env.CASHFREE_SECRET_KEY.trim()
  };
}

function psHeaders(extra = {}) {
  return {
    'x-api-key': PS_COURIER_KEY,
    ...extra
  };
}

function getBaseUrl(req) {
  const configured = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`.replace(/\/+$/, '');
}

// Remove carrier/aggregator names from customer-facing tracking text
function sanitizePublicText(txt) {
  let out = String(txt || '').trim();
  if (!out) return '';
  out = out
    .replace(/\b(shadowfax|delhivery\s*one|delhivery|shiprocket|india\s*post|dtdc|ps\s*courier|pscourier)\b/gi, 'Courier')
    .replace(/\[?\b306306\s*->\s*306307\b\]?/g, '')
    .replace(/\(\s*(Courier|Surface|Regular|Rural Fallback|Prepaid)\s*\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out;
}

function friendlyPublicStatus(statusCode, rawSd) {
  const code = String(statusCode || '').toLowerCase();
  if (/delivered$/.test(code) && !/rto|rts|return/.test(code)) return 'डिलीवर हो गया (Delivered)';
  if (/out_for_delivery|ofd/.test(code)) return 'डिलीवरी के लिए निकला (Out for Delivery)';
  if (/^cancel/.test(code)) return 'ऑर्डर कैंसिल हो गया (Cancelled)';
  if (/^rto|^rts/.test(code)) return 'रिटर्न इन ट्रांज़िट (Returned)';
  if (/in_transit|picked|shipped|manifested/.test(code)) return 'डिस्पैच हो गया (In Transit)';
  if (/awaiting_awb/.test(code)) return 'ऑर्डर कन्फर्म (डिस्पैच की तैयारी)';
  if (/^new|^assigned|^booked|^created|^pending/.test(code)) return 'कूरियर बुक हो गया (पिकअप जारी)';
  const cleaned = sanitizePublicText(rawSd);
  return cleaned || 'ऑर्डर प्रोसेसिंग में है';
}

// Pincode lookup (uses PS Courier /api/pincode/:pin first, falls back to postalpincode.in)
async function lookupPincode(pin) {
  if (!PIN_RE.test(pin)) return {};
  if (pinCache.has(pin)) return pinCache.get(pin);
  let info = {};
  if (psCourierReady()) {
    try {
      const r = await fetch(`${PS_COURIER_BASE}/api/pincode/${encodeURIComponent(pin)}`, {
        headers: psHeaders(),
        signal: AbortSignal.timeout(6000)
      });
      if (r.ok) {
        const j = await r.json();
        if (j && j.city && j.state) info = { city: String(j.city).trim(), state: String(j.state).trim() };
      }
    } catch (_) {}
  }
  if (!info.city || !info.state) {
    try {
      const r = await fetch(`https://api.postalpincode.in/pincode/${encodeURIComponent(pin)}`, {
        signal: AbortSignal.timeout(6000)
      });
      const j = await r.json();
      const po = j && j[0] && j[0].PostOffice && j[0].PostOffice[0];
      if (po) {
        info = {
          city: String(po.District || po.Name || '').trim(),
          state: String(po.State || '').trim()
        };
      }
    } catch (_) {}
  }
  if (info.city && info.state) pinCache.set(pin, info);
  return info;
}

// Validate order against PS Courier lib.js requirements before sending
function validateForPsCourier(order) {
  if (!PS_SENDER.name || PS_SENDER.name.length < 2) return 'PS_SENDER_NAME सेटिंग सही नहीं है।';
  if (!PH_RE.test(PS_SENDER.phone)) return 'PS_SENDER_PHONE 10 अंकों का वैध मोबाइल नंबर होना चाहिए।';
  if (PS_SENDER.addr.length < 8) return 'PS_SENDER_ADDR कम से कम 8 अक्षरों का पूरा पता होना चाहिए।';
  if (!PIN_RE.test(PS_SENDER.pin)) return 'PS_SENDER_PIN वैध 6 अंकों का पिनकोड होना चाहिए।';
  if (PS_SENDER.city.length < 2 || PS_SENDER.state.length < 2) return 'PS_SENDER_CITY और PS_SENDER_STATE सेट करें।';

  if (!order.customerName || order.customerName.length < 2) return 'ग्राहक का नाम छोटा है।';
  if (!PH_RE.test(String(order.customerPhone || ''))) return 'ग्राहक का मोबाइल नंबर 6-9 से शुरू होने वाला 10 अंक होना चाहिए।';
  if (!order.address || order.address.length < 8) return 'ग्राहक का पता कम से कम 8 अक्षरों का होना चाहिए।';
  if (!PIN_RE.test(String(order.pincode || ''))) return 'ग्राहक का पिनकोड सही नहीं है।';
  if (!order.city || order.city.length < 2) return 'ग्राहक का शहर मौजूद नहीं है।';
  if (!order.state || order.state.length < 2) return 'ग्राहक का राज्य (State) मौजूद नहीं है।';
  return '';
}

// Book parcel in PS Courier via POST /api/book
async function bookOrderInPsCourier(order) {
  if (order.awb) return { ok: true, alreadyBooked: true, order };
  if (!psCourierReady()) {
    return { ok: false, notConfigured: true, message: 'Render पर PS_COURIER_API_KEY सेट नहीं है।' };
  }
  if (bookingInFlight.has(order.orderId)) {
    return { ok: false, inFlight: true, message: 'यह ऑर्डर अभी बुक हो रहा है, कृपया 5 सेकंड बाद रिफ्रेश करें।' };
  }

  bookingInFlight.add(order.orderId);
  try {
    if (!order.city || !order.state || order.state.length < 2) {
      const pinInfo = await lookupPincode(String(order.pincode || ''));
      if (!order.city && pinInfo.city) order.city = pinInfo.city;
      if ((!order.state || order.state.length < 2) && pinInfo.state) order.state = pinInfo.state;
    }

    const vErr = validateForPsCourier(order);
    if (vErr) {
      order.courierError = vErr;
      save();
      return { ok: false, message: vErr };
    }

    const itemText = String(order.productName || 'Ethnic Apparel').trim().slice(0, 80);
    const grams = Math.min(50000, Math.max(1, Math.round((Number(order.weight) || 1.0) * 1000)));
    const valueRs = Math.min(200000, Math.max(1, Math.round(Number(order.amount) || 100)));

    const payload = {
      sender: { ...PS_SENDER },
      parcels: [
        {
          name: String(order.customerName).trim().slice(0, 80),
          phone: String(order.customerPhone).trim(),
          addr: String(order.address).trim().slice(0, 250),
          pin: String(order.pincode).trim(),
          city: String(order.city).trim().slice(0, 60),
          state: String(order.state).trim().slice(0, 60),
          item: itemText.length >= 2 ? itemText : 'Apparel Parcel',
          value: valueRs,
          g: grams,
          paymentMode: 'prepaid'
        }
      ]
    };

    const r = await fetch(`${PS_COURIER_BASE}/api/book`, {
      method: 'POST',
      headers: psHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45000)
    });

    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data.error || data.message || `PS Courier API error (${r.status})`;
      order.courierError = msg;
      save();
      return { ok: false, message: msg, status: r.status };
    }

    const itemRes = Array.isArray(data.results) ? data.results[0] : null;
    if (!itemRes || !itemRes.ok || !itemRes.awb) {
      const msg = (itemRes && itemRes.error) || 'PS Courier ने बुकिंग स्वीकार नहीं की।';
      order.courierError = msg;
      save();
      return { ok: false, message: msg };
    }

    order.awb = String(itemRes.awb);
    order.bookedVia = 'ps_courier';
    order.psManual = Boolean(itemRes.manual);
    order.courierPartner = String(itemRes.courier || 'shadowfax');
    order.psFee = Number(itemRes.fee) || 0;
    order.psWeightG = Number(itemRes.g) || grams;
    order.psStatusCode = itemRes.manual ? 'awaiting_awb' : 'booked';
    order.courierStatusRaw = itemRes.manual ? 'Awaiting pickup booking' : 'Booked';
    order.courierStatus = itemRes.manual ? 'ऑर्डर कन्फर्म (डिस्पैच की तैयारी)' : 'कूरियर बुक हो गया (पिकअप जारी)';
    order.riderName = String(itemRes.riderName || '');
    order.riderPhone = String(itemRes.riderPhone || '');
    order.courierError = '';
    order.psBalanceAfter = typeof data.balance === 'number' ? data.balance : null;
    order.syncedAt = new Date().toISOString();
    save();
    return { ok: true, order, balance: data.balance };
  } catch (err) {
    const msg = `PS Courier कनेक्शन समस्या: ${err.message}`;
    order.courierError = msg;
    save();
    return { ok: false, message: msg };
  } finally {
    bookingInFlight.delete(order.orderId);
  }
}

// Sync live tracking status from PS Courier via GET /api/track/:awb
async function syncOrderTracking(order, force = false) {
  if (!order || order.bookedVia !== 'ps_courier' || !order.awb || !psCourierReady()) return false;
  if (order.psManual && /^PS\d+$/i.test(order.awb)) return false;
  if (FINAL_STATUS_RE.test(order.psStatusCode || '') && !force) return false;

  const lastSync = order.syncedAt ? Date.parse(order.syncedAt) : 0;
  if (!force && Date.now() - lastSync < TRACK_SYNC_COOLDOWN_MS) return false;

  try {
    const r = await fetch(`${PS_COURIER_BASE}/api/track/${encodeURIComponent(order.awb)}`, {
      headers: psHeaders(),
      signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) return false;
    const j = await r.json().catch(() => ({}));
    const o = j && j.order;
    if (!o) return false;

    order.psStatusCode = String(o.status || order.psStatusCode || '');
    order.courierStatusRaw = String(o.sd || o.status || '');
    order.courierStatus = friendlyPublicStatus(order.psStatusCode, order.courierStatusRaw);
    order.courierPartner = String(o.courier || order.courierPartner || '');
    order.riderName = String(o.riderName || order.riderName || '');
    order.riderPhone = String(o.riderPhone || order.riderPhone || '');
    order.timeline = Array.isArray(o.timeline) ? o.timeline.slice(0, 20) : (order.timeline || []);
    order.syncedAt = new Date().toISOString();
    save();
    return true;
  } catch (_) {
    return false;
  }
}

// Trigger silent background PS Courier booking once payment is confirmed PAID
async function markOrderPaidAndBook(order) {
  if (order.paymentStatus !== 'PAID') {
    order.paymentStatus = 'PAID';
    order.courierStatus = 'ऑर्डर कन्फर्म हो गया (पैकिंग जारी)';
    save();
  }
  if (PS_AUTO_BOOK && psCourierReady() && !order.awb) {
    const res = await bookOrderInPsCourier(order);
    if (!res.ok) {
      console.error('[PS Courier Auto-Book Failed]', order.orderId, res.message);
    }
  }
}

// Checks root folder, public/, and Public/ (plus case-insensitive fallback)
function findHtml(fileName) {
  const directCandidates = [
    path.join(__dirname, 'public', fileName),
    path.join(__dirname, 'Public', fileName),
    path.join(__dirname, fileName)
  ];
  for (const p of directCandidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  const targetLower = fileName.toLowerCase();
  const searchDirs = [__dirname, path.join(__dirname, 'public'), path.join(__dirname, 'Public')];
  for (const dir of searchDirs) {
    try {
      const match = fs.readdirSync(dir).find(f => f.toLowerCase() === targetLower);
      if (match) {
        const full = path.join(dir, match);
        if (fs.statSync(full).isFile()) return full;
      }
    } catch (_) {}
  }
  return null;
}

function sendHtml(res, fileName, fallbackText) {
  const f = findHtml(fileName);
  res.set('Cache-Control', 'no-store');
  if (f) return res.sendFile(f);
  return res.status(404).send(fallbackText);
}

// ---------- Cashfree Webhook (uses raw body for HMAC verification) ----------
app.post('/api/cashfree-webhook', express.raw({ type: '*/*', limit: '250kb' }), async (req, res) => {
  try {
    const secret = (process.env.CASHFREE_SECRET_KEY || '').trim();
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const ts = req.get('x-webhook-timestamp') || '';
    const sig = req.get('x-webhook-signature') || '';
    if (!secret || !raw || !ts || !sig) return res.status(400).end();
    const expected = crypto.createHmac('sha256', secret).update(ts + raw).digest('base64');
    if (!safeEqual(expected, sig)) return res.status(400).end();

    const ev = JSON.parse(raw);
    const oid = ev && ev.data && ev.data.order && ev.data.order.order_id;
    if (ev.type === 'PAYMENT_SUCCESS_WEBHOOK' && oid) {
      const o = db.orders.find(x => x.orderId === oid);
      if (o) {
        await markOrderPaidAndBook(o);
      }
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('Cashfree webhook error:', err.message);
    return res.status(400).end();
  }
});

app.use(express.json({ limit: '10mb' }));

// Block accidental exposure of private files
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p.endsWith('data.json') || p.endsWith('data.json.tmp') || p === '/.env' || p === '/server.js') {
    return res.status(404).end();
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(path.join(__dirname, 'Public')));

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    service: 'Pawan Shree Collection v10.1',
    database: dbReady ? 'neon_postgres' : 'data_json',
    foundIndex: Boolean(findHtml('index.html')),
    foundAdmin: Boolean(findHtml('admin.html')),
    paymentMode: cashfreeReady() ? 'LIVE' : 'DEMO',
    psCourierConfigured: psCourierReady(),
    psCourierAutoBook: PS_AUTO_BOOK
  });
});

// Public pincode helper (for auto-filling City & State in checkout)
app.get('/api/pincode/:pin', async (req, res) => {
  const pin = String(req.params.pin || '').trim();
  if (!PIN_RE.test(pin)) return res.status(400).json({});
  const info = await lookupPincode(pin);
  return res.json(info);
});

// ---------- Admin Auth ----------
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  if (!password || !safeEqual(String(password).trim(), ADMIN_PASSWORD)) {
    return res.status(401).json({ success: false, message: 'गलत पासवर्ड! कृपया सही पासवर्ड डालें।' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { exp: Date.now() + SESSION_MS });
  res.json({ success: true, token });
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  sessions.delete(token);
  res.json({ success: true });
});

// Admin status & PS Courier wallet balance
app.get('/api/admin/status', requireAdmin, async (req, res) => {
  let walletBalance = null;
  let walletError = '';
  if (psCourierReady()) {
    try {
      const r = await fetch(`${PS_COURIER_BASE}/api/wallet`, {
        headers: psHeaders(),
        signal: AbortSignal.timeout(10000)
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && typeof j.balance === 'number') {
        walletBalance = j.balance;
      } else {
        walletError = j.error || `HTTP ${r.status}`;
      }
    } catch (e) {
      walletError = e.message;
    }
  }
  res.set('Cache-Control', 'no-store');
  res.json({
    paymentMode: cashfreeReady() ? 'LIVE' : 'DEMO',
    database: dbReady ? 'neon_postgres' : 'data_json',
    psCourierReady: psCourierReady(),
    psCourierAutoBook: PS_AUTO_BOOK,
    walletBalance,
    walletError
  });
});

// ---------- Products ----------
app.get('/api/products', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(db.products);
});

app.post('/api/admin/products', requireAdmin, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const price = Number(b.price);
  const weight = Number(b.weight) || 1.0;
  const img = typeof b.img === 'string' ? b.img : '';
  if (name.length < 2 || !Number.isFinite(price) || price <= 0 || !Number.isFinite(weight) || weight <= 0 || weight > 50) {
    return res.status(400).json({ success: false, message: 'सही नाम, कीमत (₹1+) और वजन (0.1–50 kg) डालें' });
  }
  const product = {
    id: 'P' + crypto.randomBytes(3).toString('hex').toUpperCase(),
    name,
    price: Math.round(price),
    weight: Number(weight.toFixed(2)),
    img
  };
  db.products.unshift(product);
  save();
  res.json({ success: true, product });
});

app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  db.products = db.products.filter(p => p.id !== req.params.id);
  save();
  res.json({ success: true });
});

// ---------- Orders (Customer side) ----------
app.post('/api/orders', async (req, res) => {
  try {
    const b = req.body || {};
    const product = db.products.find(p => p.id === b.productId);
    if (!product) return res.status(400).json({ success: false, message: 'प्रोडक्ट नहीं मिला' });

    const name = String(b.customerName || '').trim().slice(0, 80);
    const phone = String(b.customerPhone || '').replace(/\D/g, '');
    const address = String(b.address || '').trim().slice(0, 250);
    let city = String(b.city || '').trim().slice(0, 60);
    let state = String(b.state || '').trim().slice(0, 60);
    const pincode = String(b.pincode || '').replace(/\D/g, '');

    if (name.length < 2) {
      return res.status(400).json({ success: false, message: 'कृपया पूरा नाम भरें।' });
    }
    if (!PH_RE.test(phone)) {
      return res.status(400).json({ success: false, message: 'सही 10 अंकों का मोबाइल नंबर भरें (6, 7, 8 या 9 से शुरू)।' });
    }
    if (address.length < 8) {
      return res.status(400).json({ success: false, message: 'कृपया पूरा पता लिखें (कम से कम 8 अक्षर)।' });
    }
    if (!PIN_RE.test(pincode)) {
      return res.status(400).json({ success: false, message: 'सही 6 अंकों का पिनकोड भरें।' });
    }

    if (city.length < 2 || state.length < 2) {
      const pinInfo = await lookupPincode(pincode);
      if (city.length < 2 && pinInfo.city) city = pinInfo.city;
      if (state.length < 2 && pinInfo.state) state = pinInfo.state;
    }
    if (city.length < 2 || state.length < 2) {
      return res.status(400).json({ success: false, message: 'कृपया शहर और राज्य (State) दोनों भरें।' });
    }

    const orderId = 'ORD' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const order = {
      orderId,
      productId: product.id,
      productName: product.name,
      amount: Math.round(product.price),
      weight: Number(product.weight) || 1.0,
      customerName: name,
      customerPhone: phone,
      address,
      city,
      state,
      pincode,
      paymentStatus: 'PENDING',
      paymentSessionId: null,
      courierStatus: 'पेमेंट बाकी है',
      courierStatusRaw: 'Pending payment',
      awb: '',
      bookedVia: '',
      psManual: false,
      courierPartner: '',
      psFee: 0,
      psWeightG: 0,
      psStatusCode: '',
      riderName: '',
      riderPhone: '',
      timeline: [],
      courierError: '',
      syncedAt: null,
      createdAt: new Date().toISOString()
    };

    const isLive = cashfreeReady();
    if (isLive) {
      const base = getBaseUrl(req);
      const returnUrl = `${base}/?order_id=${orderId}`;
      const r = await fetch(CF_BASE, {
        method: 'POST',
        headers: cfHeaders(),
        body: JSON.stringify({
          order_id: orderId,
          order_amount: order.amount,
          order_currency: 'INR',
          customer_details: {
            customer_id: 'CUST_' + phone,
            customer_name: name,
            customer_email: STORE_CONTACT_EMAIL,
            customer_phone: phone
          },
          order_meta: {
            return_url: returnUrl,
            notify_url: `${base}/api/cashfree-webhook`
          },
          order_note: `Pawan Shree Collection - ${orderId}`
        }),
        signal: AbortSignal.timeout(15000)
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.payment_session_id) {
        console.error('Cashfree order error:', d);
        return res.status(502).json({ success: false, message: 'पेमेंट शुरू नहीं हो पाया, कृपया दोबारा कोशिश करें।' });
      }
      order.paymentSessionId = d.payment_session_id;
    } else {
      order.paymentStatus = 'DEMO (unpaid)';
      order.courierStatus = 'डेमो ऑर्डर (कोई पेमेंट नहीं हुआ)';
      order.courierStatusRaw = 'DEMO (unpaid)';
    }

    db.orders.unshift(order);
    save();
    res.json({
      success: true,
      orderId,
      amount: order.amount,
      paymentMode: isLive ? 'LIVE' : 'DEMO',
      cfMode: CF_ENV === 'PRODUCTION' ? 'production' : 'sandbox',
      paymentSessionId: order.paymentSessionId
    });
  } catch (err) {
    console.error('Order creation error:', err);
    res.status(500).json({ success: false, message: 'सर्वर में समस्या आई' });
  }
});

// Verify payment after customer returns from checkout (auto-books PS Courier on PAID)
app.post('/api/orders/:id/verify', async (req, res) => {
  try {
    const q = String(req.params.id || '').trim().toUpperCase();
    const o = db.orders.find(x => x.orderId.toUpperCase() === q);
    if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });

    if (o.paymentStatus === 'PAID') {
      if (PS_AUTO_BOOK && psCourierReady() && !o.awb) {
        await markOrderPaidAndBook(o);
      }
      return res.json({ success: true, paymentStatus: o.paymentStatus });
    }
    if (!cashfreeReady()) {
      return res.json({ success: true, paymentStatus: o.paymentStatus });
    }

    const r = await fetch(`${CF_BASE}/${encodeURIComponent(o.orderId)}`, {
      headers: cfHeaders(),
      signal: AbortSignal.timeout(15000)
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && String(d.order_status || '').toUpperCase() === 'PAID') {
      await markOrderPaidAndBook(o);
    }
    res.json({ success: true, paymentStatus: o.paymentStatus });
  } catch (err) {
    console.error('Verify error:', err);
    res.status(500).json({ success: false, message: 'स्टेटस चेक नहीं हो पाया' });
  }
});

// Public Order Tracking (sanitized — zero carrier/gateway labels or personal address/phone)
app.get('/api/orders/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q || (x.awb && x.awb.toUpperCase() === q));
  if (!o) return res.status(404).json({ success: false, message: 'कोई ऑर्डर नहीं मिला' });

  await syncOrderTracking(o, false);

  const prod = db.products.find(p => p.id === o.productId);
  const publicTimeline = Array.isArray(o.timeline)
    ? o.timeline.slice(0, 8).map(ev => ({
        ts: ev.ts || '',
        loc: sanitizePublicText(ev.loc || ''),
        st: sanitizePublicText(ev.st || ''),
        rem: sanitizePublicText(ev.rem || '')
      }))
    : [];

  res.json({
    orderId: o.orderId,
    productName: o.productName,
    productImg: prod ? prod.img : '',
    amount: o.amount,
    paymentStatus: o.paymentStatus,
    courierStatus: o.courierStatus || friendlyPublicStatus(o.psStatusCode, o.courierStatusRaw),
    awb: o.awb || '',
    timeline: publicTimeline,
    createdAt: o.createdAt
  });
});

// ---------- Orders (Admin side) ----------
app.get('/api/admin/orders', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(db.orders);
});

app.post('/api/admin/orders/:id/dispatch', requireAdmin, async (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
  if (o.awb) return res.json({ success: true, order: o });
  if (cashfreeReady() && o.paymentStatus !== 'PAID') {
    return res.status(400).json({ success: false, message: 'पेमेंट कन्फर्म (PAID) होने के बाद ही डिस्पैच करें।' });
  }
  if (!psCourierReady()) {
    return res.status(400).json({
      success: false,
      message: 'Render में PS_COURIER_API_KEY सेट नहीं है। असली बुकिंग के लिए पहले API Key जोड़ें।'
    });
  }

  const out = await bookOrderInPsCourier(o);
  if (!out.ok) {
    return res.status(out.status === 402 ? 402 : 400).json({ success: false, message: out.message });
  }
  res.json({ success: true, order: out.order, balance: out.balance });
});

app.post('/api/admin/orders/:id/sync', requireAdmin, async (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
  const ok = await syncOrderTracking(o, true);
  res.json({ success: ok, order: o, message: ok ? 'स्टेटस अपडेट हो गया।' : 'लाइव ट्रैकिंग अभी उपलब्ध नहीं है।' });
});

app.get('/api/admin/orders/:id/label', requireAdmin, async (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o || !o.awb) return res.status(404).json({ success: false, message: 'इस ऑर्डर का AWB अभी उपलब्ध नहीं है।' });
  if (o.bookedVia !== 'ps_courier' || !psCourierReady()) {
    return res.status(400).json({ success: false, message: 'PDF लेबल केवल PS Courier API से बुक किए गए ऑर्डर के लिए उपलब्ध है।' });
  }
  try {
    const dl = req.query.dl === '1' ? '?dl=1' : '';
    const r = await fetch(`${PS_COURIER_BASE}/api/ps-label/${encodeURIComponent(o.awb)}${dl}`, {
      headers: psHeaders(),
      signal: AbortSignal.timeout(20000)
    });
    if (!r.ok) {
      const errData = await r.json().catch(() => ({}));
      return res.status(r.status).json({ success: false, message: errData.error || 'PDF लेबल डाउनलोड नहीं हो पाया।' });
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const safeName = o.awb.replace(/[^A-Za-z0-9_-]/g, '');
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${dl ? 'attachment' : 'inline'}; filename="${safeName}-4x6-label.pdf"`,
      'Cache-Control': 'no-store'
    });
    return res.send(buf);
  } catch (err) {
    return res.status(502).json({ success: false, message: 'लेबल सर्वर से कनेक्ट नहीं हो पाया।' });
  }
});

// Admin Cancel Order — LOCKED for PAID orders to prevent accidental cancellation
app.post('/api/admin/orders/:id/cancel', requireAdmin, async (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });

  // Cancellation Lock for PAID orders
  if (o.paymentStatus === 'PAID') {
    return res.status(403).json({
      success: false,
      message: 'यह ऑर्डर PAID है और लॉक है — पेड ऑर्डर यहाँ से कैंसिल नहीं किया जा सकता।'
    });
  }

  if (!o.awb) return res.status(400).json({ success: false, message: 'यह ऑर्डर अभी बुक नहीं हुआ है।' });
  if (o.bookedVia !== 'ps_courier' || !psCourierReady()) {
    return res.status(400).json({ success: false, message: 'यह ऑर्डर PS Courier API से बुक नहीं हुआ है।' });
  }
  try {
    const r = await fetch(`${PS_COURIER_BASE}/api/cancel`, {
      method: 'POST',
      headers: psHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ awb: o.awb }),
      signal: AbortSignal.timeout(20000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(r.status).json({ success: false, message: d.error || 'पार्सल कैंसिल नहीं हो सका।' });
    }
    o.psStatusCode = d.refunded ? 'cancelled' : 'cancel_requested';
    o.courierStatusRaw = d.refunded ? 'Cancelled (refunded)' : (d.message || 'Cancellation requested');
    o.courierStatus = d.refunded ? 'ऑर्डर कैंसिल हो गया (Cancelled)' : 'कैंसिलेशन रिक्वेस्ट भेज दी गई है';
    save();
    return res.json({ success: true, refunded: Boolean(d.refunded), message: d.message || 'ऑर्डर कैंसिल हो गया।', order: o });
  } catch (err) {
    return res.status(502).json({ success: false, message: 'PS Courier से कनेक्ट नहीं हो पाया।' });
  }
});

// ---------- Pages ----------
app.get(['/admin', '/admin/', '/admin.html'], (req, res) => {
  sendHtml(res, 'admin.html', 'admin.html not found. Upload admin.html to the main folder on GitHub.');
});

app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'API route not found' }));

app.get('*', (req, res) => {
  sendHtml(res, 'index.html', 'index.html not found. Upload index.html to the main folder on GitHub.');
});

app.listen(PORT, () => {
  console.log(`Pawan Shree Collection v10.1 running on port ${PORT}`);
  console.log(`Storage: ${DATABASE_URL ? 'Neon PostgreSQL (syncing)' : 'data.json'}`);
  console.log(`index.html: ${findHtml('index.html') || 'MISSING'}`);
  console.log(`admin.html: ${findHtml('admin.html') || 'MISSING'}`);
  console.log(`PS Courier API: ${psCourierReady() ? PS_COURIER_BASE : 'NOT SET'} | Auto-book: ${PS_AUTO_BOOK}`);
  console.log(`Cashfree: ${cashfreeReady() ? CF_ENV : 'DEMO'}`);
});
