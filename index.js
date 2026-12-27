/**
 * backend/index.js
 *
 * PURPOSE (Beginner-friendly):
 * - Ye file aapke backend server ko start karti hai.
 * - Express (Node.js framework) use karke HTTP API banati hai.
 *
 * Is backend ka kaam (high level):
 * 1) Express server start karna
 * 2) Incoming JSON body ko parse karna
 * 3) CORS allow karna (taaki website/app API call kar sake)
 * 4) Routes mount karna (pickups, vendor, scrap-types, contact, blog, admin blog)
 * 5) Error aane par safe JSON response dena
 */

// dotenv ko load karte hain taaki .env file ke variables process.env me aa jaayein.
// Why: Local development me keys/URLs code me hardcode nahi karte.
require('dotenv').config();

// Express import: ye aapko server/app object banane deta hai.
const express = require('express');

// CORS middleware import: browser/app ko cross-origin requests allow karne ke liye.
const cors = require('cors');
const { rateLimit } = require('./middleware/rateLimit');

// Dispatcher service import: background tasks (jaise status expiry etc.) handle karne ke liye.
const dispatcher = require('./services/dispatcher');

// Pickups router import: /api/pickups ke endpoints yahi define hote hain.
const pickupsRouter = require('./routes/pickups');
// Saved addresses router import: /api/addresses (customer app).
const addressesRouter = require('./routes/addresses');

// Vendor router import: /api/vendor ke endpoints (usually protected callbacks) yahi define hote hain.
const vendorRouter = require('./routes/vendor');

// Scrap types router import: /api/scrap-types (website + pickup form me use hota hai).
const scrapTypesRouter = require('./routes/scrapTypes');

// Contact router import: /api/contact (website contact form ka backend).
const contactRouter = require('./routes/contact');

// Blog router import: /api/blog (public blog read endpoints).
const blogRouter = require('./routes/blog');

// Admin blog router import: /api/admin/blog (admin-only blog CRUD; protected).
const adminBlogRouter = require('./routes/adminBlog');

// Express app instance create karte hain.
// How: express() call ek app object return karta hai jisme middleware/routes add hote hain.
const app = express();

// Port decide karte hain:
// - Deployment platforms aksar PORT env var set karte hain.
// - Local dev me default 3006 use kiya gaya (Next.js dev aksar 3000 hota hai).
const PORT = process.env.PORT ? Number(process.env.PORT) : 3006;

// Background dispatcher tasks start karte hain.
// Why: kuch cleanup/expiry ka kaam continuously chalta rahta hai.
dispatcher.startDispatcherSweeper();

// -----------------------------
// MIDDLEWARE
// -----------------------------

// CORS enable karte hain.
// Why: Aapka frontend (website/app) different origin se API call karega, warna browser block kar deta.
// Set CORS_ORIGINS (comma separated) to lock the API to your sites. Requests without
// an Origin header (mobile app, server-to-server, curl) are always allowed.
const corsOrigins = String(process.env.CORS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/$/, ''))
  .filter(Boolean);
if (corsOrigins.length === 0) {
  console.warn('CORS_ORIGINS is not set: allowing all origins. Set it in production.');
}
app.use(
  cors({
    origin(origin, cb) {
      if (!origin || corsOrigins.length === 0 || corsOrigins.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
  })
);
// Behind Render/Vercel proxies, trust the first proxy so req.ip is the real client.
app.set('trust proxy', 1);

// JSON body parser enable karte hain.
// How: express.json() incoming request body ko parse karke req.body banata hai.
// Extra: verify hook me raw body store kar rahe hain (webhook signature verify jaise cases me useful).
// Reference photo uploads are larger than normal API calls (one resized photo
// per request). Only this route gets the higher limit.
app.use('/api/pickups/media', express.json({ limit: '8mb' }));
app.use(
  express.json({
    // verify function har request ki raw body buffer deta hai.
    verify: (req, res, buf) => {
      // rawBody store karte hain taaki later verify kar sake.
      // Note: Ye custom property hai (req.rawBody) — code me kahin use ho sakti hai.
      req.rawBody = buf;
    },
  })
);

// Simple request logger middleware.
// Why: Beginners ke liye debugging easy ho jaata hai (kaunsi request kab aayi).
app.use((req, res, next) => {
  // Current time + method + URL print karte hain.
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  // next() call se request aage next middleware/route me chali jaati hai.
  next();
});

// -----------------------------
// ROUTES
// -----------------------------

// Health check: used by Render and by the keep-alive pinger. No database call,
// so it answers instantly even right after waking up.
app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'scrapco-web-backend', uptimeSeconds: Math.round(process.uptime()) });
});
// Pickups API mount karte hain.
// How: /api/pickups se start hone wali requests pickupsRouter handle karega.
app.post('/api/pickups', rateLimit({ windowMs: 10 * 60 * 1000, max: 30 }));
// Photo uploads are heavy (up to 8 MB each); keep them on a tighter leash.
app.post('/api/pickups/media', rateLimit({ windowMs: 10 * 60 * 1000, max: 40 }));
app.use('/api/pickups', pickupsRouter);
// Saved addresses (customer app). Per-customer data, protected by the customer's JWT + RLS.
app.use('/api/addresses', rateLimit({ windowMs: 10 * 60 * 1000, max: 120 }), addressesRouter);

// Vendor API mount karte hain.
// How: /api/vendor se start hone wali requests vendorRouter handle karega.
app.use('/api/vendor', vendorRouter);

// Scrap types API mount karte hain.
// How: /api/scrap-types se start hone wali requests scrapTypesRouter handle karega.
app.use('/api/scrap-types', scrapTypesRouter);

// Contact API mount karte hain.
// How: /api/contact se start hone wali requests contactRouter handle karega.
app.use('/api/contact', rateLimit({ windowMs: 10 * 60 * 1000, max: 10 }), contactRouter);

// Public blog API mount karte hain.
// How: /api/blog se start hone wali requests blogRouter handle karega.
app.use('/api/blog', blogRouter);

// Admin blog API mount karte hain.
// Important: Ye protected route hai (ADMIN_API_KEY etc.); browser me key expose nahi karni chahiye.
app.use('/api/admin/blog', adminBlogRouter);

// -----------------------------
// ERROR HANDLING
// -----------------------------

// Global error handler.
// How Express pehchanta hai: is function me 4 arguments hain (err, req, res, next).
// Why: Unexpected error aane par server crash na ho; client ko consistent JSON mile.
app.use((err, req, res, next) => {
  // Error log karte hain taaki developer dekh sake.
  console.log('Unexpected server error:', err);

  // 500 status ka matlab: server side error.
  res.status(500).json({
    // success false: request fail hui.
    success: false,
    // error message: generic rakhte hain taaki internal details leak na ho.
    error: 'Internal Server Error',
  });
});

// -----------------------------
// START SERVER
// -----------------------------

// Server listen/start karte hain.
// How: app.listen port bind karta hai aur callback me confirmation log hota hai.
app.listen(PORT, () => {
  // Server URL console me print karte hain.
  console.log(`ScrapCo backend listening on http://localhost:${PORT}`);
  // Free hosting sleeps after 15 idle minutes; ping ourselves so requests never wait for a cold start.
  require('./services/keepAlive').startKeepAlive();
});
