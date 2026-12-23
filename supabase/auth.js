// Ye helper function Express request se Bearer token nikalta hai.
// Example header: Authorization: Bearer <JWT>
// Why: APIs ko protect karne ke liye client JWT bhejta hai; hume token parse karna hota hai.
function getBearerToken(req) {
  // Request headers se authorization header read karte hain.
  const h = req.headers.authorization;
  // Agar header hi nahi aaya, to token null return.
  if (!h) return null;
  // Header string ko space se split karte hain: ["Bearer", "<token>"]
  const parts = String(h).split(' ');
  // Check: 2 parts hone chahiye aur pehla word "Bearer" (case-insensitive) hona chahiye.
  if (parts.length === 2 && /^Bearer$/i.test(parts[0])) return parts[1];
  // Agar format match nahi kiya, to null return.
  return null;
}

// Export: dusre files isko require() karke use kar sakte hain.
module.exports = { getBearerToken };
