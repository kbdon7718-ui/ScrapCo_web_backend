/*
 * Pickup reference photos.
 * Files live in the private `pickup-media` bucket; anyone who needs to see
 * them (the customer, or a vendor allowed to see the order) gets short-lived
 * signed links generated here.
 */
const crypto = require('crypto');

const BUCKET = 'pickup-media';
const MAX_PHOTOS = 4;
const MAX_BYTES = 5 * 1024 * 1024;

const TYPES = {
  'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: 'png', magic: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  'image/webp': {
    ext: 'webp',
    magic: (b) => b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP',
  },
};

/** Decode and validate a `data:image/...;base64,` string. Throws a user-facing message on bad input. */
function parseImageDataUrl(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('Photo must be a JPEG, PNG or WebP image.');
  const contentType = m[1];
  const buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
  if (!buffer.length) throw new Error('Photo is empty.');
  if (buffer.length > MAX_BYTES) throw new Error('Photo is too large (max 5 MB).');
  // Check the real file signature, not just the declared type.
  if (!TYPES[contentType].magic(buffer)) throw new Error('Photo file is not a valid image.');
  return { buffer, contentType, ext: TYPES[contentType].ext };
}

/** Storage path for a photo uploaded while booking (before the pickup exists). Scoped to the customer. */
function uploadPhotoPath(userId, ext) {
  return `uploads/${userId}/${crypto.randomUUID()}.${ext}`;
}

function isOwnUploadPath(userId, path) {
  return new RegExp(`^uploads/${userId}/[0-9a-f-]{36}\\.(jpg|png|webp)$`).test(String(path || ''));
}

/** pickupId -> [{ id, url }] (signed links, newest last). Never throws. */
async function signedPhotosByPickup(supabase, pickupIds, expiresIn = 3600) {
  const out = new Map();
  const ids = [...new Set((pickupIds || []).filter(Boolean).map(String))];
  if (!ids.length) return out;
  try {
    const { data: rows, error } = await supabase
      .from('pickup_media')
      .select('id,pickup_id,storage_path,media_type,created_at')
      .in('pickup_id', ids)
      .order('created_at', { ascending: true });
    if (error || !Array.isArray(rows) || !rows.length) return out;
    const images = rows.filter((r) => !r.media_type || String(r.media_type).startsWith('image'));
    const paths = images.map((r) => r.storage_path);
    const { data: signed, error: signErr } = await supabase.storage.from(BUCKET).createSignedUrls(paths, expiresIn);
    if (signErr || !Array.isArray(signed)) return out;
    const urlByPath = new Map(signed.filter((s) => s && s.signedUrl).map((s) => [s.path, s.signedUrl]));
    for (const r of images) {
      const url = urlByPath.get(r.storage_path);
      if (!url) continue;
      const list = out.get(String(r.pickup_id)) || [];
      list.push({ id: r.id, url });
      out.set(String(r.pickup_id), list);
    }
  } catch (e) {
    console.warn('[MEDIA] sign_failed', e?.message || e);
  }
  return out;
}

module.exports = {
  BUCKET,
  MAX_PHOTOS,
  parseImageDataUrl,
  uploadPhotoPath,
  isOwnUploadPath,
  signedPhotosByPickup,
};
