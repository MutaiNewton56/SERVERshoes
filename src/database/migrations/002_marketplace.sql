-- Marketplace foundation: sellers, per-size stock from many sellers, shoe catalogue
-- attributes, delivery zones, and M-Pesa payments. Additive only: existing products,
-- orders and accounts are kept. Existing product stock becomes Asili Kicks' own stock.

-- ---------------------------------------------------------------------------
-- Sellers. Asili Kicks itself is the single "house" seller; its stock is used first.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sellers (
  id BIGSERIAL PRIMARY KEY,
  business_name VARCHAR(160) NOT NULL,
  contact_name VARCHAR(160) NOT NULL,
  email VARCHAR(254),
  phone VARCHAR(40),
  password_hash TEXT,
  pickup_location TEXT,
  mpesa_number VARCHAR(20),
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'suspended', 'rejected')),
  is_house BOOLEAN NOT NULL DEFAULT FALSE,
  admin_notes TEXT,
  token_version INTEGER NOT NULL DEFAULT 0,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sellers_email_lower ON sellers (LOWER(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sellers_single_house ON sellers (is_house) WHERE is_house;
CREATE INDEX IF NOT EXISTS idx_sellers_status ON sellers (status, created_at DESC);

INSERT INTO sellers (business_name, contact_name, status, is_house, approved_at)
SELECT 'Asili Kicks', 'Asili team', 'approved', TRUE, NOW()
WHERE NOT EXISTS (SELECT 1 FROM sellers WHERE is_house);

-- ---------------------------------------------------------------------------
-- Shoe catalogue attributes and approval of shoes proposed by sellers.
-- ---------------------------------------------------------------------------
ALTER TABLE products ADD COLUMN IF NOT EXISTS category VARCHAR(40) NOT NULL DEFAULT 'sneakers';
ALTER TABLE products ADD COLUMN IF NOT EXISTS brand VARCHAR(80);
ALTER TABLE products ADD COLUMN IF NOT EXISTS gender VARCHAR(10) NOT NULL DEFAULT 'unisex';
ALTER TABLE products ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active';
ALTER TABLE products ADD COLUMN IF NOT EXISTS submitted_by_seller_id BIGINT REFERENCES sellers(id) ON DELETE SET NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS review_note TEXT;
DO $$ BEGIN
  ALTER TABLE products ADD CONSTRAINT products_gender_check CHECK (gender IN ('men', 'women', 'kids', 'unisex'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE products ADD CONSTRAINT products_status_check CHECK (status IN ('active', 'pending', 'rejected', 'hidden'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS idx_products_status_category ON products (status, category);

-- Best-effort category for shoes that existed before categories were stored.
UPDATE products SET category = CASE
  WHEN CONCAT_WS(' ', name, description) ~* 'school' THEN 'school'
  WHEN CONCAT_WS(' ', name, description) ~* 'boot' THEN 'boots'
  WHEN CONCAT_WS(' ', name, description) ~* 'sandal|slide|flip' THEN 'sandals'
  WHEN CONCAT_WS(' ', name, description) ~* 'heel|stiletto|pump' THEN 'heels'
  WHEN CONCAT_WS(' ', name, description) ~* 'loafer|moccasin' THEN 'loafers'
  WHEN CONCAT_WS(' ', name, description) ~* 'formal|oxford|brogue|derby|office' THEN 'formal'
  WHEN CONCAT_WS(' ', name, description) ~* 'sport|run|train|football|basketball|gym' THEN 'sports'
  ELSE 'sneakers' END
WHERE category = 'sneakers';

-- ---------------------------------------------------------------------------
-- Per-size stock held by each seller. seller_price is what Asili pays the seller
-- for one pair (NULL for Asili's own stock). Buyers always pay products.price.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS seller_stock (
  id BIGSERIAL PRIMARY KEY,
  seller_id BIGINT NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  size INTEGER NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  seller_price NUMERIC(10, 2) CHECK (seller_price IS NULL OR seller_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (seller_id, product_id, size)
);
CREATE INDEX IF NOT EXISTS idx_seller_stock_product_size ON seller_stock (product_id, size) WHERE quantity > 0;
CREATE INDEX IF NOT EXISTS idx_seller_stock_seller ON seller_stock (seller_id, product_id);

-- products.stock is kept as a cached total of pairs buyers can order (approved sellers,
-- sizes the shoe is offered in), so existing queries keep working.
CREATE OR REPLACE FUNCTION asili_refresh_product_stock(target_ids INTEGER[]) RETURNS VOID AS $$
  UPDATE products p
  SET stock = COALESCE((
        SELECT SUM(ss.quantity)::int
        FROM seller_stock ss JOIN sellers s ON s.id = ss.seller_id
        WHERE ss.product_id = p.id AND s.status = 'approved' AND ss.size = ANY(p.sizes)
      ), 0),
      updated_at = NOW()
  WHERE p.id = ANY(target_ids);
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION asili_seller_stock_changed() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM asili_refresh_product_stock(ARRAY[OLD.product_id]);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.product_id <> NEW.product_id THEN
    PERFORM asili_refresh_product_stock(ARRAY[OLD.product_id, NEW.product_id]);
  ELSE
    PERFORM asili_refresh_product_stock(ARRAY[NEW.product_id]);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_seller_stock_changed ON seller_stock;
CREATE TRIGGER trg_seller_stock_changed
AFTER INSERT OR UPDATE OF quantity, size, product_id, seller_id OR DELETE ON seller_stock
FOR EACH ROW EXECUTE FUNCTION asili_seller_stock_changed();

-- Tidy sizes saved before validation existed (duplicates, unsorted).
UPDATE products SET sizes = ARRAY(SELECT DISTINCT x FROM unnest(sizes) x ORDER BY x)
WHERE sizes <> ARRAY(SELECT DISTINCT x FROM unnest(sizes) x ORDER BY x);

-- Move existing single stock counts into Asili's own per-size stock. The old schema did
-- not record stock per size, so pairs are spread evenly across each shoe's sizes.
-- Review these counts in Admin → Products after upgrading.
INSERT INTO seller_stock (seller_id, product_id, size, quantity)
SELECT house.id, p.id, s.size,
       (p.stock / s.n) + CASE WHEN s.ord <= (p.stock % s.n) THEN 1 ELSE 0 END
FROM products p
CROSS JOIN (SELECT id FROM sellers WHERE is_house) house
CROSS JOIN LATERAL (
  SELECT size, ord, COUNT(*) OVER () AS n
  FROM unnest(ARRAY(SELECT DISTINCT x FROM unnest(p.sizes) x ORDER BY x)) WITH ORDINALITY AS u(size, ord)
) s
WHERE cardinality(p.sizes) > 0 AND p.stock > 0
ON CONFLICT (seller_id, product_id, size) DO NOTHING;

SELECT asili_refresh_product_stock(ARRAY(SELECT id FROM products));

-- ---------------------------------------------------------------------------
-- Delivery zones and fees (example fees: edit them in Admin → Delivery zones).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS delivery_zones (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE,
  description TEXT,
  fee NUMERIC(10, 2) NOT NULL CHECK (fee >= 0),
  eta VARCHAR(80),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO delivery_zones (name, description, fee, eta, sort_order) VALUES
  ('Nairobi CBD', 'CBD, Upper Hill and Ngara', 200, 'Same or next day', 1),
  ('Nairobi suburbs', 'Westlands, Kilimani, Lavington, Karen, Eastlands, Kasarani, South B/C', 300, '1–2 days', 2),
  ('Greater Nairobi', 'Kiambu, Ruiru, Thika, Kitengela, Rongai, Syokimau, Ngong', 450, '1–2 days', 3),
  ('Major towns', 'Mombasa, Kisumu, Nakuru, Eldoret, Nyeri, Machakos', 600, '2–3 days', 4),
  ('Rest of Kenya', 'Other towns, by courier', 800, '3–5 days', 5)
ON CONFLICT (name) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Orders: delivery, payment, and which seller supplies each pair.
-- ---------------------------------------------------------------------------
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal NUMERIC(10, 2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_zone_id INTEGER REFERENCES delivery_zones(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_zone_name VARCHAR(120);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20) NOT NULL DEFAULT 'cod';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS mpesa_receipt VARCHAR(40);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_released BOOLEAN NOT NULL DEFAULT FALSE;
DO $$ BEGIN
  ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('cod', 'mpesa'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE orders ADD CONSTRAINT orders_payment_status_check CHECK (payment_status IN ('unpaid', 'pending', 'paid', 'failed', 'refunded'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
UPDATE orders SET subtotal = total WHERE subtotal IS NULL;
UPDATE orders SET stock_released = TRUE WHERE status = 'cancelled';

ALTER TABLE order_items ADD COLUMN IF NOT EXISTS seller_id BIGINT REFERENCES sellers(id) ON DELETE SET NULL;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS seller_price NUMERIC(10, 2);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS fulfilment_status VARCHAR(20) NOT NULL DEFAULT 'in_stock';
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS seller_paid_at TIMESTAMPTZ;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
DO $$ BEGIN
  ALTER TABLE order_items ADD CONSTRAINT order_items_fulfilment_check
    CHECK (fulfilment_status IN ('in_stock', 'awaiting_seller', 'ready_for_pickup', 'collected', 'cancelled'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
UPDATE order_items SET seller_id = (SELECT id FROM sellers WHERE is_house) WHERE seller_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_order_items_seller ON order_items (seller_id, fulfilment_status, created_at DESC);

-- ---------------------------------------------------------------------------
-- M-Pesa STK push attempts.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mpesa_payments (
  id BIGSERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  phone VARCHAR(15) NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  merchant_request_id VARCHAR(80),
  checkout_request_id VARCHAR(80) UNIQUE,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
  result_code INTEGER,
  result_desc TEXT,
  mpesa_receipt VARCHAR(40),
  raw_callback JSONB,
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mpesa_payments_order ON mpesa_payments (order_id, created_at DESC);

-- Background jobs may now be scheduled for later (e.g. releasing unpaid M-Pesa orders).
CREATE INDEX IF NOT EXISTS idx_background_jobs_type ON background_jobs (job_type, status);
