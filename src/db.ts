import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: {
    rejectUnauthorized: false,
  },
  max: 10, // Neon connection pool optimal setting
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

export async function initDb() {
  const client = await pool.connect();
  try {
    console.log("🐘 Connecting to Neon PostgreSQL database...");

    // 1. Users Table
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        name VARCHAR(255),
        phone VARCHAR(20),
        role VARCHAR(32) DEFAULT 'CUSTOMER',
        is_profile_complete BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // 2. OTP Sessions Table
    await client.query(`
      CREATE TABLE IF NOT EXISTS otps (
        email VARCHAR(255) PRIMARY KEY,
        hashed_otp VARCHAR(255) NOT NULL,
        expires_at BIGINT NOT NULL,
        attempts INT DEFAULT 0,
        last_sent_at BIGINT NOT NULL
      );
    `);

    // 3. Products Table
    await client.query(`
      CREATE TABLE IF NOT EXISTS products (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        category VARCHAR(100) NOT NULL,
        price INT NOT NULL,
        original_price INT NOT NULL,
        images JSONB NOT NULL,
        background VARCHAR(32) NOT NULL,
        tag VARCHAR(100) NOT NULL,
        rating VARCHAR(10) NOT NULL,
        rating_count INT NOT NULL,
        description TEXT NOT NULL,
        stock INT NOT NULL DEFAULT 100,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // 4. Orders Table with unique razorpay_payment_id constraint
    await client.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id VARCHAR(64) PRIMARY KEY,
        order_number VARCHAR(64) UNIQUE NOT NULL,
        user_id VARCHAR(64) REFERENCES users(id),
        customer JSONB NOT NULL,
        shipping_address JSONB NOT NULL,
        items JSONB NOT NULL,
        subtotal INT NOT NULL,
        shipping_fee INT NOT NULL,
        total_amount INT NOT NULL,
        status VARCHAR(64) NOT NULL,
        razorpay_order_id VARCHAR(128) UNIQUE,
        razorpay_payment_id VARCHAR(128) UNIQUE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // 5. Store Settings Table (Announcement, Marquee, Promo banner)
    await client.query(`
      CREATE TABLE IF NOT EXISTS store_settings (
        key VARCHAR(64) PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // Seed default settings if empty
    await client.query(`
      INSERT INTO store_settings (key, value)
      VALUES 
        ('announcement', '{"text": "Free shipping across India · Waterproof die-cut", "active": true}'::jsonb),
        ('marquee', '{"text": "WATERPROOF DIE-CUT · SCRATCH RESISTANT · NO RESIDUE · GLOSSY FINISH", "active": true}'::jsonb)
      ON CONFLICT (key) DO NOTHING;
    `);

    // NOTE: Products are intentionally NOT seeded. The catalog is managed entirely
    // through the admin panel so the live store starts from a clean slate.
    // Helpful indexes for order lookups (see order history query).
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_customer_email ON orders((customer->>'email'));`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_category ON products(LOWER(category));`);

    // 6. Partner (influencer) programme. All additive: existing data is untouched.
    await client.query(`
      CREATE TABLE IF NOT EXISTS partners (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255),
        phone VARCHAR(20),
        upi_id VARCHAR(255),
        notes TEXT,
        dashboard_token VARCHAR(64) UNIQUE NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS promo_codes (
        id VARCHAR(64) PRIMARY KEY,
        partner_id VARCHAR(64) NOT NULL REFERENCES partners(id),
        code VARCHAR(32) UNIQUE NOT NULL,
        discount_percent INT NOT NULL CHECK (discount_percent BETWEEN 0 AND 90),
        commission_percent INT NOT NULL CHECK (commission_percent BETWEEN 0 AND 90),
        max_discount INT,
        min_order INT,
        starts_at TIMESTAMP WITH TIME ZONE,
        expires_at TIMESTAMP WITH TIME ZONE,
        max_uses INT,
        max_uses_per_customer INT,
        uses_count INT NOT NULL DEFAULT 0,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS payouts (
        id VARCHAR(64) PRIMARY KEY,
        partner_id VARCHAR(64) NOT NULL REFERENCES partners(id),
        amount INT NOT NULL CHECK (amount > 0),
        method VARCHAR(64) NOT NULL,
        reference VARCHAR(255),
        note TEXT,
        paid_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS commissions (
        id VARCHAR(64) PRIMARY KEY,
        order_id VARCHAR(64) UNIQUE NOT NULL REFERENCES orders(id),
        partner_id VARCHAR(64) NOT NULL REFERENCES partners(id),
        code_id VARCHAR(64) REFERENCES promo_codes(id),
        order_amount INT NOT NULL,
        commission_amount INT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
        payout_id VARCHAR(64) REFERENCES payouts(id),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // Discount snapshot on each order, so editing a code later never changes old orders.
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS promo_code VARCHAR(32);`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS partner_id VARCHAR(64);`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_amount INT NOT NULL DEFAULT 0;`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_percent INT;`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_percent INT;`);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_partner_id ON orders(partner_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_promo_code ON orders(promo_code);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_promo_codes_partner ON promo_codes(partner_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_commissions_partner_status ON commissions(partner_id, status);`);


    console.log("⚡ Neon PostgreSQL connected and schemas verified successfully!");
  } catch (err) {
    console.error("❌ Neon Database initialization error:", err);
    throw err;
  } finally {
    client.release();
  }
}

