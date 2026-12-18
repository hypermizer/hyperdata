-- Independent records of actual Hyperliquid mark prices. Preserve provenance;
-- fill missing minute buckets without overwriting locally recorded marks.
alter table mark_price_samples drop constraint mark_price_samples_source_check;
alter table mark_price_samples add constraint mark_price_samples_source_check
 check(source in('hyperliquid_mark','0xarchive_mark','ironflow_mark'));
alter table pair_mark_samples drop constraint pair_mark_samples_source_check;
alter table pair_mark_samples add constraint pair_mark_samples_source_check
 check(source in('hyperliquid_mark','0xarchive_mark','ironflow_mark'));

create table mark_recovery_imports(
 response_sha256 text primary key check(response_sha256 ~ '^[a-f0-9]{64}$'),
 provider text not null check(provider='ironflow'),
 imported_at timestamptz not null default now(),
 requested_start timestamptz not null,requested_end timestamptz not null,
 assets integer not null check(assets>0),samples integer not null check(samples>0),
 receipt jsonb not null
);
revoke all on mark_recovery_imports from public,anon,authenticated;
grant select,insert on mark_recovery_imports to service_role;

create function import_ironflow_mark_observations(p_asset text,p_points jsonb)
returns integer language plpgsql security definer set search_path=public as $$
declare affected integer;
begin
 if jsonb_typeof(p_points)<>'array' or jsonb_array_length(p_points)<1 or jsonb_array_length(p_points)>1000
 or not exists(select 1 from mark_history_assets where asset=p_asset and active)
 then raise exception 'Invalid independent mark batch';end if;
 if exists(select 1 from jsonb_array_elements(p_points) p
 where jsonb_typeof(p->'time')<>'number' or jsonb_typeof(p->'price') not in('number','string')
 or (p->>'time')::numeric<>floor((p->>'time')::numeric)
 or (p->>'time')::numeric<extract(epoch from now()-interval '8 days')*1000
 or (p->>'time')::numeric>extract(epoch from now())*1000
 or not((p->>'price')::numeric>0 and (p->>'price')::numeric<'Infinity'::numeric))
 then raise exception 'Invalid independent mark observation';end if;
 insert into mark_price_samples(asset,bucket,observed_at,price,source)
 select distinct on(date_trunc('minute',to_timestamp((p->>'time')::numeric/1000)))
 p_asset,date_trunc('minute',to_timestamp((p->>'time')::numeric/1000)),
 to_timestamp((p->>'time')::numeric/1000),(p->>'price')::numeric,'ironflow_mark'
 from jsonb_array_elements(p_points)p
 order by date_trunc('minute',to_timestamp((p->>'time')::numeric/1000)),(p->>'time')::numeric desc
 on conflict(asset,bucket) do nothing;
 get diagnostics affected=row_count;return affected;
end$$;
revoke all on function import_ironflow_mark_observations(text,jsonb) from public,anon,authenticated,history_archive;
grant execute on function import_ironflow_mark_observations(text,jsonb) to service_role;

-- source describes the canonical price kind for existing clients; provider
-- retains the independent recorder. The raw database source remains distinct.
create or replace function public.asset_mark_reference_snapshot() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('asOf',(select to_char(min(checked_at) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from mark_reference_status),
 'rows',coalesce(jsonb_agg(jsonb_build_object('asset',asset,'mark_history',points,'missing_references',missing,'five_minute_volatility',mark_five_minute_volatility(asset))),'[]')) from (
 select a.asset,
 coalesce(jsonb_agg(jsonb_build_object('time',extract(epoch from c.reference_at)*1000,'price',c.price,
 'source',case when c.source='ironflow_mark' then 'hyperliquid_mark' else c.source end,
 'provider',case c.source when 'ironflow_mark' then 'ironflow' when '0xarchive_mark' then '0xarchive' else 'hyperliquid' end,
 'horizon',c.horizon) order by c.reference_at)filter(where c.reference_at is not null),'[]')points,
 coalesce(jsonb_agg(jsonb_build_object('horizon',c.horizon,'status',c.status,'reason',case when c.archive_error='Archive plan excludes current-day history' then 'provider_plan' else null end,
 'checkedAt',to_char(c.archive_checked_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'retryAt',to_char(c.retry_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by c.horizon)filter(where c.reference_at is null and c.horizon is not null),'[]')missing
 from mark_history_assets a left join mark_reference_status c using(asset) where a.active group by a.asset
 ) rows;
$$;
notify pgrst,'reload schema';
