const express = require('express');
const { createServiceClient } = require('../supabase/client');

const router = express.Router();

// POST /api/contact
// Body: { name, phone, message, source? }
router.post('/', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const message = String(req.body?.message || '').trim();
  const source = String(req.body?.source || 'website').trim();

  if (!name) return res.status(400).json({ success: false, error: 'name is required' });
  if (!phone) return res.status(400).json({ success: false, error: 'phone is required' });
  if (!message) return res.status(400).json({ success: false, error: 'message is required' });

  if (name.length > 100 || phone.length > 30 || message.length > 3000) {
    return res.status(400).json({ success: false, error: 'input too long' });
  }

  try {
    const supabase = createServiceClient();
    const { error } = await supabase.from('contact_messages').insert([{ name, phone, message, source }]);
    if (error) {
      console.error('Contact lead not stored:', error.message);
      return res.status(500).json({ success: false, error: 'Could not send your message. Please call us instead.' });
    }
  } catch (e) {
    console.error('Contact lead storage failed:', e?.message || e);
    return res.status(500).json({ success: false, error: 'Could not send your message. Please call us instead.' });
  }

  return res.status(201).json({ success: true, stored: true });
});
module.exports = router;
