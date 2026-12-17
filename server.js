const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const axios = require('axios');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

// --- 1. Neon PostgreSQL Connection ---
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Auto-create orders table if not exists
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      order_id VARCHAR(100) PRIMARY KEY,
      customer_name VARCHAR(150),
      phone VARCHAR(20),
      address TEXT,
      pincode VARCHAR(10),
      city VARCHAR(100),
      state VARCHAR(100),
      product_name VARCHAR(255),
      amount NUMERIC(10, 2),
      payment_status VARCHAR(30) DEFAULT 'PENDING',
      order_status VARCHAR(30) DEFAULT 'CREATED',
      tracking_id VARCHAR(100),
      courier_name VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  console.log('Neon DB connected & tables ready.');
}
initDB().catch(err => console.error('DB Init Error:', err));

// --- Cashfree Config ---
const CF_BASE_URL =
  (process.env.CASHFREE_ENV || 'PRODUCTION').toUpperCase() === 'PRODUCTION'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';

const cfHeaders = {
  'x-client-id': process.env.CASHFREE_APP_ID,
  'x-client-secret': process.env.CASHFREE_SECRET_KEY,
  'x-api-version': '2023-08-01',
  'Content-Type': 'application/json'
};

// --- Helper: Auto Parcel Booking (PS Courier) ---
async function bookParcelAutomatically(order) {
  try {
    const psApiUrl = process.env.PS_COURIER_API_URL || 'https://ps-courier.onrender.com/api/book';
    const response = await axios.post(
      psApiUrl,
      {
        order_id: order.order_id,
        customer_name: order.customer_name,
        phone: order.phone,
        address: order.address,
        pincode: order.pincode,
        city: order.city,
        state: order.state,
        product_name: order.product_name,
        weight_kg: 0.5,
        payment_mode: 'PREPAID',
        amount: order.amount
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.PS_COURIER_API_KEY || ''
        },
        timeout: 10000
      }
    );

    const trackingId = response.data?.tracking_id || response.data?.awb || null;
    const courierName = response.data?.courier || 'PS Courier';

    await pool.query(
      `UPDATE orders 
       SET order_status = 'BOOKED', tracking_id = $1, courier_name = $2 
       WHERE order_id = $3`,
      [trackingId, courierName, order.order_id]
    );
    return { booked: true, trackingId, courierName };
  } catch (err) {
    console.error('Auto Parcel Booking Failed:', err.response?.data || err.message);
    return { booked: false, error: err.message };
  }
}

// --- 2. Create Order & Cashfree Payment Session ---
app.post('/api/create-order', async (req, res) => {
  try {
    const {
      customer_name,
      phone,
      address,
      pincode,
      city,
      state,
      product_name,
      amount
    } = req.body;

    const orderId = 'ORD' + Date.now();

    await pool.query(
      `INSERT INTO orders 
       (order_id, customer_name, phone, address, pincode, city, state, product_name, amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [orderId, customer_name, phone, address, pincode, city, state, product_name, amount]
    );

    const cfRes = await axios.post(
      `${CF_BASE_URL}/orders`,
      {
        order_id: orderId,
        order_amount: Number(amount),
        order_currency: 'INR',
        customer_details: {
          customer_id: phone,
          customer_name,
          customer_phone: phone
        }
      },
      { headers: cfHeaders }
    );

    res.json({
      success: true,
      order_id: orderId,
      payment_session_id: cfRes.data.payment_session_id
    });
  } catch (err) {
    console.error('Create Order Error:', err.response?.data || err.message);
    res.status(500).json({ success: false, message: 'Order create karne me error aaya.' });
  }
});

// --- 3. Verify Payment & Trigger Auto Booking ---
app.post('/api/verify-payment', async (req, res) => {
  try {
    const { order_id } = req.body;
    const cfRes = await axios.get(`${CF_BASE_URL}/orders/${order_id}`, { headers: cfHeaders });

    if (cfRes.data.order_status === 'PAID') {
      const updated = await pool.query(
        `UPDATE orders SET payment_status = 'PAID', order_status = 'CONFIRMED' 
         WHERE order_id = $1 RETURNING *`,
        [order_id]
      );

      if (updated.rows.length > 0) {
        const order = updated.rows[0];
        let bookingResult = null;
        if (!order.tracking_id) {
          bookingResult = await bookParcelAutomatically(order);
        }
        return res.json({
          success: true,
          payment_status: 'PAID',
          order,
          booking: bookingResult
        });
      }
    }

    res.json({ success: false, payment_status: cfRes.data.order_status });
  } catch (err) {
    console.error('Verify Payment Error:', err.response?.data || err.message);
    res.status(500).json({ success: false, message: 'Payment verify nahi ho paya.' });
  }
});

// --- 4. Cancel Order (With Payment Lock) ---
app.post('/api/cancel-order', async (req, res) => {
  try {
    const { order_id } = req.body;
    const result = await pool.query(`SELECT * FROM orders WHERE order_id = $1`, [order_id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order nahi mila.' });
    }

    const order = result.rows[0];

    // Cancellation Lock for PAID orders
    if (order.payment_status === 'PAID') {
      return res.status(403).json({
        success: false,
        message: 'Ye order paid hai aur lock ho chuka hai, isse cancel nahi kiya ja sakta.'
      });
    }

    await pool.query(
      `UPDATE orders SET order_status = 'CANCELLED' WHERE order_id = $1`,
      [order_id]
    );

    res.json({ success: true, message: 'Order cancel ho gaya.' });
  } catch (err) {
    console.error('Cancel Order Error:', err.message);
    res.status(500).json({ success: false, message: 'Order cancel karne me error aaya.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Pawan Shree V10 Server running on port ${PORT}`));
