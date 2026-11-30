-- Distinguish explicit provider access limits from unverified history and outages.
create or replace view public.mark_reference_status with(security_invoker=true) as
 select c.*,
 case when c.reference_at is not null then 'ready'
 when j.last_error is null and j.empty_checked_at>=statement_timestamp()-interval '2 hours'
 and j.empty_start_ms<=extract(epoch from c.checked_at-make_interval(mins=>c.horizon)-interval '2 minutes')*1000
 and j.empty_end_ms>=extract(epoch from c.checked_at-make_interval(mins=>c.horizon))*1000
 then 'unavailable' else 'recovering' end as status,
 j.empty_checked_at as archive_checked_at,j.retry_at,j.last_error as archive_error
 from mark_reference_coverage c join mark_history_assets a using(asset)
 left join mark_archive_jobs j on j.asset=c.asset and j.band=case when c.horizon<=60 then 60 else c.horizon end
 where a.active;
create or replace function public.mark_reference_health() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('assets',(select count(*) from mark_history_assets where active),
 'total',count(*),'ready',count(reference_at),'missing',count(*)-count(reference_at),
 'blocked',count(*)filter(where status='recovering' and archive_error='Archive plan excludes current-day history'),
 'unavailable',count(*)filter(where status='unavailable'),'recovering',count(*)filter(where status='recovering'),
 'oldestCheck',min(checked_at)) from mark_reference_status;
$$;

create or replace function public.asset_mark_reference_snapshot() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('asOf',(select to_char(min(checked_at) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from mark_reference_status),
 'rows',coalesce(jsonb_agg(jsonb_build_object('asset',asset,'mark_history',points,'missing_references',missing,'five_minute_volatility',mark_five_minute_volatility(asset))),'[]')) from (
 select a.asset,
 coalesce(jsonb_agg(jsonb_build_object('time',extract(epoch from c.reference_at)*1000,'price',c.price,'source',c.source,'horizon',c.horizon) order by c.reference_at)filter(where c.reference_at is not null),'[]')points,
 coalesce(jsonb_agg(jsonb_build_object('horizon',c.horizon,'status',c.status,'reason',case when c.archive_error='Archive plan excludes current-day history' then 'provider_plan' else null end,
 'checkedAt',to_char(c.archive_checked_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'retryAt',to_char(c.retry_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by c.horizon)filter(where c.reference_at is null and c.horizon is not null),'[]')missing
 from mark_history_assets a left join mark_reference_status c using(asset) where a.active group by a.asset
 ) rows;
$$;


-- One retry classifies the existing generic 403s using the actual response body.
update mark_archive_jobs set retry_at=now() where last_error='Archive price request 403' and state='pending' and end_ms>=extract(epoch from date_trunc('day',now()at time zone 'UTC')at time zone 'UTC')*1000;
notify pgrst,'reload schema';
