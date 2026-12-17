const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf.toString();
  }
}));

// Serve the static frontend from /public
app.use(express.static(path.join(__dirname, 'public')));

// Environment Variables (Set these in Render Dashboard -> Environment)
const PORT = process.env.PORT || 3000;
const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID || '';
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY || '';
const CASHFREE_ENV = process.env.CASHFREE_ENV || 'SANDBOX'; // 'SANDBOX' or 'PRODUCTION'
const CASHFREE_BASE_URL = CASHFREE_ENV === 'PRODUCTION'
  ? 'https://api.cashfree.com/pg'
  : 'https://sandbox.cashfree.com/pg';

const PS_COURIER_API_URL = process.env.PS_COURIER_API_URL || 'https://ps-courier.onrender.com/api/orders';
const PS_COURIER_API_KEY = process.env.PS_COURIER_API_KEY || '';

// Health Check API
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    service: 'Pawan Shree Collection (Cashfree + PS Courier)',
    env: CASHFREE_ENV
  });
});

// 1. Create Cashfree Payment Order
app.post('/api/create-order', async (req, res) => {
  try {
    const { orderId, amount, customerName, customerPhone, customerEmail, returnUrl } = req.body;

    if (!orderId || !amount || !customerPhone) {
      return res.status(400).json({ error: 'orderId, amount, and customerPhone are required' });
    }

    const payload = {
      order_id: orderId,
      order_amount: Number(amount),
      order_currency: 'INR',
      customer_details: {
        customer_id: `cust_${customerPhone}`,
        customer_name: customerName || 'Customer',
        customer_email: customerEmail || 'customer@pawanshree.in',
        customer_phone: customerPhone
      },
      order_meta: {
        return_url: returnUrl || `${req.protocol}://${req.get('host')}/?order_id={order_id}`
      }
    };

    const response = await fetch(`${CASHFREE_BASE_URL}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-version': '2023-08-01',
        'x-client-id': CASHFREE_APP_ID,
        'x-client-secret': CASHFREE_SECRET_KEY
      },
      body: JSON.stringify(payload)
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: data.message || 'Cashfree order creation failed', details: data });
    }

    res.json({
      success: true,
      order_id: data.order_id,
      payment_session_id: data.payment_session_id,
      order_status: data.order_status
    });
  } catch (err) {
    console.error('Create Order Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 2. Verify Cashfree Order Status
app.get('/api/order-status/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const response = await fetch(`${CASHFREE_BASE_URL}/orders/${orderId}`, {
      method: 'GET',
      headers: {
        'x-api-version': '2023-08-01',
        'x-client-id': CASHFREE_APP_ID,
        'x-client-secret': CASHFREE_SECRET_KEY
      }
    });

    const data = await response.json();
    res.status(response.status).json(data);
  } catch (err) {
    console.error('Order Status Error:', err);
    res.status(500).json({ error: 'Failed to fetch order status' });
  }
});

// 3. Book Parcel on PS Courier (pscourier.in / ps-courier.onrender.com)
app.post('/api/ps-courier/book', async (req, res) => {
  try {
    const { orderId, customerName, customerPhone, address, city, state, pincode, weightKg, itemsSummary } = req.body;

    const parcelPayload = {
      reference_id: orderId,
      pickup_pincode: '306307', // Peepaliya Kalan, Pali
      delivery_name: customerName,
      delivery_phone: customerPhone,
      delivery_address: address,
      delivery_city: city,
      delivery_state: state,
      delivery_pincode: pincode,
      weight_kg: Number(weightKg) || 0.5,
      payment_mode: 'PREPAID',
      product_description: itemsSummary || 'Rajasthani Ethnic Wear'
    };

    const response = await fetch(PS_COURIER_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${PS_COURIER_API_KEY}`
      },
      body: JSON.stringify(parcelPayload)
    });

    const data = await response.json();
    res.status(response.status).json(data);
  } catch (err) {
    console.error('PS Courier Booking Error:', err);
    res.status(500).json({ error: 'Failed to book parcel on PS Courier' });
  }
});

// 4. Cashfree Webhook Handler
app.post('/api/webhook/cashfree', (req, res) => {
  try {
    const signature = req.headers['x-webhook-signature'];
    const timestamp = req.headers['x-webhook-timestamp'];

    if (signature && timestamp && CASHFREE_SECRET_KEY) {
      const signedPayload = timestamp + req.rawBody;
      const expectedSignature = crypto
        .createHmac('sha256', CASHFREE_SECRET_KEY)
        .update(signedPayload)
        .digest('base64');

      if (signature !== expectedSignature) {
        return res.status(401).send('Invalid signature');
      }
    }

    const event = req.body;
    console.log('Cashfree Webhook Event:', event?.type, event?.data?.order?.order_id);
    res.status(200).send('OK');
  } catch (err) {
    console.error('Webhook Error:', err);
    res.status(500).send('Webhook Error');
  }
});

// Fallback to index.html for any non-API route
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (${CASHFREE_ENV} mode)`);
});
