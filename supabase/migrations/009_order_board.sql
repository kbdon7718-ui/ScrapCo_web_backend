-- ScrapCo (Customer Backend) - Open orders board, price offers, reference photos
--
-- * Orders nobody has accepted are listed on a board in the vendor app.
--   Vendors can take an order at the customer's price or offer their own
--   price; the customer chooses an offer.
-- * A customer can release the assigned partner before the trip starts; that
--   vendor is never offered the same order again.
-- * Customers can attach up to 4 reference photos (private storage bucket;
--   vendors only get short-lived signed links).

-- Prices -----------------------------------------------------------------------
alter table public.pickups add column if not exists expected_amount numeric
  check (expected_amount is null or (expected_amount > 0 and expected_amount <= 10000000));
alter table public.pickups add column if not exists agreed_amount numeric
  check (agreed_amount is null or (agreed_amount > 0 and agreed_amount <= 10000000));

-- Vendor price offers ------------------------------------------------------------
create table if not exists public.pickup_bids (
  id uuid primary key default gen_random_uuid(),
  pickup_id uuid not null references public.pickups(id) on delete cascade,
  vendor_ref text not null,
  vendor_name text,
  amount numeric not null check (amount > 0 and amount <= 10000000),
  note text check (note is null or char_length(note) <= 300),
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'withdrawn')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (pickup_id, vendor_ref)
);
create index if not exists idx_pickup_bids_pickup_status on public.pickup_bids (pickup_id, status);
alter table public.pickup_bids enable row level security;

-- Vendors the customer released from an order ----------------------------------
create table if not exists public.pickup_vendor_blocks (
  pickup_id uuid not null references public.pickups(id) on delete cascade,
  vendor_ref text not null,
  created_at timestamptz not null default now(),
  primary key (pickup_id, vendor_ref)
);
alter table public.pickup_vendor_blocks enable row level security;

-- Reference photos --------------------------------------------------------------
create index if not exists idx_pickup_media_pickup on public.pickup_media (pickup_id);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('pickup-media', 'pickup-media', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;
