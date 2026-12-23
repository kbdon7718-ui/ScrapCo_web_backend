-- 007_scrap_catalog.sql
-- Full scrap catalog with categories and per-kg / per-item units.
-- Idempotent: re-running updates names/categories and only writes a new rate
-- when it differs from the current active one. Existing scrap types (used by
-- past pickups) are kept; "Loha" duplicates "Iron" and is hidden from new
-- bookings but stays for history.

alter table public.scrap_types add column if not exists category text;
alter table public.scrap_types add column if not exists unit text not null default 'kg';
alter table public.scrap_types add column if not exists sort_order integer not null default 100;
alter table public.scrap_types add column if not exists is_active boolean not null default true;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'scrap_types_unit_check') then
    alter table public.scrap_types add constraint scrap_types_unit_check check (unit in ('kg', 'unit'));
  end if;
end $$;

-- Mix -> Mixed Scrap (same row, so old pickups keep pointing at it)
update public.scrap_types set name = 'Mixed Scrap' where name = 'Mix'
  and not exists (select 1 from public.scrap_types where name = 'Mixed Scrap');

create temporary table catalog_seed (
  name text, category text, unit text, sort_order int, rate numeric, description text
) on commit drop;

insert into catalog_seed (name, category, unit, sort_order, rate, description) values
  -- Everyday recyclables (per kg)
  ('Newspaper',            'recyclables', 'kg',  10, 12,  'Old newspapers and magazines'),
  ('Office Paper (A3/A4)', 'recyclables', 'kg',  11, 12,  'Printed or plain office paper'),
  ('Books',                'recyclables', 'kg',  12, 12,  'Old books, notebooks and copies'),
  ('Cardboard',            'recyclables', 'kg',  13, 6,   'Cartons and packing boxes'),
  ('Plastic',              'recyclables', 'kg',  14, 7,   'Bottles, containers, buckets'),
  ('Clothes',              'recyclables', 'kg',  15, 4,   'Old clothes and fabric'),
  ('Glass',                'recyclables', 'kg',  16, 2,   'Glass bottles and jars'),
  ('Iron',                 'recyclables', 'kg',  20, 20,  'Iron rods, sheets and household iron'),
  ('Steel',                'recyclables', 'kg',  21, 34,  'Steel utensils and fittings'),
  ('Aluminium Can',        'recyclables', 'kg',  22, 43,  'Drink and food cans'),
  ('Aluminium',            'recyclables', 'kg',  23, 90,  'Aluminium utensils, frames and sheets'),
  ('Brass',                'recyclables', 'kg',  24, 260, 'Brass taps, fittings and utensils'),
  ('Copper',               'recyclables', 'kg',  25, 404, 'Copper wire, pipes and utensils'),
  ('Mixed Scrap',          'recyclables', 'kg',  30, null,'Mixed household scrap'),
  -- Large appliances (per item)
  ('Split / Window AC (2 Ton)',          'large_appliances', 'unit', 100, 5680, 'Indoor and outdoor unit'),
  ('Split / Window AC (1.5 Ton)',        'large_appliances', 'unit', 101, 4120, 'Indoor and outdoor unit'),
  ('Inverter Split / Window AC (1.5 Ton)','large_appliances','unit', 102, 3200, 'Indoor and outdoor unit'),
  ('Split / Window AC (1 Ton)',          'large_appliances', 'unit', 103, 2800, 'Indoor and outdoor unit'),
  ('Inverter Split / Window AC (1 Ton)', 'large_appliances', 'unit', 104, 2560, 'Indoor and outdoor unit'),
  ('Side-by-Side Fridge',                'large_appliances', 'unit', 110, 2160, null),
  ('Double Door Fridge',                 'large_appliances', 'unit', 111, 960,  null),
  ('Single Door Fridge',                 'large_appliances', 'unit', 112, 800,  null),
  ('Front Load Washing Machine',         'large_appliances', 'unit', 120, 960,  'Fully automatic'),
  ('Top Load Washing Machine',           'large_appliances', 'unit', 121, 680,  'Fully automatic'),
  ('Semi-Automatic Washing Machine',     'large_appliances', 'unit', 122, 560,  'Double drum'),
  ('Microwave',                          'large_appliances', 'unit', 130, 240,  null),
  -- Small appliances
  ('Light Metal Appliances',  'small_appliances', 'kg',   200, 22,  'DVD player, clothes iron, set-top box, exhaust fan, chimney'),
  ('Medium Metal Appliances', 'small_appliances', 'kg',   201, 28,  'Motors and ceiling fans'),
  ('Heavy Metal Appliances',  'small_appliances', 'kg',   202, 32,  'Stabilisers and inverters'),
  ('Iron Cooler with Motor',  'small_appliances', 'kg',   203, 22,  null),
  ('Plastic Appliances',      'small_appliances', 'kg',   204, 12,  'Plastic cooler, mixer, vacuum cleaner, induction cooktop, router'),
  ('Geyser',                  'small_appliances', 'kg',   205, 16,  null),
  ('Gym Equipment',           'small_appliances', 'kg',   206, 16,  null),
  ('Inverter Battery',        'small_appliances', 'kg',   207, 58,  'Used batteries from inverters'),
  ('UPS',                     'small_appliances', 'unit', 208, 144, null),
  -- IT and e-waste
  ('Laptop',                         'e_waste', 'unit', 300, 400, null),
  ('Computer CPU',                   'e_waste', 'unit', 301, 320, null),
  ('Printer / Scanner / LCD-LED TV', 'e_waste', 'kg',   302, 16,  'Also fax machines'),
  ('CRT Monitor',                    'e_waste', 'unit', 303, 120, null),
  ('CRT TV',                         'e_waste', 'unit', 304, 160, null),
  ('Tablet',                         'e_waste', 'unit', 305, 32,  null),
  -- Vehicle scrap
  ('Scooter / Scooty', 'vehicles', 'unit', 400, 1440,  null),
  ('Bike',             'vehicles', 'unit', 401, 2000,  'Motorcycle'),
  ('Car',              'vehicles', 'unit', 402, 16000, null);

insert into public.scrap_types (name, category, unit, sort_order, description, is_active)
select s.name, s.category, s.unit, s.sort_order, s.description, true from catalog_seed s
on conflict (name) do update
  set category = excluded.category,
      unit = excluded.unit,
      sort_order = excluded.sort_order,
      description = coalesce(excluded.description, public.scrap_types.description),
      is_active = true;

-- "Loha" is the same material as "Iron": keep for old pickups, hide from booking.
update public.scrap_types set is_active = false, category = 'recyclables', sort_order = 999 where name = 'Loha';

-- New rate only when it differs from the current active one.
with target as (
  select t.id, s.rate
  from catalog_seed s join public.scrap_types t on t.name = s.name
  where s.rate is not null
), changed as (
  select tg.id, tg.rate from target tg
  where not exists (
    select 1 from public.scrap_rates r
    where r.scrap_type_id = tg.id and r.is_active and r.rate_per_kg = tg.rate
  )
), deactivate as (
  update public.scrap_rates r set is_active = false
  from changed c where r.scrap_type_id = c.id and r.is_active
  returning r.id
)
insert into public.scrap_rates (scrap_type_id, rate_per_kg, is_active, effective_from)
select c.id, c.rate, true, current_date from changed c;
