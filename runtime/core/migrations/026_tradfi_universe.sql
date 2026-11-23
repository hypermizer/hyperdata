-- Retire active crypto tracking while retaining observations and account history.
update mark_history_assets set active=false where asset not like '%:%' or asset in ('para:TOTAL2','para:OTHERS','para:BTCD','para:ANSEM','para:TREAD','para:DRV','mkts:BVIV','io:PRL');
delete from watchlist_items where asset not like '%:%' or asset in ('para:TOTAL2','para:OTHERS','para:BTCD','para:ANSEM','para:TREAD','para:DRV','mkts:BVIV','io:PRL');
delete from audio_listener_assets where asset not like '%:%' or asset in ('para:TOTAL2','para:OTHERS','para:BTCD','para:ANSEM','para:TREAD','para:DRV','mkts:BVIV','io:PRL');
create function public.tradfi_asset_supported(p_asset text) returns boolean language sql stable security invoker set search_path=public as $$
 select exists(select 1 from mark_history_assets where asset=p_asset and active);
$$;
revoke all on function public.tradfi_asset_supported(text) from public,anon;
grant execute on function public.tradfi_asset_supported(text) to authenticated,service_role;
create or replace function public.asset_rsi_snapshot() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('asOf',to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'collector',(select to_jsonb(s) from rsi_collector_state s where id),
 'rows',coalesce((select jsonb_agg(jsonb_build_object('asset',c.asset,'readings',c.readings,'updatedAt',c.updated_at)order by c.asset)from rsi_asset_cache c join mark_history_assets a using(asset) where a.active),'[]'));
$$;
notify pgrst,'reload schema';
