// Shared shoe catalogue vocabulary used by the API and validated on every write.
export const CATEGORIES = [
  ['sneakers', 'Sneakers'],
  ['sports', 'Running & sports'],
  ['casual', 'Casual'],
  ['formal', 'Formal & office'],
  ['boots', 'Boots'],
  ['sandals', 'Sandals & slides'],
  ['heels', 'Heels'],
  ['loafers', 'Loafers'],
  ['flats', 'Flats'],
  ['school', 'School shoes'],
];
export const CATEGORY_KEYS = new Set(CATEGORIES.map(([key]) => key));
export const GENDERS = ['men', 'women', 'kids', 'unisex'];
export const OCCASIONS = [
  ['sports', 'Sport & training'],
  ['official', 'Office & official'],
  ['casual', 'Everyday casual'],
  ['party', 'Parties & weddings'],
  ['outdoor', 'Outdoor & rugged'],
  ['school', 'School'],
];
const OCCASION_KEYS = new Set(OCCASIONS.map(([key]) => key));
const DEFAULT_OCCASIONS = {
  sports: ['sports'], formal: ['official'], school: ['school'], boots: ['outdoor', 'casual'],
  heels: ['party', 'official'], loafers: ['official', 'casual'], flats: ['casual', 'official'],
};

export const cleanText = (value, max) => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, max) : null;
};

export function cleanSizes(sizes) {
  if (!Array.isArray(sizes) || sizes.length === 0 || sizes.length > 40) return null;
  const values = sizes.map(Number);
  if (values.some((size) => !Number.isInteger(size) || size < 15 || size > 55)) return null;
  return [...new Set(values)].sort((a, b) => a - b);
}

export function cleanImages(images) {
  if (!Array.isArray(images)) return [];
  return images
    .map((url) => String(url).trim())
    .filter((url) => /^https?:\/\/\S+$/i.test(url) && url.length <= 1000)
    .slice(0, 12);
}

// Validates the shared product fields. Returns { product } or { error }.
export function readProductBody(body = {}) {
  const name = cleanText(body.name, 150);
  if (!name) return { error: 'Product name is required.' };
  const price = Number(body.price);
  if (!Number.isFinite(price) || price < 0 || price > 10_000_000) return { error: 'Price must be a valid positive number.' };
  const sizes = cleanSizes(body.sizes);
  if (!sizes) return { error: 'Add at least one shoe size (whole numbers such as 38, 39, 40).' };
  const category = String(body.category || 'sneakers').toLowerCase();
  if (!CATEGORY_KEYS.has(category)) return { error: 'Choose a valid shoe category.' };
  const gender = String(body.gender || 'unisex').toLowerCase();
  if (!GENDERS.includes(gender)) return { error: 'Choose who the shoe is for: men, women, kids or unisex.' };
  const occasions = Array.isArray(body.occasions)
    ? [...new Set(body.occasions.map((value) => String(value).toLowerCase()))]
    : [];
  if (occasions.some((value) => !OCCASION_KEYS.has(value))) return { error: 'Choose what the shoe is made for from the list.' };
  const image = cleanText(body.image, 1000);
  if (image && !/^https?:\/\/\S+$/i.test(image)) return { error: 'Cover image must be a web address.' };
  return {
    product: {
      name,
      description: cleanText(body.description, 4000),
      price: Math.round(price * 100) / 100,
      image,
      images: cleanImages(body.images),
      sizes,
      category,
      gender,
      brand: cleanText(body.brand, 80),
      story: cleanText(body.story, 3000),
      occasions: occasions.length ? occasions : (DEFAULT_OCCASIONS[category] || ['casual']),
    },
  };
}
