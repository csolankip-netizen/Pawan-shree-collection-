const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || 'Pawan@2026').trim();
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const SESSION_MS = 12 * 60 * 60 * 1000;
const sessions = new Map(); // token -> expiry

const CF_BASE = (process.env.CASHFREE_ENV || '').trim().toUpperCase() === 'PRODUCTION'
  ? 'https://api.cashfree.com/pg/orders'
  : 'https://sandbox.cashfree.com/pg/orders';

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

// ---------- Simple JSON storage (outside static exposure) ----------
function loadDb() {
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

const db = loadDb();

function save() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Data save error:', err.message);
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

function cfHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-version': '2023-08-01',
    'x-client-id': process.env.CASHFREE_APP_ID.trim(),
    'x-client-secret': process.env.CASHFREE_SECRET_KEY.trim()
  };
}

function getBaseUrl(req) {
  const configured = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`.replace(/\/+$/, '');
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

app.use(express.json({ limit: '10mb' }));

// Block accidental exposure of private files if ever placed inside public/
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p.endsWith('data.json') || p.endsWith('data.json.tmp') || p === '/.env' || p === '/server.js') {
    return res.status(404).end();
  }
  next();
});

// Serve static assets from public/ or Public/ only (never __dirname directly)
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(path.join(__dirname, 'Public')));

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    service: 'Pawan Shree Collection v9',
    foundIndex: Boolean(findHtml('index.html')),
    foundAdmin: Boolean(findHtml('admin.html')),
    paymentMode: cashfreeReady() ? 'LIVE' : 'DEMO'
  });
});

// ---------- Admin auth ----------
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

// ---------- Products ----------
app.get('/api/products', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(db.products);
});

app.post('/api/admin/products', requireAdmin, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 120);
  const price = Number(b.price);
  const weight = Number(b.weight) || 1.0;
  const img = typeof b.img === 'string' ? b.img : '';
  if (!name || !Number.isFinite(price) || price <= 0 || !Number.isFinite(weight) || weight <= 0) {
    return res.status(400).json({ success: false, message: 'नाम, कीमत और वजन सही डालें' });
  }
  const product = { id: 'P' + crypto.randomBytes(3).toString('hex').toUpperCase(), name, price: Math.round(price), weight, img };
  db.products.unshift(product);
  save();
  res.json({ success: true, product });
});

app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  db.products = db.products.filter(p => p.id !== req.params.id);
  save();
  res.json({ success: true });
});

// ---------- Orders (customer side — price always taken from server) ----------
app.post('/api/orders', async (req, res) => {
  try {
    const b = req.body || {};
    const product = db.products.find(p => p.id === b.productId);
    if (!product) return res.status(400).json({ success: false, message: 'प्रोडक्ट नहीं मिला' });

    const name = String(b.customerName || '').trim().slice(0, 80);
    const phone = String(b.customerPhone || '').trim();
    const address = String(b.address || '').trim().slice(0, 300);
    const city = String(b.city || '').trim().slice(0, 60);
    const pincode = String(b.pincode || '').trim();
    if (!name || !/^\d{10}$/.test(phone) || !address || !city || !/^\d{6}$/.test(pincode)) {
      return res.status(400).json({ success: false, message: 'सभी जानकारी सही भरें (10 अंक मोबाइल, 6 अंक पिनकोड)' });
    }

    const orderId = 'ORD' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const order = {
      orderId,
      productId: product.id,
      productName: product.name,
      amount: product.price,
      weight: product.weight,
      customerName: name,
      customerPhone: phone,
      address,
      city,
      pincode,
      paymentStatus: 'PENDING',
      paymentSessionId: null,
      courierStatus: 'पेमेंट बाकी है',
      awb: '',
      createdAt: new Date().toISOString()
    };

    const isLive = cashfreeReady();
    if (isLive) {
      const returnUrl = `${getBaseUrl(req)}/?order_id=${orderId}`;
      const r = await fetch(CF_BASE, {
        method: 'POST',
        headers: cfHeaders(),
        body: JSON.stringify({
          order_id: orderId,
          order_amount: product.price,
          order_currency: 'INR',
          customer_details: {
            customer_id: 'CUST_' + phone,
            customer_name: name,
            customer_phone: phone
          },
          order_meta: { return_url: returnUrl }
        })
      });
      const d = await r.json();
      if (!r.ok || !d.payment_session_id) {
        console.error('Cashfree order error:', d);
        return res.status(502).json({ success: false, message: 'पेमेंट शुरू नहीं हो पाया, कृपया दोबारा कोशिश करें' });
      }
      order.paymentSessionId = d.payment_session_id;
    } else {
      order.paymentStatus = 'DEMO (unpaid)';
      order.courierStatus = 'डेमो ऑर्डर (कोई पेमेंट नहीं हुआ)';
    }

    db.orders.unshift(order);
    save();
    res.json({
      success: true,
      orderId,
      amount: order.amount,
      paymentMode: isLive ? 'LIVE' : 'DEMO',
      cfMode: (process.env.CASHFREE_ENV || '').trim().toUpperCase() === 'PRODUCTION' ? 'production' : 'sandbox',
      paymentSessionId: order.paymentSessionId
    });
  } catch (err) {
    console.error('Order creation error:', err);
    res.status(500).json({ success: false, message: 'सर्वर में समस्या आई' });
  }
});

// Verify payment after customer returns from checkout page
app.post('/api/orders/:id/verify', async (req, res) => {
  try {
    const q = String(req.params.id || '').trim().toUpperCase();
    const o = db.orders.find(x => x.orderId.toUpperCase() === q);
    if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
    if (o.paymentStatus === 'PAID' || !cashfreeReady()) {
      return res.json({ success: true, paymentStatus: o.paymentStatus });
    }
    const r = await fetch(`${CF_BASE}/${encodeURIComponent(o.orderId)}`, { headers: cfHeaders() });
    const d = await r.json();
    if (r.ok && d.order_status === 'PAID') {
      o.paymentStatus = 'PAID';
      o.courierStatus = 'ऑर्डर कन्फर्म हो गया (पैकिंग जारी)';
      save();
    }
    res.json({ success: true, paymentStatus: o.paymentStatus });
  } catch (err) {
    console.error('Verify error:', err);
    res.status(500).json({ success: false, message: 'स्टेटस चेक नहीं हो पाया' });
  }
});

// Public tracking: only non-personal fields returned
app.get('/api/orders/:id', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q || (x.awb && x.awb.toUpperCase() === q));
  if (!o) return res.status(404).json({ success: false, message: 'कोई ऑर्डर नहीं मिला' });
  const { orderId, productName, amount, paymentStatus, courierStatus, awb, createdAt } = o;
  res.json({ orderId, productName, amount, paymentStatus, courierStatus, awb, createdAt });
});

// ---------- Orders (admin side) ----------
app.get('/api/admin/orders', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(db.orders);
});

app.post('/api/admin/orders/:id/dispatch', requireAdmin, (req, res) => {
  const q = String(req.params.id || '').trim().toUpperCase();
  const o = db.orders.find(x => x.orderId.toUpperCase() === q);
  if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
  if (o.awb) return res.json({ success: true, order: o });
  if (cashfreeReady() && o.paymentStatus !== 'PAID') {
    return res.status(400).json({ success: false, message: 'पेमेंट कन्फर्म होने के बाद ही डिस्पैच करें' });
  }
  // TODO: replace with the real PS Courier booking API call; this only generates a local AWB
  o.awb = 'PSC' + crypto.randomBytes(4).toString('hex').toUpperCase();
  o.courierStatus = 'डिस्पैच हो गया (In Transit)';
  save();
  res.json({ success: true, order: o });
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
  console.log(`Pawan Shree Collection v9 running on port ${PORT}`);
  console.log(`index.html: ${findHtml('index.html') || 'MISSING'}`);
  console.log(`admin.html: ${findHtml('admin.html') || 'MISSING'}`);
});
