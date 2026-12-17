const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';          // no default password
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json'); // keep outside public/
const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const SESSION_MS = 12 * 60 * 60 * 1000;
const sessions = new Map(); // token -> expiry

const CF_BASE = process.env.CASHFREE_ENV === 'PRODUCTION'
  ? 'https://api.cashfree.com/pg/orders'
  : 'https://sandbox.cashfree.com/pg/orders';

const DEFAULT_PRODUCTS = [
  { id: 'P101', name: 'रानी पिंक राजपूती पोशाक (Gota Patti)', price: 2499, weight: 1.0, img: '' },
  { id: 'P102', name: 'केसरिया पीला कुर्ती कांचली व ओढ़नी', price: 1599, weight: 0.7, img: '' },
  { id: 'P103', name: 'गजरी रंग लहंगा सेट (Pure Cotton)', price: 1899, weight: 0.9, img: '' }
];

// ---------- Simple JSON storage (replace with a database for scale) ----------
function loadDb() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return { products: d.products || DEFAULT_PRODUCTS, orders: d.orders || [] };
  } catch {
    return { products: DEFAULT_PRODUCTS.map(p => ({ ...p })), orders: [] };
  }
}
const db = loadDb();
function save() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// ---------- Helpers ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function requireAdmin(req, res, next) {
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  const s = sessions.get(token);
  if (!s || s.exp < Date.now()) {
    sessions.delete(token);
    return res.status(401).json({ success: false, message: 'लॉगिन ज़रूरी है' });
  }
  next();
}

function cashfreeReady() {
  const id = process.env.CASHFREE_APP_ID || '';
  return !!(id && !id.startsWith('your_') && process.env.CASHFREE_SECRET_KEY);
}

function cfHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-version': '2023-08-01',
    'x-client-id': process.env.CASHFREE_APP_ID,
    'x-client-secret': process.env.CASHFREE_SECRET_KEY
  };
}

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'Pawan Shree Collection v7' });
});

// ---------- Admin auth ----------
app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) {
    return res.status(503).json({ success: false, message: 'सर्वर पर ADMIN_PASSWORD सेट नहीं है' });
  }
  const { password } = req.body || {};
  if (!password || !safeEqual(password, ADMIN_PASSWORD)) {
    return res.status(401).json({ success: false, message: 'गलत पासवर्ड!' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { exp: Date.now() + SESSION_MS });
  res.json({ success: true, token });
});

// ---------- Products ----------
app.get('/api/products', (req, res) => res.json(db.products));

app.post('/api/admin/products', requireAdmin, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 120);
  const price = Number(b.price);
  const weight = Number(b.weight) || 1.0;
  const img = typeof b.img === 'string' ? b.img : '';
  if (!name || !(price > 0) || !(weight > 0)) {
    return res.status(400).json({ success: false, message: 'नाम, कीमत और वजन सही डालें' });
  }
  const product = { id: 'P' + crypto.randomBytes(3).toString('hex'), name, price, weight, img };
  db.products.unshift(product);
  save();
  res.json({ success: true, product });
});

app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  db.products = db.products.filter(p => p.id !== req.params.id);
  save();
  res.json({ success: true });
});

// ---------- Orders (customer side) ----------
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
      return res.status(400).json({ success: false, message: 'सभी जानकारी सही भरें' });
    }

    const orderId = 'ORD' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const order = {
      orderId, productId: product.id, productName: product.name,
      amount: product.price,            // price always comes from the server, never the client
      weight: product.weight,
      customerName: name, customerPhone: phone, address, city, pincode,
      paymentStatus: 'PENDING', paymentSessionId: null,
      courierStatus: 'पेमेंट बाकी है', awb: '', createdAt: new Date().toISOString()
    };

    if (cashfreeReady()) {
      const r = await fetch(CF_BASE, {
        method: 'POST',
        headers: cfHeaders(),
        body: JSON.stringify({
          order_id: orderId,
          order_amount: product.price,
          order_currency: 'INR',
          customer_details: { customer_id: 'CUST_' + phone, customer_name: name, customer_phone: phone },
          order_meta: { return_url: `${PUBLIC_URL}/?order_id=${orderId}` }
        })
      });
      const d = await r.json();
      if (!r.ok || !d.payment_session_id) {
        return res.status(502).json({ success: false, message: 'पेमेंट शुरू नहीं हो पाया, कृपया दोबारा कोशिश करें' });
      }
      order.paymentSessionId = d.payment_session_id;
    } else {
      // Demo mode: nothing is charged, and the order is marked as such
      order.paymentStatus = 'DEMO (unpaid)';
      order.courierStatus = 'डेमो ऑर्डर (पेमेंट नहीं हुआ)';
    }

    db.orders.unshift(order);
    save();
    res.json({
      success: true,
      orderId,
      amount: order.amount,
      paymentMode: cashfreeReady() ? 'LIVE' : 'DEMO',
      cfMode: process.env.CASHFREE_ENV === 'PRODUCTION' ? 'production' : 'sandbox',
      paymentSessionId: order.paymentSessionId
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'सर्वर में समस्या आई' });
  }
});

// Customer returns from payment page: confirm status with Cashfree
app.post('/api/orders/:id/verify', async (req, res) => {
  try {
    const o = db.orders.find(x => x.orderId === req.params.id);
    if (!o) return res.status(404).json({ success: false, message: 'ऑर्डर नहीं मिला' });
    if (o.paymentStatus === 'PAID' || !cashfreeReady()) {
      return res.json({ success: true, paymentStatus: o.paymentStatus });
    }
    const r = await fetch(`${CF_BASE}/${o.orderId}`, { headers: cfHeaders() });
    const d = await r.json();
    if (r.ok && d.order_status === 'PAID') {
      o.paymentStatus = 'PAID';
      o.courierStatus = 'ऑर्डर कन्फर्म हो गया (पैकिंग जारी)';
      save();
    }
    res.json({ success: true, paymentStatus: o.paymentStatus });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'स्टेटस चेक नहीं हो पाया' });
  }
});

// Tracking: only non-personal fields are returned
app.get('/api/orders/:id', (req, res) => {
  const q = req.params.id.trim().toUpperCase();
  const o = db.orders.find(x => x.orderId === q || (x.awb && x.awb === q));
  if (!o) return res.status(404).json({ success: false, message: 'कोई ऑर्डर नहीं मिला' });
  const { orderId, productName, amount, paymentStatus, courierStatus, awb, createdAt } = o;
  res.json({ orderId, productName, amount, paymentStatus, courierStatus, awb, createdAt });
});

// ---------- Orders (admin side) ----------
app.get('/api/admin/orders', requireAdmin, (req, res) => res.json(db.orders));

app.post('/api/admin/orders/:id/dispatch', requireAdmin, (req, res) => {
  const o = db.orders.find(x => x.orderId === req.params.id);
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
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'Not found' }));

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`Pawan Shree Collection v7 running on port ${PORT}`);
});
