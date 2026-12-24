-- ScrapCo (Customer Backend) - Radius broadcast dispatch
--
-- A new pickup is offered to every vendor inside a search ring at the same time
-- (2, 5, 20, 50, 100, 200, 500, 1000 km). The first vendor to accept gets it and
-- the offer is withdrawn from everyone else. If the whole ring rejects or does
-- not answer in time, the next ring is tried. Empty rings are skipped at once.
--
-- State lives in the database so a server restart does not lose a dispatch.

create table if not exists public.pickup_offers (
  pickup_id uuid not null references public.pickups(id) on delete cascade,
  vendor_ref text not null,
  wave integer not null,
  radius_km numeric,
  distance_km numeric,
  status text not null default 'offered'
    check (status in ('offered', 'accepted', 'rejected', 'expired', 'withdrawn', 'failed')),
  offered_at timestamptz not null default now(),
  expires_at timestamptz,
  responded_at timestamptz,
  primary key (pickup_id, vendor_ref)
);

create index if not exists idx_pickup_offers_pickup_status on public.pickup_offers (pickup_id, status);
create index if not exists idx_pickup_offers_vendor_status on public.pickup_offers (vendor_ref, status);

-- Only the backend (service role) reads or writes offers.
alter table public.pickup_offers enable row level security;

-- Current search ring for each pickup (null = dispatch not started).
alter table public.pickups add column if not exists dispatch_wave integer;
alter table public.pickups add column if not exists dispatch_radius_km numeric;
