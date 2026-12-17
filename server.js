const express = require('express');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Pawan@2026';

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'Pawan Shree Collection v6' });
});

// Admin Login Verification (Name, Phone, Email + Password)
app.post('/api/admin/login', (req, res) => {
  const { name, phone, email, password } = req.body;
  if (!name || !phone || !email || !password) {
    return res.status(400).json({ success: false, message: 'सभी जानकारी भरना ज़रूरी है।' });
  }
  if (password !== ADMIN_PASSWORD) {
    return res.status(401).json({ success: false, message: 'गलत पासवर्ड! केवल एडमिन ही लॉगिन कर सकते हैं।' });
  }
  return res.json({ success: true, message: 'लॉगिन सफल' });
});

// Background Cashfree Order Endpoint
app.post('/api/create-order', async (req, res) => {
  const { orderId, amount, customerName, customerPhone } = req.body;
  const appId = process.env.CASHFREE_APP_ID;
  const secretKey = process.env.CASHFREE_SECRET_KEY;

  if (!appId || !secretKey || appId.includes('your_')) {
    return res.json({ status: 'ok', mode: 'DEMO', orderId, amount });
  }

  try {
    const baseUrl = process.env.CASHFREE_ENV === 'PRODUCTION'
      ? 'https://api.cashfree.com/pg/orders'
      : 'https://sandbox.cashfree.com/pg/orders';

    const cfRes = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-version': '2023-08-01',
        'x-client-id': appId,
        'x-client-secret': secretKey
      },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: amount,
        order_currency: 'INR',
        customer_details: {
          customer_id: 'CUST_' + customerPhone,
          customer_name: customerName,
          customer_phone: customerPhone
        }
      })
    });
    const data = await cfRes.json();
    return res.json({ status: 'ok', mode: 'LIVE', data });
  } catch (err) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

// Background PS Courier Booking Endpoint
app.post('/api/ps-courier/book', (req, res) => {
  const { orderId } = req.body;
  const awb = 'PSC' + Math.floor(10000000 + Math.random() * 90000000);
  res.json({ status: 'ok', orderId, awb, courier: 'PS Courier' });
});

// Dedicated Admin Page Route
app.get('/admin', (req, res) => {
  const publicAdmin = path.join(__dirname, 'public', 'admin.html');
  if (fs.existsSync(publicAdmin)) return res.sendFile(publicAdmin);
  const rootAdmin = path.join(__dirname, 'admin.html');
  if (fs.existsSync(rootAdmin)) return res.sendFile(rootAdmin);
  res.status(404).send('admin.html not found');
});

// Customer Storefront Fallback
app.get('*', (req, res) => {
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.status(404).send('index.html not found');
});

app.listen(PORT, () => {
  console.log(`Pawan Shree Collection running on port ${PORT}`);
});
