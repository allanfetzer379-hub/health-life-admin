begin;

-- Configure the canonical hostnames privately after applying this migration.
create table private.staff_order_site_hosts (
  hostname text primary key,
  site_number smallint not null check (site_number in (1, 2))
);

alter table private.staff_order_site_hosts enable row level security;
revoke all on table private.staff_order_site_hosts from public, anon, authenticated;

-- The staff RPCs return the site number only.
create function private.staff_order_site_number(p_source_url text)
returns smallint
language sql stable strict
set search_path = ''
as $$
  select sites.site_number
  from private.staff_order_site_hosts sites
  where sites.hostname = regexp_replace(
    lower((regexp_match(btrim(p_source_url), '^https?://([a-z0-9.-]+)(?::[0-9]+)?(?:[/?#]|$)', 'i'))[1]),
    '^www[.]|[.]$', '', 'g'
  );
$$;

revoke all on function private.staff_order_site_number(text) from public, anon, authenticated;

create function public.staff_load_orders_with_site(p_limit integer, p_offset integer)
returns table (
  id text, display_id text, name text, phone text, created_at timestamptz,
  source text, ad_id text, product text, quantity integer, price integer,
  status text, notes text, invalid_reason text, is_duplicate boolean,
  ip_country text, ip_city text, site_number smallint
)
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if public.nk_current_role() is distinct from 'staff' then
    raise exception '无权限' using errcode = '42501';
  end if;

  return query
  select s.id, s.display_id, s.name, s.phone, s.created_at, s.source, s.ad_id,
    s.product, s.quantity, s.price, s.status, s.notes, s.invalid_reason,
    s.is_duplicate, s.ip_country, s.ip_city,
    private.staff_order_site_number(o.source_url)
  from public.staff_load_orders_v2(p_limit, p_offset) s
  join public.orders o on o.id = s.id and o.assigned_staff_id = auth.uid()
  where o.deleted_at is null
  order by s.created_at desc, s.id;
end;
$$;

create function public.staff_load_orders_by_ids_with_site(p_ids text[])
returns table (
  id text, display_id text, name text, phone text, created_at timestamptz,
  source text, ad_id text, product text, quantity integer, price integer,
  status text, notes text, invalid_reason text, is_duplicate boolean,
  ip_country text, ip_city text, site_number smallint
)
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if public.nk_current_role() is distinct from 'staff' then
    raise exception '无权限' using errcode = '42501';
  end if;

  return query
  select s.id, s.display_id, s.name, s.phone, s.created_at, s.source, s.ad_id,
    s.product, s.quantity, s.price, s.status, s.notes, s.invalid_reason,
    s.is_duplicate, s.ip_country, s.ip_city,
    private.staff_order_site_number(o.source_url)
  from public.staff_load_orders_by_ids(p_ids) s
  join public.orders o on o.id = s.id and o.assigned_staff_id = auth.uid()
  where o.deleted_at is null
  order by s.created_at desc, s.id;
end;
$$;

create function public.staff_load_deleted_orders_with_site(p_limit integer, p_offset integer)
returns table (
  id text, display_id text, created_at timestamptz, deleted_at timestamptz,
  product text, quantity integer, price integer, status text, site_number smallint
)
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if public.nk_current_role() is distinct from 'staff' then
    raise exception '无权限' using errcode = '42501';
  end if;

  return query
  select s.id, s.display_id, s.created_at, s.deleted_at, s.product,
    s.quantity, s.price, s.status, private.staff_order_site_number(o.source_url)
  from public.staff_load_deleted_orders(p_limit, p_offset) s
  join public.orders o on o.id = s.id and o.assigned_staff_id = auth.uid()
  where o.deleted_at is not null
  order by s.deleted_at desc, s.id;
end;
$$;

revoke all on function public.staff_load_orders_with_site(integer, integer),
  public.staff_load_orders_by_ids_with_site(text[]),
  public.staff_load_deleted_orders_with_site(integer, integer)
from public, anon, authenticated;

grant execute on function public.staff_load_orders_with_site(integer, integer),
  public.staff_load_orders_by_ids_with_site(text[]),
  public.staff_load_deleted_orders_with_site(integer, integer)
to authenticated;

notify pgrst, 'reload schema';

commit;
