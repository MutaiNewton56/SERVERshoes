-- Run once against an existing Asili Kicks database to enable product galleries.
ALTER TABLE products
ADD COLUMN IF NOT EXISTS images TEXT[] NOT NULL DEFAULT '{}';
