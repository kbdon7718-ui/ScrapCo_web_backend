-- ScrapCo - Contact messages
-- Used by POST /api/contact (backend writes with the service role key).
create extension if not exists pgcrypto;

create table if not exists public.contact_messages (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text not null,
  message text not null,
  source text not null default 'website',
  created_at timestamptz not null default now()
);

create index if not exists contact_messages_created_at_idx on public.contact_messages (created_at desc);

-- No public access: only the service role (which bypasses RLS) can read/write.
alter table public.contact_messages enable row level security;