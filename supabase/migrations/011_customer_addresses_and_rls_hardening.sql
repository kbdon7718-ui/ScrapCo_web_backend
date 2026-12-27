-- ScrapCo backend: saved addresses for the customer app + RLS hardening
--
-- Run this once in the Supabase SQL editor. It is idempotent (safe to re-run) and safe on a
-- database that already has these tables: nothing is dropped or rewritten, no functions change.
--
-- 1) Saved addresses (used by /api/addresses and the customer app)
-- 2) Profile columns the customer app edits (city, updated_at)
-- 3) Turn on Row Level Security for the internal vendor tables. Without RLS anyone holding
--    the public anon key (it ships inside every app and website) could read or write them
--    through the Supabase REST API. The backend uses the service-role key, which bypasses RLS,
--    so nothing in the backend changes. With RLS on and no policy, only the backend can access them.

-- ----------------------------
-- 1) Profile columns
-- ----------------------------
alter table public.profiles add column if not exists city text;
alter table public.profiles add column if not exists updated_at timestamptz not null default now();

-- ----------------------------
-- 2) Saved addresses
-- ----------------------------
create table if not exists public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.profiles(id) on delete cascade,
  label text,
  address text not null,
  latitude numeric,
  longitude numeric,
  notes text,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_customer_addresses_customer_id on public.customer_addresses(customer_id);

-- only one default address per customer
create unique index if not exists idx_customer_addresses_one_default
  on public.customer_addresses(customer_id)
  where is_default;

alter table public.customer_addresses enable row level security;

drop policy if exists "customer_addresses_select_own" on public.customer_addresses;
create policy "customer_addresses_select_own"
on public.customer_addresses for select to authenticated
using (customer_id = auth.uid());

drop policy if exists "customer_addresses_insert_own" on public.customer_addresses;
create policy "customer_addresses_insert_own"
on public.customer_addresses for insert to authenticated
with check (customer_id = auth.uid());

drop policy if exists "customer_addresses_update_own" on public.customer_addresses;
create policy "customer_addresses_update_own"
on public.customer_addresses for update to authenticated
using (customer_id = auth.uid())
with check (customer_id = auth.uid());

drop policy if exists "customer_addresses_delete_own" on public.customer_addresses;
create policy "customer_addresses_delete_own"
on public.customer_addresses for delete to authenticated
using (customer_id = auth.uid());

-- ----------------------------
-- 2b) Reference photos table (the API stores uploaded photo paths here; usually exists already)
-- ----------------------------
create table if not exists public.pickup_media (
  id uuid primary key default gen_random_uuid(),
  pickup_id uuid not null references public.pickups(id) on delete cascade,
  customer_id uuid not null references public.profiles(id) on delete cascade,
  media_type text not null default 'photo',
  storage_path text not null,
  caption text,
  created_at timestamptz not null default now()
);

create index if not exists idx_pickup_media_pickup_id on public.pickup_media(pickup_id);
create index if not exists idx_pickup_media_customer_id on public.pickup_media(customer_id);

-- Read access for the customer's own photos; writes happen through the backend (service role).
alter table public.pickup_media enable row level security;

drop policy if exists "pickup_media_select_own" on public.pickup_media;
create policy "pickup_media_select_own"
on public.pickup_media for select to authenticated
using (customer_id = auth.uid());
-- ----------------------------
-- 3) RLS for internal vendor tables (no policies on purpose: service role only)
-- ----------------------------
alter table if exists public.vendor_backends enable row level security;
alter table if exists public.pickup_vendor_rejections enable row level security;

-- Verify afterwards with:
--   select relname as table_name, relrowsecurity as rls_enabled
--   from pg_class
--   where relnamespace = 'public'::regnamespace and relkind = 'r'
--   order by relrowsecurity, relname;
-- Every table the app or website can reach should show rls_enabled = true.
