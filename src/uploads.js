import crypto from 'node:crypto';
import path from 'node:path';
import multer from 'multer';
import supabase from './supabase.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(file.mimetype)) return cb(new Error('Only JPG, PNG, WebP, GIF or AVIF images are allowed.'));
    cb(null, true);
  },
});

/** Express handlers that store one product photo in Supabase Storage under `folder/`. */
export function imageUploadHandlers(folder) {
  return [
    (req, res, next) => upload.single('image')(req, res, (error) => {
      if (error) return res.status(400).json({ message: error.code === 'LIMIT_FILE_SIZE' ? 'Image must be 5 MB or smaller.' : error.message });
      next();
    }),
    async (req, res) => {
      try {
        if (!req.file) return res.status(400).json({ message: 'Please select an image.' });
        const extension = path.extname(req.file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6);
        const filePath = `${folder}/${crypto.randomUUID()}${extension}`;
        const { error } = await supabase.storage.from('product-images').upload(filePath, req.file.buffer, {
          contentType: req.file.mimetype, upsert: false,
        });
        if (error) {
          console.error('Supabase image upload error:', error.message);
          return res.status(500).json({ message: 'Unable to upload product image.' });
        }
        const { data } = supabase.storage.from('product-images').getPublicUrl(filePath);
        return res.status(201).json({ message: 'Image uploaded.', url: data.publicUrl, path: filePath });
      } catch (error) {
        console.error('Image upload error:', error.message);
        return res.status(500).json({ message: 'Unable to upload product image.' });
      }
    },
  ];
}
