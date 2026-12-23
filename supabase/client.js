// Supabase SDK se createClient function import kar rahe hain.
// Why: createClient se hum Supabase (Postgres + Auth) ko call karne wala client bana sakte hain.
const { createClient } = require('@supabase/supabase-js');

// Helper function: env var required hai, missing hua to error throw karo.
// Why: Misconfiguration jaldi pakad aati hai (silent failures nahi hote).
function requireEnv(name) {
  // process.env me se variable read karte hain.
  const v = process.env[name];
  // Agar variable missing ya blank ho, to error throw kar dete hain.
  if (!v || String(v).trim() === '') {
    // Error message me clearly batate hain kaunsa env var missing hai.
    throw new Error(`Missing required env var: ${name}`);
  }
  // Valid value return kar dete hain.
  return v;
}

// Service-role client banata hai (server-side privileged access).
// IMPORTANT: Is client ko browser/client side par kabhi use nahi karna.
// Why: Service role key super-powerful hoti hai (RLS bypass kar sakti hai).
function createServiceClient() {
  // Supabase project URL env se le rahe hain.
  const url = requireEnv('SUPABASE_URL');
  // Service role key env se le rahe hain.
  const serviceKey = requireEnv('SUPABASE_SERVICE_ROLE_KEY');

  // Supabase client create karte hain service key ke saath.
  // auth options: server-to-server scenario me session persistence disable.
  return createClient(url, serviceKey, {
    // auth config block.
    auth: {
      // persistSession false: disk/cookies me session store nahi karna.
      persistSession: false,
      // autoRefreshToken false: server-side background refresh nahi chahiye.
      autoRefreshToken: false,
      // detectSessionInUrl false: URL se session parsing (browser feature) disable.
      detectSessionInUrl: false,
    },
  });
}

// Anon client + JWT header ke saath client banata hai.
// Use-case: User ka JWT aaya hai (Authorization: Bearer ...) aur RLS rules apply karte hue DB call karna.
function createAnonClientWithJwt(jwt) {
  // Supabase project URL env se le rahe hain.
  const url = requireEnv('SUPABASE_URL');
  // Public anon key env se le rahe hain.
  const anonKey = requireEnv('SUPABASE_ANON_KEY');

  // Supabase client create karte hain anon key ke saath.
  // global.headers me Authorization set karte hain taaki har request me JWT pass ho.
  return createClient(url, anonKey, {
    // global config: har request me headers add.
    global: {
      // headers object.
      headers: {
        // Supabase ko JWT bhejna, taaki request user-context me run ho.
        Authorization: `Bearer ${jwt}`,
      },
    },
    // auth config block.
    auth: {
      // persistSession false: server-side par session save nahi karna.
      persistSession: false,
      // autoRefreshToken false: token refresh background me nahi.
      autoRefreshToken: false,
      // detectSessionInUrl false: URL parsing browser-only, yahan disable.
      detectSessionInUrl: false,
    },
  });
}

// Public anon client banata hai bina JWT ke.
// Use-case: Public endpoints (jaise published blog posts) ya open data read.
function createPublicAnonClient() {
  // Supabase project URL env se le rahe hain.
  const url = requireEnv('SUPABASE_URL');
  // Public anon key env se le rahe hain.
  const anonKey = requireEnv('SUPABASE_ANON_KEY');
  // Supabase client create karte hain anon key ke saath.
  return createClient(url, anonKey, {
    // auth config block.
    auth: {
      // persistSession false: server-side par session store nahi.
      persistSession: false,
      // autoRefreshToken false: background refresh nahi.
      autoRefreshToken: false,
      // detectSessionInUrl false: URL se session detect nahi.
      detectSessionInUrl: false,
    },
  });
}

// Is file se functions export kar rahe hain taaki baki code inko require() karke use kar sake.
module.exports = {
  // Privileged server client.
  createServiceClient,
  // Anon + JWT (user-context) client.
  createAnonClientWithJwt,
  // Public anon client.
  createPublicAnonClient,
};
