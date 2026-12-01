begin;

-- Add domain + product scopes without changing legacy settings or RPCs.
-- Existing intaglios settings take precedence over the initial copied values.
-- Keep existing scoped rows stable while creating and verifying the copies.
do $$
declare
  legacy_before jsonb;
  new_before jsonb;
  legacy_after jsonb;
  new_after jsonb;
begin
  perform 1 from private.settings
  where key in ('pixels', 'pixels-lyw', 'pixels-intaglios-emperor', 'pixels-intaglios-lyw')
  order by key for share;

  select jsonb_object_agg(key, value) into legacy_before
  from private.settings where key in ('pixels', 'pixels-lyw');
  if legacy_before is null or not (legacy_before ?& array['pixels', 'pixels-lyw']) then
    raise exception '原站商品像素配置尚未初始化' using errcode = '23514';
  end if;

  select jsonb_object_agg(key, value) into new_before
  from private.settings where key in ('pixels-intaglios-emperor', 'pixels-intaglios-lyw');

  insert into private.settings (key, value)
  select scope.new_key, original.value
  from (values
    ('pixels', 'pixels-intaglios-emperor'),
    ('pixels-lyw', 'pixels-intaglios-lyw')
  ) as scope(original_key, new_key)
  join private.settings as original on original.key = scope.original_key
  order by scope.new_key
  on conflict (key) do nothing;

  select jsonb_object_agg(key, value) into legacy_after
  from private.settings where key in ('pixels', 'pixels-lyw');
  select jsonb_object_agg(key, value) into new_after
  from private.settings where key in ('pixels-intaglios-emperor', 'pixels-intaglios-lyw');
  if legacy_after is distinct from legacy_before
    or exists (
      select 1 from jsonb_each(coalesce(new_before, '{}'::jsonb)) as original
      where new_after->original.key is distinct from original.value
    )
    or new_after is null
    or not (new_after ?& array['pixels-intaglios-emperor', 'pixels-intaglios-lyw']) then
    raise exception '像素配置初始化校验失败，已保留原配置' using errcode = '23514';
  end if;
end;
$$;

create function private.site_product_pixel_key(p_site text, p_product text)
returns text
language plpgsql immutable
set search_path = ''
as $$
begin
  case p_site
    when 'ateliser' then
      case p_product
        when 'emperor' then return 'pixels';
        when 'lyw' then return 'pixels-lyw';
        else raise exception '商品无效' using errcode = '22023';
      end case;
    when 'intaglios' then
      case p_product
        when 'emperor' then return 'pixels-intaglios-emperor';
        when 'lyw' then return 'pixels-intaglios-lyw';
        else raise exception '商品无效' using errcode = '22023';
      end case;
    else raise exception '站点无效' using errcode = '22023';
  end case;
end;
$$;

create function private.read_site_product_pixels(p_site text, p_product text)
returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  setting_key text := private.site_product_pixel_key(p_site, p_product);
begin
  return coalesce(
    (select value from private.settings where key = setting_key),
    '{"facebook":[],"tiktok":[]}'::jsonb
  );
end;
$$;

create function public.get_site_product_pixel_config(p_site text, p_product text)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  with config as (select private.read_site_product_pixels(p_site, p_product) as value)
  select jsonb_build_object(
    'site', p_site,
    'product', p_product,
    'facebook', coalesce((
      select jsonb_agg(pixel order by position)
      from jsonb_array_elements(config.value->'facebook') with ordinality as fb(pixel, position)
      where pixel->'enabled' = 'true'::jsonb
    ), '[]'::jsonb),
    'tiktok', coalesce((
      select jsonb_agg(pixel order by position)
      from jsonb_array_elements(config.value->'tiktok') with ordinality as tk(pixel, position)
      where pixel->'enabled' = 'true'::jsonb
    ), '[]'::jsonb)
  )
  from config
$$;

create function public.admin_site_product_pixel_config(p_site text, p_product text)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception '无权限' using errcode = '42501';
  end if;
  return private.read_site_product_pixels(p_site, p_product)
    || jsonb_build_object('site', p_site, 'product', p_product);
end;
$$;

create function public.save_site_product_pixel_config(p_site text, p_product text, p_value jsonb)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  setting_key text;
  other_key text;
  other_config jsonb;
  locked_rows integer;
  platform text;
  platform_pixels jsonb;
  pixel jsonb;
  id_pattern text;
  normalized jsonb := '{}'::jsonb;
  normalized_pixels jsonb;
begin
  if not public.is_admin() then
    raise exception '无权限' using errcode = '42501';
  end if;
  setting_key := private.site_product_pixel_key(p_site, p_product);
  if p_site = 'ateliser' then
    -- Preserve the existing normalization, locking and legacy-client behavior.
    perform public.save_product_pixel_config(p_product, p_value);
    return;
  end if;
  if jsonb_typeof(p_value) is distinct from 'object' then
    raise exception '配置格式错误' using errcode = '22023';
  end if;

  other_key := private.site_product_pixel_key(p_site,
    case p_product when 'emperor' then 'lyw' else 'emperor' end);
  -- Both products within one domain share this stable lock order.
  -- Other domains are intentionally not locked or checked for ID reuse.
  perform 1 from private.settings
  where key in (setting_key, other_key)
  order by key for update;
  get diagnostics locked_rows = row_count;
  if locked_rows <> 2 then
    raise exception '站点像素配置尚未初始化' using errcode = '23514';
  end if;
  select value into other_config from private.settings where key = other_key;

  foreach platform in array array['facebook', 'tiktok'] loop
    platform_pixels := p_value->platform;
    if jsonb_typeof(platform_pixels) is distinct from 'array' then
      raise exception '配置格式错误' using errcode = '22023';
    end if;
    if jsonb_array_length(platform_pixels) > 20 then
      raise exception '每个平台最多保存 20 个像素' using errcode = '22023';
    end if;
    id_pattern := case platform when 'facebook' then '^[0-9]+$' else '^[A-Za-z0-9]+$' end;
    normalized_pixels := '[]'::jsonb;
    for pixel in select value from jsonb_array_elements(platform_pixels) loop
      if jsonb_typeof(pixel) is distinct from 'object'
        or jsonb_typeof(pixel->'id') is distinct from 'string'
        or jsonb_typeof(pixel->'enabled') is distinct from 'boolean'
        or length(pixel->>'id') > 100
        or coalesce(pixel->>'id', '') !~ id_pattern
        or (pixel ? 'label' and jsonb_typeof(pixel->'label') not in ('string', 'null')) then
        raise exception '像素 ID 或配置格式错误' using errcode = '22023';
      end if;
      normalized_pixels := normalized_pixels || jsonb_build_array(jsonb_build_object(
        'id', pixel->>'id', 'label', left(coalesce(pixel->>'label', ''), 100), 'enabled', pixel->'enabled'
      ));
    end loop;
    if exists (
      select 1 from jsonb_array_elements(normalized_pixels) as candidate
      group by lower(candidate->>'id') having count(*) > 1
    ) then
      raise exception '像素 ID 重复' using errcode = 'PT409';
    end if;
    if exists (
      select 1
      from jsonb_array_elements(normalized_pixels) as candidate
      join jsonb_array_elements(other_config->platform) as other
        on lower(candidate->>'id') = lower(other->>'id')
      where candidate->'enabled' = 'true'::jsonb and other->'enabled' = 'true'::jsonb
    ) then
      raise exception '% 像素已在该站另一款商品启用，请使用不同的像素 ID。',
        case platform when 'facebook' then 'FB' else 'TikTok' end using errcode = 'PT409';
    end if;
    normalized := jsonb_set(normalized, array[platform], normalized_pixels);
  end loop;

  update private.settings set value = normalized where key = setting_key;
  if not found then
    raise exception '站点像素配置尚未初始化' using errcode = '23514';
  end if;
end;
$$;

revoke all on function private.site_product_pixel_key(text, text),
  private.read_site_product_pixels(text, text)
from public, anon, authenticated;
revoke all on function public.get_site_product_pixel_config(text, text),
  public.admin_site_product_pixel_config(text, text),
  public.save_site_product_pixel_config(text, text, jsonb)
from public, anon, authenticated;

grant execute on function public.get_site_product_pixel_config(text, text) to anon, authenticated;
grant execute on function public.admin_site_product_pixel_config(text, text),
  public.save_site_product_pixel_config(text, text, jsonb) to authenticated;

-- Migration-time assertions only read configuration and function privileges.
-- They do not submit orders or initialize any browser/advertising SDK.
do $$
declare
  scope record;
  config jsonb;
begin
  for scope in select * from (values
    ('ateliser', 'emperor', 'pixels'),
    ('ateliser', 'lyw', 'pixels-lyw'),
    ('intaglios', 'emperor', 'pixels-intaglios-emperor'),
    ('intaglios', 'lyw', 'pixels-intaglios-lyw')
  ) as expected(site, product, setting_key) loop
    if private.site_product_pixel_key(scope.site, scope.product) <> scope.setting_key then
      raise exception '站点商品映射校验失败' using errcode = '23514';
    end if;
    config := public.get_site_product_pixel_config(scope.site, scope.product);
    if config->>'site' is distinct from scope.site
      or config->>'product' is distinct from scope.product
      or jsonb_typeof(config->'facebook') is distinct from 'array'
      or jsonb_typeof(config->'tiktok') is distinct from 'array'
      or exists (
        select 1 from jsonb_array_elements((config->'facebook') || (config->'tiktok')) as pixel
        where pixel->'enabled' is distinct from 'true'::jsonb
      ) then
      raise exception '公开像素配置校验失败' using errcode = '23514';
    end if;
  end loop;

  for scope in select * from (values
    ('other', 'emperor'), ('ateliser', 'other'), ('intaglios', 'other'),
    (null::text, 'emperor'), ('intaglios', null::text)
  ) as invalid(site, product) loop
    begin
      perform private.site_product_pixel_key(scope.site, scope.product);
      raise exception '无效站点商品未被拒绝' using errcode = '23514';
    exception when sqlstate '22023' then null;
    end;
  end loop;

  if not has_function_privilege('anon', 'public.get_site_product_pixel_config(text,text)', 'EXECUTE')
    or not has_function_privilege('authenticated', 'public.get_site_product_pixel_config(text,text)', 'EXECUTE')
    or not has_function_privilege('authenticated', 'public.admin_site_product_pixel_config(text,text)', 'EXECUTE')
    or not has_function_privilege('authenticated', 'public.save_site_product_pixel_config(text,text,jsonb)', 'EXECUTE')
    or has_function_privilege('anon', 'public.admin_site_product_pixel_config(text,text)', 'EXECUTE')
    or has_function_privilege('anon', 'public.save_site_product_pixel_config(text,text,jsonb)', 'EXECUTE')
    or has_function_privilege('anon', 'private.site_product_pixel_key(text,text)', 'EXECUTE')
    or has_function_privilege('authenticated', 'private.site_product_pixel_key(text,text)', 'EXECUTE')
    or has_function_privilege('anon', 'private.read_site_product_pixels(text,text)', 'EXECUTE')
    or has_function_privilege('authenticated', 'private.read_site_product_pixels(text,text)', 'EXECUTE') then
    raise exception '像素 RPC 权限校验失败' using errcode = '23514';
  end if;
end;
$$;

commit;

-- Rollback after first restoring clients to their previous RPC versions:
-- begin;
-- drop function public.get_site_product_pixel_config(text, text);
-- drop function public.admin_site_product_pixel_config(text, text);
-- drop function public.save_site_product_pixel_config(text, text, jsonb);
-- drop function private.read_site_product_pixels(text, text);
-- drop function private.site_product_pixel_key(text, text);
-- commit;
-- Retain all four settings rows, including any independently edited intaglios
-- values. Do not delete or overwrite original rows; no order/table grants change.
