-- Use the same portable UTC-millisecond contract as the dot reference snapshot.
create or replace function public.asset_rsi_snapshot() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('asOf',to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'collector',(select to_jsonb(s) from rsi_collector_state s where id),
 'rows',coalesce((select jsonb_agg(jsonb_build_object('asset',asset,'readings',readings,'updatedAt',updated_at)order by asset)from rsi_asset_cache),'[]'));
$$;
notify pgrst,'reload schema';
