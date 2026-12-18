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
const CUST_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const TRACK_SYNC_COOLDOWN_MS = 2 * 60 * 1000;
const FINAL_STATUS_RE = /delivered$|^cancel|^rto|^rts/i;
const COD_ADVANCE_RS = 50; // ₹50 mandatory advance for COD orders

const VALID_CATEGORIES = ['poshak', 'saree', 'lehenga', 'odhni', 'suit'];
function normalizeCategory(cat) {
  const c = String(cat || '').trim().toLowerCase();
  return VALID_CATEGORIES.includes(c) ? c : 'poshak';
}

const sessions = new Map();
const customerSessions = new Map();
const bookingInFlight = new Set();
const pinCache = new Map();

// Cashfree Config
const CF_ENV = (process.env.CASHFREE_ENV || 'SANDBOX').trim().toUpperCase();
const CF_BASE = CF_ENV === 'PRODUCTION'
  ? 'https://api.cashfree.com/pg/orders'
  : 'https://sandbox.cashfree.com/pg/orders';
const CF_API_VERSION = (process.env.CASHFREE_API_VERSION || '2025-01-01').trim();
const STORE_CONTACT_EMAIL = (process.env.STORE_CONTACT_EMAIL || 'orders@pawanshreecollection.in').trim();

// PS Courier Config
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

const PIN_RE = /^[1-9]\d{5}$/;
const PH_RE = /^[6-9]\d{9}$/;

function makeSvg(bg1, bg2, label) {
  return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="700" viewBox="0 0 600 700">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs>
      <rect width="600" height="700" fill="url(#g)"/>
      <rect x="28" y="28" width="544" height="644" rx="24" fill="none" stroke="#fde68a" stroke-width="3" opacity="0.7"/>
      <text x="300" y="330" text-anchor="middle" fill="#fef3c7" font-family="sans-serif" font-size="38" font-weight="bold">Pawan Shree</text>
      <text x="300" y="378" text-anchor="middle" fill="#fde68a" font-family="sans-serif" font-size="24">Collection</text>
      <text x="300" y="430" text-anchor="middle" fill="#fef3c7" font-family="sans-serif" font-size="18" opacity="0.9">${label}</text>
    </svg>`
  );
}

const DEFAULT_SETTINGS = {
  bannerText: 'FIXED PRICE • एक दाम, सही दाम • फ्री होम डिलीवरी • COD (₹50 एडवांस)',
  codAdvanceAmount: COD_ADVANCE_RS,
  bannerMediaType: 'none',
  bannerMediaUrl: '',
  instagramEmbed: ''
};

const DEFAULT_PRODUCTS = [
  {
    id: 'P201',
    name: 'मस्टर्ड येलो फ्लोरल एम्ब्रॉयडरी लहंगा सेट',
    category: 'lehenga',
    mrp: 3499,
    price: 2499,
    weight: 1.1,
    inStock: true,
    description: 'Colour: Mustard Yellow | रॉयल मस्टर्ड येलो कलर में हैवी फ्लोरल गोटा-जरी एम्ब्रॉयडरी लहंगा सेट, मैचिंग ब्लाउज और बॉर्डर वर्क ओढ़नी सहित। शादी, हल्दी और त्योहारों के लिए परफेक्ट।',
    videoUrl: '',
    img: makeSvg('#ca8a04', '#713f12', 'Mustard Yellow Lehenga')
  },
  {
    id: 'P202',
    name: 'बॉटल ग्रीन जरी एवं फ्लोरल वर्क राजपूती पोशाक',
    category: 'poshak',
    mrp: 3199,
    price: 2299,
    weight: 1.0,
    inStock: true,
    description: 'Colour: Bottle Green | गहरे हरे (बॉटल ग्रीन) रंग में खूबसूरत फूल-पत्ती की कढ़ाई और सुनहरी बॉर्डर वर्क वाली राजपूती पोशाक व ओढ़नी।',
    videoUrl: '',
    img: makeSvg('#15803d', '#052e16', 'Bottle Green Poshak')
  },
  {
    id: 'P203',
    name: 'पीकॉक टील फ्लोरल प्रिंट सूट (मल्टी-शेड ओढ़नी सहित)',
    category: 'suit',
    mrp: 1699,
    price: 1199,
    weight: 0.6,
    inStock: true,
    description: 'Colour: Peacock Teal Blue | पीकॉक टील कलर में आकर्षक फ्लोरल प्रिंट अनस्टिच्ड सूट और हल्की बुटी वर्क वाली मल्टी-शेड (पिंक-सी ग्रीन) ओढ़नी।',
    videoUrl: '',
    img: makeSvg('#0f766e', '#134e4a', 'Peacock Teal Suit')
  },
  {
    id: 'P204',
    name: 'लैवेंडर मौव लहरिया जरी बॉर्डर साड़ी',
    category: 'saree',
    mrp: 2199,
    price: 1499,
    weight: 0.6,
    inStock: true,
    description: 'Colour: Lavender / Mauve Purple | खूबसूरत लैवेंडर मौव शेड में लहरिया पैटर्न, हल्की बुटी और चमकदार स्कैलप कटवर्क बॉर्डर वाली एलिगेंट साड़ी।',
    videoUrl: '',
    img: makeSvg('#9333ea', '#581c87', 'Lavender Leheriya Saree')
  },
  {
    id: 'P205',
    name: 'ऑलिव मस्टर्ड फ्लोरल सूट (लैवेंडर वाइन ओढ़नी)',
    category: 'suit',
    mrp: 1899,
    price: 1299,
    weight: 0.7,
    inStock: true,
    description: 'Colour: Olive Mustard & Lavender Wine | ऑलिव मस्टर्ड फ्लोरल प्रिंट सूट बेस के साथ खूबसूरत डॉटेड और कटवर्क बॉर्डर वाली लैवेंडर-वाइन शेडेड ओढ़नी।',
    videoUrl: '',
    img: makeSvg('#6b7280', '#4c1d95', 'Olive Mustard Suit')
  },
  {
    id: 'P101',
    name: 'रानी पिंक राजपूती पोशाक (Gota Patti)',
    category: 'poshak',
    mrp: 2999,
    price: 2499,
    weight: 1.0,
    inStock: true,
    description: 'प्रीमियम फैब्रिक में हाथ से किया गया गोटा पट्टी वर्क। शादी एवं त्योहारों के लिए शानदार राजपूती पोशाक।',
    videoUrl: '',
    img: 'https://images.unsplash.com/photo-1610030469983-98e550d6193c?auto=format&fit=crop&w=600&q=80'
  }
];

// ---------- Storage ----------
const pool = DATABASE_URL ? new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
let dbReady = false;

function ensureProducts(products) {
  return products.map(p => ({
    ...p,
    category: normalizeCategory(p.category),
    inStock: p.inStock !== false,
    mrp: Number(p.mrp) || 0,
    description: String(p.description || '').trim(),
    videoUrl: String(p.videoUrl || '').trim()
  }));
}

function loadFileDb() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return {
      products: Array.isArray(d.products) ? ensureProducts(d.products) : DEFAULT_PRODUCTS.map(p => ({ ...p })),
      orders: Array.isArray(d.orders) ? d.orders : [],
      customers: Array.isArray(d.customers) ? d.customers : [],
      settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) }
    };
  } catch {
    return {
      products: DEFAULT_PRODUCTS.map(p => ({ ...p })),
      orders: [],
      customers: [],
      settings: { ...DEFAULT_SETTINGS }
    };
  }
}

const db = loadFileDb();

async function initPostgres() {
  if (!pool) return;
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS ps_store_kv (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW());`);
    const res = await pool.query(`SELECT value FROM ps_store_kv WHERE key = 'store_data'`);
    if (res.rows.length > 0 && res.rows[0].value) {
      const d = res.rows[0].value;
      if (Array.isArray(d.products)) db.products = ensureProducts(d.products);
      if (Array.isArray(d.orders)) db.orders = d.orders;
      if (Array.isArray(d.customers)) db.customers = d.customers;
      if (d.settings && typeof d.settings === 'object') db.settings = { ...DEFAULT_SETTINGS, ...d.settings };
    } else {
      await pool.query(
        `INSERT INTO ps_store_kv (key, value, updated_at) VALUES ('store_data', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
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
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Data save error:', err.message);
  }
  if (pool && dbReady) {
    pool.query(
      `INSERT INTO ps_store_kv (key, value, updated_at) VALUES ('store_data', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(db)]
    ).catch(err => console.error('Neon PostgreSQL save error:', err.message));
  }
}

// ---------- Password & Auth Helpers ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return safeEqual(derived, keyHex);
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

function requireCustomer(req, res, next) {
  const token = (req.get('x-customer-token') || req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const s = customerSessions.get(token);
  if (!s || s.exp < Date.now()) {
    customerSessions.delete(token);
    return res.status(401).json({ success: false, message: 'कृपया दोबारा लॉगिन करें' });
  }
  req.customerPhone = s.phone;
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
  return { 'x-api-key': PS_COURIER_KEY, ...extra };
}

function getBaseUrl(req) {
  const configured = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`.replace(/\/+$/, '');
}

function sanitizePublicText(txt) {
  return String(txt || '')
    .replace(/\b(shadowfax|delhivery\s*one|delhivery|shiprocket|india\s*post|dtdc|ps\s*courier|pscourier)\b/gi, 'Courier')
    .replace(/\[?\b306306\s*->\s*306307\b\]?/g, '')
    .replace(/\(\s*(Courier|Surface|Regular|Rural Fallback|Prepaid)\s*\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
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
  return sanitizePublicText(rawSd) || 'ऑर्डर प्रोसेसिंग में है';
}

function upsertCustomer(phone, name) {
  if (!PH_RE.test(phone)) return null;
  let c = db.customers.find(x => x.phone === phone);
  if (!c) {
    c = { phone, name: name || '', passwordHash: '', createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
    db.customers.unshift(c);
  } else {
    if (name && name.trim().length >= 2) c.name = name.trim().slice(0, 80);
    c.lastLoginAt = new Date().toISOString();
  }
  return c;
}

async function lookupPincode(pin) {
  if (!PIN_RE.test(pin)) return {};
  if (pinCache.has(pin)) return pinCache.get(pin);
  let info = {};
  if (psCourierReady()) {
    try {
      const r = await fetch(`${PS_COURIER_BASE}/api/pincode/${encodeURIComponent(pin)}`, { headers: psHeaders(), signal: AbortSignal.timeout(6000) });
      if (r.ok) {
        const j = await r.json();
        if (j && j.city && j.state) info = { city: String(j.city).trim(), state: String(j.state).trim() };
      }
    } catch (_) {}
  }
  if (!info.city || !info.state) {
    try {
      const r = await fetch(`https://api.postalpincode.in/pincode/${encodeURIComponent(pin)}`, { signal: AbortSignal.timeout(6000) });
      const j = await r.json();
      const po = j && j[0] && j[0].PostOffice && j[0].PostOffice[0];
      if (po) info = { city: String(po.District || po.Name || '').trim(), state: String(po.State || '').trim() };
    } catch (_) {}
  }
  if (info.city && info.state) pinCache.set(pin, info);
  return info;
}

function validateForPsCourier(order) {
  if (!PS_SENDER.name || PS_SENDER.name.length < 2) return 'PS_SENDER_NAME सेटिंग सही नहीं है।';
  if (!PH_RE.test(PS_SENDER.phone)) return 'PS_SENDER_PHONE 10 अंकों का वैध मोबाइल नंबर होना चाहिए।';
  if (PS_SENDER.addr.length < 8) return 'PS_SENDER_ADDR कम से कम 8 अक्षरों का पूरा पता होना चाहिए।';
  if (!PIN_RE.test(PS_SENDER.pin)) return 'PS_SENDER_PIN वैध 6 अंकों का पिनकोड होना चाहिए।';
  if (PS_SENDER.city.length < 2 || PS_SENDER.state.length < 2) return 'PS_SENDER_CITY और PS_SENDER_STATE सेट करें।';
  if (!order.customerName || order.customerName.length < 2) return 'ग्राहक का नाम छोटा है।';
  if (!PH_RE.test(String(order.customerPhone || ''))) return 'ग्राहक का मोबाइल नंबर सही नहीं है।';
  if (!order.address || order.address.length < 8) return 'ग्राहक का पता कम से कम 8 अक्षरों का होना चाहिए।';
  if (!PIN_RE.test(String(order.pincode || ''))) return 'ग्राहक का पिनकोड सही नहीं है।';
  if (!order.city || order.city.length < 2) return 'ग्राहक का शहर मौजूद नहीं है।';
  if (!order.state || order.state.length < 2) return 'ग्राहक का राज्य (State) मौजूद नहीं है।';
  return '';
}

async function bookOrderInPsCourier(order) {
  if (order.awb) return { ok: true, alreadyBooked: true, order };
  if (!psCourierReady()) return { ok: false, notConfigured: true, message: 'Render पर PS_COURIER_API_KEY सेट नहीं है।' };
  if (bookingInFlight.has(order.orderId)) return { ok: false, inFlight: true, message: 'यह ऑर्डर अभी बुक हो रहा है।' };

  bookingInFlight.add(order.orderId);
  try {
    if (!order.city || !order.state || order.state.length < 2) {
      const pinInfo = await lookupPincode(String(order.pincode || ''));
      if (!order.city && pinInfo.city) order.city = pinInfo.city;
      if ((!order.state || order.state.length < 2) && pinInfo.state) order.state = pinInfo.state;
    }
    const vErr = validateForPsCourier(order);
    if (vErr) { order.courierError = vErr; save(); return { ok: false, message: vErr }; }

    const itemText = String(order.productName || 'Ethnic Apparel').trim().slice(0, 80);
    const grams = Math.min(50000, Math.max(1, Math.round((Number(order.weight) || 1.0) * 1000)));
    const isCod = order.paymentMethod === 'COD';
    const collectValue = isCod
      ? Math.max(0, Math.round((Number(order.amount) || 0) - (Number(order.advancePaid) || 0)))
      : Math.min(200000, Math.max(1, Math.round(Number(order.amount) || 100)));

    const payload = {
      sender: { ...PS_SENDER },
      parcels: [{
        name: String(order.customerName).trim().slice(0, 80),
        phone: String(order.customerPhone).trim(),
        addr: String(order.address).trim().slice(0, 250),
        pin: String(order.pincode).trim(),
        city: String(order.city).trim().slice(0, 60),
        state: String(order.state).trim().slice(0, 60),
        item: itemText.length >= 2 ? itemText : 'Apparel Parcel',
        value: collectValue > 0 ? collectValue : 1,
        g: grams,
        paymentMode: isCod ? 'cod' : 'prepaid'
      }]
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
      order.courierError = msg; save();
      return { ok: false, message: msg, status: r.status };
    }
    const itemRes = Array.isArray(data.results) ? data.results[0] : null;
    if (!itemRes || !itemRes.ok || !itemRes.awb) {
      const msg = (itemRes && itemRes.error) || 'PS Courier ने बुकिंग स्वीकार नहीं की।';
      order.courierError = msg; save();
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
    order.courierError = msg; save();
    return { ok: false, message: msg };
  } finally {
    bookingInFlight.delete(order.orderId);
  }
}

async function syncOrderTracking(order, force = false) {
  if (!order || order.bookedVia !== 'ps_courier' || !order.awb || !psCourierReady()) return false;
  if (order.psManual && /^PS\d+$/i.test(order.awb)) return false;
  if (FINAL_STATUS_RE.test(order.psStatusCode || '') && !force) return false;
  const lastSync = order.syncedAt ? Date.parse(order.syncedAt) : 0;
  if (!force && Date.now() - lastSync < TRACK_SYNC_COOLDOWN_MS) return false;
  try {
    const r = await fetch(`${PS_COURIER_BASE}/api/track/${encodeURIComponent(order.awb)}`, { headers: psHeaders(), signal: AbortSignal.timeout(15000) });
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
  } catch (_) { return false; }
}

async function markOrderPaidAndBook(order) {
  if (order.paymentMethod === 'COD') {
    if (order.paymentStatus !== 'COD (₹50 Paid)') {
      order.paymentStatus = 'COD (₹50 Paid)';
      order.advancePaid = Number(order.advanceDue) || COD_ADVANCE_RS;
      order.balanceDue = Math.max(0, (Number(order.amount) || 0) - order.advancePaid);
      order.courierStatus = `COD ऑर्डर कन्फर्म (₹${order.advancePaid} एडवांस प्राप्त, बाकी ₹${order.balanceDue} डिलीवरी पर)`;
      order.courierStatusRaw = 'COD Advance Paid';
      save();
    }
  } else {
    if (order.paymentStatus !== 'PAID') {
      order.paymentStatus = 'PAID';
      order.advancePaid = Number(order.amount) || 0;
      order.balanceDue = 0;
      order.courierStatus = 'ऑर्डर कन्फर्म हो गया (पैकिंग जारी)';
      order.courierStatusRaw = 'Paid';
      save();
    }
  }
  if (PS_AUTO_BOOK && psCourierReady() && !order.awb) {
    const res = await bookOrderInPsCourier(order);
    if (!res.ok) console.error('[PS Courier Auto-Book Failed]', order.orderId, res.message);
  }
}

function findHtml(fileName) {
  for (const p of [path.join(__dirname, 'public', fileName), path.join(__dirname, 'Public', fileName), path.join(__dirname, fileName)]) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function sendHtml(res, fileName, fallbackText) {
  const f = findHtml(fileName);
  res.set('Cache-Control', 'no-store');
  if (f) return res.sendFile(f);
  return res.status(404).send(fallbackText);
}

// ---------- Cashfree Webhook ----------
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
      if (o) await markOrderPaidAndBook(o);
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('Cashfree webhook error:', err.message);
    return res.status(400).end();
  }
});

app.use(express.json({ limit: '10mb' }));
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p.endsWith('data.json') || p.endsWith('data.json.tmp') || p === '/.env' || p === '/server.js') return res.status(404).end();
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(path.join(__dirname, 'Public')));

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    service: 'Pawan Shree Collection v14.0',
    database: dbReady ? 'neon_postgres' : 'data_json',
    authMode: 'PHONE_PASSWORD',
    codAdvanceRs: Number(db.settings?.codAdvanceAmount) || COD_ADVANCE_RS,
    cartEnabled: true,
    bannerMedia: true,
    productVideo: true,
    categories: VALID_CATEGORIES,
    paymentMode: cashfreeReady() ? 'LIVE' : 'DEMO',
    psCourierConfigured: psCourierReady(),
    psCourierAutoBook: PS_AUTO_BOOK
  });
});

app.get('/api/settings', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ...DEFAULT_SETTINGS, ...(db.settings || {}) });
});

app.get('/api/pincode/:pin', async (req, res) => {
  const pin = String(req.params.pin || '').trim();
  if (!PIN_RE.test(pin)) return res.status(400).json({});
  res.json(await lookupPincode(pin));
});

// ---------- Customer Auth ----------
app.post('/api/customer/register', (req, res) => {
  const b = req.body || {};
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const password = String(b.password || '').trim();
  const name = String(b.name || '').trim().slice(0, 80);
  if (!PH_RE.test(phone)) return res.status(400).json({ success: false, message: 'सही 10 अंकों का मोबाइल नंबर डालें (6-9 से शुरू)।' });
  if (password.length < 4) return res.status(400).json({ success: false, message: 'पासवर्ड कम से कम 4 अक्षरों या अंकों का होना चाहिए।' });
  let c = db.customers.find(x => x.phone === phone);
  if (c && c.passwordHash) return res.status(409).json({ success: false, message: 'इस नंबर का अकाउंट पहले से बना है। कृपया लॉगिन करें।' });
  if (!c) c = upsertCustomer(phone, name);
  else if (name.length >= 2) c.name = name;
  c.passwordHash = hashPassword(password);
  c.lastLoginAt = new Date().toISOString();
  save();
  const token = crypto.randomBytes(32).toString('hex');
  customerSessions.set(token, { phone, exp: Date.now() + CUST_SESSION_MS });
  res.json({ success: true, token, customer: { phone: c.phone, name: c.name } });
});

app.post('/api/customer/login', (req, res) => {
  const b = req.body || {};
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const password = String(b.password || '').trim();
  if (!PH_RE.test(phone) || !password) return res.status(400).json({ success: false, message: 'सही मोबाइल नंबर और पासवर्ड डालें।' });
  const c = db.customers.find(x => x.phone === phone);
  if (!c || !c.passwordHash) return res.status(401).json({ success: false, message: 'इस नंबर का पासवर्ड सेट नहीं है। कृपया "नया अकाउंट बनाएँ" चुनें।' });
  if (!verifyPassword(password, c.passwordHash)) return res.status(401).json({ success: false, message: 'गलत पासवर्ड! कृपया सही पासवर्ड डालें।' });
  c.lastLoginAt = new Date().toISOString();
  save();
  const token = crypto.randomBytes(32).toString('hex');
  customerSessions.set(token, { phone, exp: Date.now() + CUST_SESSION_MS });
  res.json({ success: true, token, customer: { phone: c.phone, name: c.name } });
});

app.get('/api/customer/me', requireCustomer, (req, res) => {
  const c = db.customers.find(x => x.phone === req.customerPhone) || { phone: req.customerPhone, name: '' };
  res.json({ success: true, customer: { phone: c.phone, name: c.name } });
});

app.get('/api/customer/orders', requireCustomer, (req, res) => {
  const list = db.orders.filter(o => String(o.customerPhone || '') === req.customerPhone);
  res.set('Cache-Control', 'no-store');
  res.json(list.map(o => ({
    orderId: o.orderId, productName: o.productName, amount: o.amount,
    advancePaid: Number(o.advancePaid) || 0,
    balanceDue: Number(o.balanceDue) || 0,
    paymentStatus: o.paymentStatus, paymentMethod: o.paymentMethod || 'ONLINE',
    courierStatus: o.courierStatus || friendlyPublicStatus(o.psStatusCode, o.courierStatusRaw),
    awb: o.awb || '', createdAt: o.createdAt
  })));
});

app.post('/api/customer/logout', (req, res) => {
  const token = (req.get('x-customer-token') || req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  customerSessions.delete(token);
  res.json({ success: true });
});

// ---------- Admin Auth & Settings ----------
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

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const b = req.body || {};
  const allowedTypes = ['none', 'image', 'video'];
  const mType = allowedTypes.includes(String(b.bannerMediaType || '').toLowerCase())
    ? String(b.bannerMediaType).toLowerCase()
    : (db.settings.bannerMediaType || 'none');
  const codAdv = Number(b.codAdvanceAmount);
  db.settings = {
    bannerText: String(b.bannerText ?? db.settings.bannerText ?? DEFAULT_SETTINGS.bannerText).trim().slice(0, 160),
    codAdvanceAmount: (Number.isFinite(codAdv) && codAdv >= 10 && codAdv <= 1000) ? Math.round(codAdv) : (Number(db.settings.codAdvanceAmount) || COD_ADVANCE_RS),
    bannerMediaType: mType,
    bannerMediaUrl: String(b.bannerMediaUrl ?? db.settings.bannerMediaUrl ?? '').trim().slice(0, 200000),
    instagramEmbed: String(b.instagramEmbed ?? db.settings.instagramEmbed ?? '').trim().slice(0, 4000)
  };
  save();
  res.json({ success: true, settings: db.settings });
});

app.get('/api/admin/status', requireAdmin, async (req, res) => {
  let walletBalance = null;
  let walletError = '';
  if (psCourierReady()) {
    try {
      const r = await fetch(`${PS_COURIER_BASE}/api/wallet`, { headers: psHeaders(), signal: AbortSignal.timeout(10000) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && typeof j.balance === 'number') walletBalance = j.balance;
      else walletError = j.error || `HTTP ${r.status}`;
    } catch (e) { walletError = e.message; }
  }
  res.set('Cache-Control', 'no-store');
  res.json({
    paymentMode: cashfreeReady() ? 'LIVE' : 'DEMO',
    database: dbReady ? 'neon_postgres' : 'data_json',
    authMode: 'PHONE_PASSWORD',
    codAdvanceAmount: Number(db.settings?.codAdvanceAmount) || COD_ADVANCE_RS,
    psCourierReady: psCourierReady(),
    psCourierAutoBook: PS_AUTO_BOOK,
    walletBalance,
    walletError,
    customersCount: db.customers.length
  });
});

app.get('/api/admin/customers', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const enriched = db.customers.map(c => ({
    phone: c.phone, name: c.name || '', hasPassword: Boolean(c.passwordHash),
    createdAt: c.createdAt, lastLoginAt: c.lastLoginAt,
    ordersCount: db.orders.filter(o => String(o.customerPhone || '') === c.phone).length,
    totalSpent: db.orders
      .filter(o => String(o.customerPhone || '') === c.phone && /PAID|COD \(₹\d+ Paid\)/i.test(o.paymentStatus || ''))
      .reduce((s, o) => s + (Number(o.amount) || 0), 0)
  }));
  res.json(enriched);
});

// ---------- Products ----------
app.get('/api/products', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const cat = String(req.query.category || '').trim().toLowerCase();
  let list = db.products;
  if (cat && cat !== 'all' && VALID_CATEGORIES.includes(cat)) {
    list = list.filter(p => normalizeCategory(p.category) === cat);
  }
  res.json(list);
});

app.post('/api/admin/products', requireAdmin, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const category = normalizeCategory(b.category);
  const mrp = Number(b.mrp) || 0;
  const price = Number(b.price);
  const weight = Number(b.weight) || 1.0;
  const description = String(b.description || '').trim().slice(0, 400);
  const videoUrl = String(b.videoUrl || '').trim().slice(0, 500);
  const inStock = b.inStock !== false;
  const img = typeof b.img === 'string' ? b.img : '';
  if (name.length < 2 || !Number.isFinite(price) || price <= 0 || !Number.isFinite(weight) || weight <= 0 || weight > 50) {
    return res.status(400).json({ success: false, message: 'सही नाम, कीमत (₹1+) और वजन (0.1–50 kg) डालें' });
  }
  const product = {
    id: 'P' + crypto.randomBytes(3).toString('hex').toUpperCase(),
    name, category, mrp: mrp > price ? Math.round(mrp) : 0, price: Math.round(price),
    weight: Number(weight.toFixed(2)), description, videoUrl, inStock, img
  };
  db.products.unshift(product);
  save();
  res.json({ success: true, product });
});

app.put('/api/admin/products/:id', requireAdmin, (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ success: false, message: 'प्रोडक्ट नहीं मिला' });
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = String(b.name).trim().slice(0, 80);
    if (name.length < 2) return res.status(400).json({ success: false, message: 'नाम कम से कम 2 अक्षर का हो' });
    p.name = name;
  }
  if (b.category !== undefined) p.category = normalizeCategory(b.category);
  if (b.price !== undefined) {
    const price = Number(b.price);
    if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ success: false, message: 'सही कीमत डालें' });
    p.price = Math.round(price);
  }
  if (b.mrp !== undefined) {
    const mrp = Number(b.mrp) || 0;
    p.mrp = mrp > p.price ? Math.round(mrp) : 0;
  }
  if (b.weight !== undefined) {
    const weight = Number(b.weight);
    if (!Number.isFinite(weight) || weight <= 0 || weight > 50) return res.status(400).json({ success: false, message: 'सही वजन डालें' });
    p.weight = Number(weight.toFixed(2));
  }
  if (b.description !== undefined) p.description = String(b.description || '').trim().slice(0, 400);
  if (b.videoUrl !== undefined) p.videoUrl = String(b.videoUrl || '').trim().slice(0, 500);
  if (b.inStock !== undefined) p.inStock = Boolean(b.inStock);
  if (typeof b.img === 'string' && b.img.trim()) p.img = b.img;
  save();
  res.json({ success: true, product: p });
});

app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  db.products = db.products.filter(p => p.id !== req.params.id);
  save();
  res.json({ success: true });
});

// ---------- Orders (Supports Multi-Item Cart + Single Buy + ₹50 COD Advance via Cashfree) ----------
app.post('/api/orders', async (req, res) => {
  try {
    const b = req.body || {};
    let cartItems = [];
    if (Array.isArray(b.items) && b.items.length > 0) {
      for (const it of b.items) {
        const prod = db.products.find(p => p.id === it.productId);
        if (!prod) return res.status(400).json({ success: false, message: 'कार्ट में कोई प्रोडक्ट नहीं मिला।' });
        if (prod.inStock === false) return res.status(400).json({ success: false, message: `"${prod.name}" अभी आउट ऑफ स्टॉक है।` });
        const qty = Math.min(20, Math.max(1, Math.round(Number(it.qty) || 1)));
        cartItems.push({ product: prod, qty });
      }
    } else if (b.productId) {
      const prod = db.products.find(p => p.id === b.productId);
      if (!prod) return res.status(400).json({ success: false, message: 'प्रोडक्ट नहीं मिला' });
      if (prod.inStock === false) return res.status(400).json({ success: false, message: 'यह आइटम अभी स्टॉक में नहीं है (Out of Stock)।' });
      cartItems.push({ product: prod, qty: 1 });
    } else {
      return res.status(400).json({ success: false, message: 'कृपया कम से कम एक आइटम चुनें।' });
    }

    const totalAmount = cartItems.reduce((sum, x) => sum + (Math.round(x.product.price) * x.qty), 0);
    const totalWeight = Number(cartItems.reduce((sum, x) => sum + ((Number(x.product.weight) || 1.0) * x.qty), 0).toFixed(2));
    const combinedName = cartItems.map(x => x.qty > 1 ? `${x.product.name} (x${x.qty})` : x.product.name).join(', ').slice(0, 120);
    const primaryProduct = cartItems[0].product;

    const name = String(b.customerName || '').trim().slice(0, 80);
    const phone = String(b.customerPhone || '').replace(/\D/g, '');
    const address = String(b.address || '').trim().slice(0, 250);
    let city = String(b.city || '').trim().slice(0, 60);
    let state = String(b.state || '').trim().slice(0, 60);
    const pincode = String(b.pincode || '').replace(/\D/g, '');
    const totalQty = cartItems.reduce((sum, x) => sum + x.qty, 0);
    let paymentMethod = String(b.paymentMethod || 'ONLINE').trim().toUpperCase() === 'COD' ? 'COD' : 'ONLINE';
    if (paymentMethod === 'COD' && totalQty > 1) {
      return res.status(400).json({ success: false, message: 'COD (कैश ऑन डिलीवरी) केवल 1 पीस के ऑर्डर पर उपलब्ध है। 1 से ज़्यादा पीस के लिए कृपया ऑनलाइन पेमेंट चुनें।' });
    }

    if (name.length < 2) return res.status(400).json({ success: false, message: 'कृपया पूरा नाम भरें।' });
    if (!PH_RE.test(phone)) return res.status(400).json({ success: false, message: 'सही 10 अंकों का मोबाइल नंबर भरें।' });
    if (address.length < 8) return res.status(400).json({ success: false, message: 'कृपया पूरा पता लिखें।' });
    if (!PIN_RE.test(pincode)) return res.status(400).json({ success: false, message: 'सही 6 अंकों का पिनकोड भरें।' });
    if (city.length < 2 || state.length < 2) {
      const pinInfo = await lookupPincode(pincode);
      if (city.length < 2 && pinInfo.city) city = pinInfo.city;
      if (state.length < 2 && pinInfo.state) state = pinInfo.state;
    }
    if (city.length < 2 || state.length < 2) return res.status(400).json({ success: false, message: 'कृपया शहर और राज्य (State) दोनों भरें।' });

    upsertCustomer(phone, name);
    const codAdvSetting = Number(db.settings?.codAdvanceAmount) || COD_ADVANCE_RS;
    const isCod = paymentMethod === 'COD';
    const chargeNow = isCod ? Math.min(codAdvSetting, totalAmount) : totalAmount;
    const orderId = 'ORD' + crypto.randomBytes(4).toString('hex').toUpperCase();

    const order = {
      orderId,
      productId: primaryProduct.id,
      productName: combinedName,
      items: cartItems.map(x => ({ productId: x.product.id, name: x.product.name, price: Math.round(x.product.price), qty: x.qty })),
      amount: totalAmount,
      advanceDue: isCod ? chargeNow : totalAmount,
      advancePaid: 0,
      balanceDue: isCod ? Math.max(0, totalAmount - chargeNow) : 0,
      weight: totalWeight || 1.0,
      customerName: name, customerPhone: phone,
      address, city, state, pincode,
      paymentMethod,
      paymentStatus: isCod ? `COD PENDING (₹${chargeNow} Adv)` : 'PENDING',
      paymentSessionId: null,
      courierStatus: isCod ? `₹${chargeNow} एडवांस पेमेंट बाकी है (तभी COD स्वीकार होगा)` : 'पेमेंट बाकी है',
      courierStatusRaw: isCod ? 'Awaiting COD Advance' : 'Pending payment',
      awb: '', bookedVia: '', psManual: false, courierPartner: '', psFee: 0, psWeightG: 0,
      psStatusCode: '', riderName: '', riderPhone: '', timeline: [], courierError: '',
      syncedAt: null, createdAt: new Date().toISOString()
    };

    const isLive = cashfreeReady();
    if (isLive) {
      const base = getBaseUrl(req);
      const r = await fetch(CF_BASE, {
        method: 'POST', headers: cfHeaders(),
        body: JSON.stringify({
          order_id: orderId,
          order_amount: chargeNow,
          order_currency: 'INR',
          customer_details: { customer_id: 'CUST_' + phone, customer_name: name, customer_email: STORE_CONTACT_EMAIL, customer_phone: phone },
          order_meta: { return_url: `${base}/?order_id=${orderId}`, notify_url: `${base}/api/cashfree-webhook` },
          order_note: isCod
            ? `Pawan Shree Collection COD Advance ₹${chargeNow} - ${orderId}`
            : `Pawan Shree Collection Prepaid - ${orderId}`
        }),
        signal: AbortSignal.timeout(15000)
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.payment_session_id) return res.status(502).json({ success: false, message: 'पेमेंट शुरू नहीं हो पाया, कृपया दोबारा कोशिश करें।' });
      order.paymentSessionId = d.payment_session_id;
    } else {
      order.paymentStatus = isCod ? `DEMO COD (₹${chargeNow} unpaid)` : 'DEMO (unpaid)';
      order.courierStatus = 'डेमो ऑर्डर (कोई पेमेंट नहीं हुआ)';
      order.courierStatusRaw = 'DEMO (unpaid)';
    }

    db.orders.unshift(order);
    save();
    res.json({
      success: true, orderId, amount: totalAmount, chargeNow,
      paymentMethod, paymentMode: isLive ? 'LIVE' : 'DEMO',
      cfMode: CF_ENV === 'PRODUCTION' ? 'production' : 'sandbox',
      paymentSessionId: order.paymentSessionId
    });
  } catch (err) {
    console.error('Order creation error:', err);
    res.status(500).json({ success: false, message: 'सर्वर में समस्या आई' });
  }
});

app.post('/api/orders/:id/verify', async (req, res) => {
  try {
    const q = String(req.params.id || '').trim().toUpperCase();
    const o = db.orders.find(x => x.orderId.toUpperCase() === q);
    if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
    if (o.paymentStatus === 'PAID' || /COD \(₹\d+ Paid\)/i.test(o.paymentStatus || '')) {
      if (PS_AUTO_BOOK && psCourierReady() && !o.awb) await markOrderPaidAndBook(o);
      return res.json({ success: true, paymentStatus: o.paymentStatus });
    }
    if (!cashfreeReady()) return res.json({ success: true, paymentStatus: o.paymentStatus });
    const r = await fetch(`${CF_BASE}/${encodeURIComponent(o.orderId)}`, { headers: cfHeaders(), signal: AbortSignal.timeout(15000) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && String(d.order_status || '').toUpperCase() === 'PAID') await markOrderPaidAndBook(o);
    res.json({ success: true, paymentStatus: o.paymentStatus });
  } catch (err) {
    res.status(500).json({ success: false, message: 'स्टेटस चेक नहीं हो पाया' });
  }
});

app.get('/api/orders/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q || (x.awb && x.awb.toUpperCase() === q));
  if (!o) return res.status(404).json({ success: false, message: 'कोई ऑर्डर नहीं मिला' });
  await syncOrderTracking(o, false);
  const prod = db.products.find(p => p.id === o.productId);
  const publicTimeline = Array.isArray(o.timeline)
    ? o.timeline.slice(0, 8).map(ev => ({ ts: ev.ts || '', loc: sanitizePublicText(ev.loc || ''), st: sanitizePublicText(ev.st || ''), rem: sanitizePublicText(ev.rem || '') }))
    : [];
  res.json({
    orderId: o.orderId, productName: o.productName, productImg: prod ? prod.img : '',
    amount: o.amount, advancePaid: Number(o.advancePaid) || 0, balanceDue: Number(o.balanceDue) || 0,
    paymentStatus: o.paymentStatus, paymentMethod: o.paymentMethod || 'ONLINE',
    courierStatus: o.courierStatus || friendlyPublicStatus(o.psStatusCode, o.courierStatusRaw),
    awb: o.awb || '', timeline: publicTimeline, createdAt: o.createdAt
  });
});

app.get('/api/admin/orders', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(db.orders);
});

app.post('/api/admin/orders/:id/dispatch', requireAdmin, async (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
  if (o.awb) return res.json({ success: true, order: o });
  const isPaid = o.paymentStatus === 'PAID' || /COD \(₹\d+ Paid\)/i.test(o.paymentStatus || '');
  if (cashfreeReady() && !isPaid) {
    return res.status(400).json({ success: false, message: 'पूरा पेमेंट (PAID) या COD ₹50 एडवांस कन्फर्म होने के बाद ही डिस्पैच करें।' });
  }
  if (!psCourierReady()) return res.status(400).json({ success: false, message: 'Render में PS_COURIER_API_KEY सेट नहीं है।' });
  const out = await bookOrderInPsCourier(o);
  if (!out.ok) return res.status(out.status === 402 ? 402 : 400).json({ success: false, message: out.message });
  res.json({ success: true, order: out.order, balance: out.balance });
});

app.post('/api/admin/orders/:id/sync', requireAdmin, async (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
  const ok = await syncOrderTracking(o, true);
  res.json({ success: ok, order: o, message: ok ? 'स्टेटस अपडेट हो गया।' : 'लाइव ट्रैकिंग अभी उपलब्ध नहीं है।' });
});

app.post('/api/admin/orders/:id/cancel', requireAdmin, async (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
  if (o.paymentStatus === 'PAID' || /COD \(₹\d+ Paid\)/i.test(o.paymentStatus || '')) {
    return res.status(403).json({ success: false, message: 'यह ऑर्डर पेमेंट कन्फर्म होने के बाद लॉक है — यहाँ से कैंसिल नहीं किया जा सकता।' });
  }
  if (!o.awb) {
    o.psStatusCode = 'cancelled';
    o.courierStatusRaw = 'Cancelled by admin';
    o.courierStatus = 'ऑर्डर कैंसिल हो गया (Cancelled)';
    save();
    return res.json({ success: true, refunded: false, message: 'ऑर्डर कैंसिल हो गया।', order: o });
  }
  if (o.bookedVia !== 'ps_courier' || !psCourierReady()) return res.status(400).json({ success: false, message: 'यह ऑर्डर PS Courier API से बुक नहीं हुआ है।' });
  try {
    const r = await fetch(`${PS_COURIER_BASE}/api/cancel`, {
      method: 'POST', headers: psHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ awb: o.awb }), signal: AbortSignal.timeout(20000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ success: false, message: d.error || 'पार्सल कैंसिल नहीं हो सका।' });
    o.psStatusCode = d.refunded ? 'cancelled' : 'cancel_requested';
    o.courierStatusRaw = d.refunded ? 'Cancelled (refunded)' : (d.message || 'Cancellation requested');
    o.courierStatus = d.refunded ? 'ऑर्डर कैंसिल हो गया (Cancelled)' : 'कैंसिलेशन रिक्वेस्ट भेज दी गई है';
    save();
    res.json({ success: true, refunded: Boolean(d.refunded), message: d.message || 'ऑर्डर कैंसिल हो गया।', order: o });
  } catch (_) { res.status(502).json({ success: false, message: 'PS Courier से कनेक्ट नहीं हो पाया।' }); }
});


// ---------- PWA Static Files ----------
const PWA_FILES = ['manifest.json', 'admin-manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png', 'admin-icon-192.png', 'admin-icon-512.png'];
PWA_FILES.forEach(fn => {
  app.get('/' + fn, (req, res) => {
    const f = findHtml(fn);
    if (f) {
      if (fn === 'sw.js' || fn.endsWith('.json')) res.set('Cache-Control', 'no-store');
      return res.sendFile(f);
    }
    return res.status(404).end();
  });
});

app.get(['/admin', '/admin/', '/admin.html'], (req, res) => sendHtml(res, 'admin.html', 'admin.html not found.'));
app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'API route not found' }));
app.get('*', (req, res) => sendHtml(res, 'index.html', 'index.html not found.'));

app.listen(PORT, () => {
  console.log(`Pawan Shree Collection v14.0 running on port ${PORT}`);
});
