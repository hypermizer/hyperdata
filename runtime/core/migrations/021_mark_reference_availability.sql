-- Record a successful, completely empty archive range separately from failures.
-- Counting across all pages prevents an empty final page from hiding a real gap.
alter table mark_archive_jobs add column points_received bigint not null default 0;
alter table mark_archive_jobs add column empty_checked_at timestamptz;
alter table mark_archive_jobs add column empty_start_ms bigint;
alter table mark_archive_jobs add column empty_end_ms bigint;
-- In-flight pagination predating this counter cannot prove that a range was empty.
update mark_archive_jobs set points_received=1 where cursor is not null;

create or replace function public.finish_mark_archive_page(p_asset text,p_band integer,p_lease uuid,p_points jsonb,p_cursor text,p_error text,p_retry_seconds integer,p_credits bigint) returns boolean language plpgsql security definer set search_path=public as $$
declare job mark_archive_jobs%rowtype; empty_range boolean;
begin
 select * into job from mark_archive_jobs where asset=p_asset and band=p_band and lease_token=p_lease and state='running' for update;
 if not found then return false;end if;
 empty_range := p_error is null and p_cursor is null and job.points_received+jsonb_array_length(p_points)=0;
 if p_error is null then perform merge_mark_observations(p_asset,p_points,'0xarchive_mark');end if;
 update mark_archive_jobs set
 cursor=case when p_error is null then p_cursor else cursor end,
 state=case when p_error is null and p_cursor is null then 'complete' else 'pending' end,
 points_received=points_received+case when p_error is null then jsonb_array_length(p_points) else 0 end,
 empty_checked_at=case when empty_range then now() else null end,
 empty_start_ms=case when empty_range then start_ms else null end,
 empty_end_ms=case when empty_range then end_ms else null end,
 updated_at=now(),retry_at=now()+make_interval(secs=>greatest(case when empty_range then 3600 else 0 end,least(p_retry_seconds,86400))),
 last_error=p_error,lease_token=null,lease_until=null
 where asset=p_asset and band=p_band and lease_token=p_lease;
 update mark_archive_usage set credits_remaining=coalesce(p_credits,credits_remaining),last_error=p_error where day=current_date;
 return true;
end $$;

create view public.mark_reference_status with(security_invoker=true) as
 select c.*,
 case when c.reference_at is not null then 'ready'
 when j.last_error is null and j.empty_checked_at>=statement_timestamp()-interval '2 hours'
 and j.empty_start_ms<=extract(epoch from c.checked_at-make_interval(mins=>c.horizon)-interval '2 minutes')*1000
 and j.empty_end_ms>=extract(epoch from c.checked_at-make_interval(mins=>c.horizon))*1000
 then 'unavailable' else 'recovering' end as status,
 j.empty_checked_at as archive_checked_at,j.retry_at
 from mark_reference_coverage c join mark_history_assets a using(asset)
 left join mark_archive_jobs j on j.asset=c.asset and j.band=case when c.horizon<=60 then 60 else c.horizon end
 where a.active;
revoke all on mark_reference_status from public,anon;
grant select on mark_reference_status to authenticated,service_role;
-- Only non-sensitive recovery metadata is exposed, under the existing owner RLS.
alter table mark_archive_jobs enable row level security;
create policy owner_mark_archive_status on mark_archive_jobs for select to authenticated using(auth.jwt()->>'email'='jasonblick@zohomail.com');
create policy archive_mark_jobs on mark_archive_jobs for all to history_archive using(true) with check(true);
grant select(asset,band,last_error,empty_checked_at,empty_start_ms,empty_end_ms,retry_at) on mark_archive_jobs to authenticated;

create or replace function public.mark_reference_health() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('assets',(select count(*) from mark_history_assets where active),
 'total',count(*),'ready',count(reference_at),'missing',count(*)-count(reference_at),
 'unavailable',count(*)filter(where status='unavailable'),'recovering',count(*)filter(where status='recovering'),
 'oldestCheck',min(checked_at)) from mark_reference_status;
$$;

create or replace function public.asset_mark_reference_snapshot() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('asOf',(select to_char(min(checked_at) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from mark_reference_status),
 'rows',coalesce(jsonb_agg(jsonb_build_object('asset',asset,'mark_history',points,'missing_references',missing,'five_minute_volatility',mark_five_minute_volatility(asset))),'[]')) from (
 select a.asset,
 coalesce(jsonb_agg(jsonb_build_object('time',extract(epoch from c.reference_at)*1000,'price',c.price,'source',c.source,'horizon',c.horizon) order by c.reference_at)filter(where c.reference_at is not null),'[]')points,
 coalesce(jsonb_agg(jsonb_build_object('horizon',c.horizon,'status',c.status,
 'checkedAt',to_char(c.archive_checked_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'retryAt',to_char(c.retry_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by c.horizon)filter(where c.reference_at is null and c.horizon is not null),'[]')missing
 from mark_history_assets a left join mark_reference_status c using(asset) where a.active group by a.asset
 ) rows;
$$;

-- Recover an approaching reference gap before it becomes a missing dot. Respect no-data/provider retry cooldowns.
create or replace function public.refresh_mark_reference_coverage() returns jsonb language plpgsql security definer set search_path=public as $$
declare total integer;ready integer;
begin
 insert into mark_reference_coverage(asset,horizon,checked_at,reference_at,price,source)
 select a.asset,h.minutes,statement_timestamp(),s.observed_at,s.price,s.source
 from mark_history_assets a cross join (values(10080),(1440),(360),(60),(30),(10),(5))h(minutes)
 left join lateral(select observed_at,price,source from mark_price_samples p where p.asset=a.asset and p.observed_at<=statement_timestamp()-make_interval(mins=>h.minutes) and p.observed_at>=statement_timestamp()-make_interval(mins=>h.minutes)-interval '2 minutes' order by p.observed_at desc limit 1)s on true where a.active
 on conflict(asset,horizon) do update set checked_at=excluded.checked_at,reference_at=excluded.reference_at,price=excluded.price,source=excluded.source;
 -- Repair every missing asset/window, with no favourite/watchlist ordering.
 insert into mark_archive_jobs(asset,band,start_ms,end_ms)
 select asset,band,floor(extract(epoch from statement_timestamp()-make_interval(mins=>start_minutes)-interval '2 minutes')*1000)::bigint,
 floor(extract(epoch from least(statement_timestamp(),statement_timestamp()-make_interval(mins=>start_minutes)+interval '6 hours'))*1000)::bigint from (
 select distinct c.asset,case when c.horizon<=60 then 60 else c.horizon end as band,case when c.horizon<=60 then 65 else c.horizon end as start_minutes
 from mark_reference_coverage c join mark_history_assets a using(asset) where a.active and (c.reference_at is null or not exists(
 select 1 from mark_price_samples future
 where future.asset=c.asset and future.observed_at<=statement_timestamp()-make_interval(mins=>c.horizon-least(15,c.horizon-1))
 and future.observed_at>=statement_timestamp()-make_interval(mins=>c.horizon-least(15,c.horizon-1))-interval '2 minutes'
))
 ) gaps on conflict(asset,band) do update set start_ms=excluded.start_ms,end_ms=excluded.end_ms,cursor=null,state='pending',retry_at=now(),last_error=null,points_received=0
 where mark_archive_jobs.state='complete' and mark_archive_jobs.retry_at<=now();
 select count(*),count(reference_at) into total,ready from mark_reference_coverage c join mark_history_assets a using(asset) where a.active;
 return jsonb_build_object('total',total,'ready',ready,'missing',total-ready);
end $$;

notify pgrst,'reload schema';
