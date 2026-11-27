-- Shoe stories and "made for" occasions. Additive only.
ALTER TABLE products ADD COLUMN IF NOT EXISTS story TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS occasions TEXT[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS idx_products_occasions ON products USING GIN (occasions);

-- Sensible starting occasions from each shoe's type; edit them per shoe in Admin → Products.
UPDATE products SET occasions = CASE category
  WHEN 'sports' THEN ARRAY['sports']
  WHEN 'formal' THEN ARRAY['official']
  WHEN 'school' THEN ARRAY['school']
  WHEN 'boots' THEN ARRAY['outdoor', 'casual']
  WHEN 'heels' THEN ARRAY['party', 'official']
  WHEN 'loafers' THEN ARRAY['official', 'casual']
  WHEN 'flats' THEN ARRAY['casual', 'official']
  ELSE ARRAY['casual'] END
WHERE cardinality(occasions) = 0;
