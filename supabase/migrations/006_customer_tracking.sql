-- 006_customer_tracking.sql
-- Customer pickup tracking fixes. Idempotent; safe to re-run.
--
-- 1) cancel_pickup: the previous version only cancelled pickups in REQUESTED,
--    but dispatch moves every pickup to FINDING_VENDOR within milliseconds, so
--    customer cancellations silently did nothing. Cancel anything that is not
--    finished, and clear any outstanding vendor offer.
-- 2) vendor_backends.vendor_name / vendor_phone: shown to the customer once a
--    partner accepts ("Ravi is coming, call 98xxxxxxxx").

create or replace function public.cancel_pickup(p_pickup_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;

  update public.pickups
    set status = 'CANCELLED',
        cancelled_at = now(),
        cancelled_by = auth.uid(),
        assigned_vendor_ref = null,
        assignment_expires_at = null
  where id = p_pickup_id
    and customer_id = auth.uid()
    and status not in ('COMPLETED', 'CANCELLED');
end;
$$;

grant execute on function public.cancel_pickup(uuid) to authenticated;

alter table public.vendor_backends add column if not exists vendor_name text;
alter table public.vendor_backends add column if not exists vendor_phone text;
