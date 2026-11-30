-- Keep real missing-reference recovery within a small existing-credit reserve.
-- Background prefetch retains its 90,000/month cap; critical repairs may use at
-- most 1,000 additional requests, still bounded by daily caps and credit reserve.
alter table mark_archive_jobs add column first_point_ms bigint;
create function public.reserve_mark_archive_gap_request(p_asset text,p_band integer) returns boolean language plpgsql security definer set search_path=public as $$
declare recent bigint;credits bigint;today integer;
begin
 if reserve_mark_archive_request() then return true;end if;
 perform pg_advisory_xact_lock(71564291);
 select sum(requests),min(credits_remaining) into recent,credits from mark_archive_usage where day>=date_trunc('month',current_date)::date;
 select requests into today from mark_archive_usage where day=current_date;
 if coalesce(recent,0)>=91000 or credits is null or credits<5000 or coalesce(today,0)>=15000 then return false;end if;
 if not exists(select 1 from mark_reference_coverage c join mark_history_assets a using(asset) where a.active and c.asset=p_asset and c.reference_at is null and (case when c.horizon<=60 then 60 else c.horizon end)=p_band) then return false;end if;
 insert into mark_archive_usage(day,requests)values(current_date,1)on conflict(day)do update set requests=mark_archive_usage.requests+1;
 return true;
end $$;
revoke all on function public.reserve_mark_archive_gap_request(text,integer) from public,anon,authenticated;
grant execute on function public.reserve_mark_archive_gap_request(text,integer) to history_archive,service_role;

create or replace function public.claim_mark_archive_job() returns jsonb language plpgsql security definer set search_path=public as $$
declare job mark_archive_jobs%rowtype;
begin
 select j.* into job from mark_archive_jobs j join mark_history_assets a using(asset)
 where a.active and j.retry_at<=now() and (j.state='pending' or j.state='running' and j.lease_until<now())
 order by exists(select 1 from mark_reference_coverage c where c.asset=j.asset and c.reference_at is null and (case when c.horizon<=60 then 60 else c.horizon end)=j.band) desc,j.updated_at,j.asset,j.band desc
 for update of j skip locked limit 1;
 if not found then return null;end if;
 update mark_archive_jobs set state='running',lease_token=extensions.gen_random_uuid(),lease_until=now()+interval '90 seconds',updated_at=now() where asset=job.asset and band=job.band returning * into job;
 return to_jsonb(job);
end $$;

-- Complete pagination can prove an empty prefix even when a newly listed
-- market has real observations later in the same request. Never infer a prefix
-- from legacy pagination whose earliest point was not recorded.
create or replace function public.finish_mark_archive_page(p_asset text,p_band integer,p_lease uuid,p_points jsonb,p_cursor text,p_error text,p_retry_seconds integer,p_credits bigint) returns boolean language plpgsql security definer set search_path=public as $$
declare job mark_archive_jobs%rowtype;first_ms bigint;page_first bigint;empty_end bigint;has_empty boolean;total bigint;delay_seconds integer;
begin
 select * into job from mark_archive_jobs where asset=p_asset and band=p_band and lease_token=p_lease and state='running' for update;
 if not found then return false;end if;
 select min(floor((p->>'time')::numeric)::bigint) into page_first from jsonb_array_elements(p_points)p;
 first_ms:=case when job.points_received>0 and job.first_point_ms is null then job.start_ms else least(job.first_point_ms,page_first) end;
 total:=job.points_received+case when p_error is null then jsonb_array_length(p_points)else 0 end;
 empty_end:=case when total=0 then job.end_ms when first_ms>job.start_ms then first_ms-1 else null end;
 has_empty:=p_error is null and p_cursor is null and empty_end>=job.start_ms;
 delay_seconds:=greatest(0,least(p_retry_seconds,86400));
 if has_empty then delay_seconds:=greatest(delay_seconds,greatest(60,least(3600,((empty_end-job.start_ms)/1000)::integer-180)));end if;
 if p_error is null then perform merge_mark_observations(p_asset,p_points,'0xarchive_mark');end if;
 update mark_archive_jobs set
 cursor=case when p_error is null then p_cursor else cursor end,
 state=case when p_error is null and p_cursor is null then 'complete' else 'pending' end,
 points_received=total,first_point_ms=case when p_error is null then first_ms else job.first_point_ms end,
 empty_checked_at=case when has_empty then now()else null end,
 empty_start_ms=case when has_empty then job.start_ms else null end,
 empty_end_ms=case when has_empty then empty_end else null end,
 updated_at=now(),retry_at=now()+make_interval(secs=>delay_seconds),last_error=p_error,lease_token=null,lease_until=null
 where asset=p_asset and band=p_band and lease_token=p_lease;
 update mark_archive_usage set credits_remaining=coalesce(p_credits,credits_remaining),last_error=p_error where day=current_date;
 return true;
end $$;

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
 floor(extract(epoch from case when band=60 then statement_timestamp() else statement_timestamp()-make_interval(mins=>start_minutes)+interval '15 minutes' end)*1000)::bigint from (
 select distinct c.asset,case when c.horizon<=60 then 60 else c.horizon end as band,case when c.horizon<=60 then 65 else c.horizon end as start_minutes
 from mark_reference_coverage c join mark_history_assets a using(asset) where a.active and (c.reference_at is null or not exists(
 select 1 from mark_price_samples future
 where future.asset=c.asset and future.observed_at<=statement_timestamp()-make_interval(mins=>c.horizon-least(15,c.horizon-1))
 and future.observed_at>=statement_timestamp()-make_interval(mins=>c.horizon-least(15,c.horizon-1))-interval '2 minutes'
))
 ) gaps on conflict(asset,band) do update set start_ms=excluded.start_ms,end_ms=excluded.end_ms,cursor=null,state='pending',retry_at=now(),last_error=null,points_received=0,first_point_ms=null
 where mark_archive_jobs.state='complete' and mark_archive_jobs.retry_at<=now();
 select count(*),count(reference_at) into total,ready from mark_reference_coverage c join mark_history_assets a using(asset) where a.active;
 return jsonb_build_object('total',total,'ready',ready,'missing',total-ready);
end $$;

notify pgrst,'reload schema';

-- Retry only currently missing references blocked by the old local cap.
update mark_archive_jobs j set state='pending',cursor=null,points_received=0,first_point_ms=null,
 start_ms=floor(extract(epoch from statement_timestamp()-make_interval(mins=>case when j.band=60 then 65 else j.band end)-interval '2 minutes')*1000)::bigint,
 end_ms=floor(extract(epoch from case when j.band=60 then statement_timestamp()else statement_timestamp()-make_interval(mins=>j.band)+interval '15 minutes'end)*1000)::bigint,
 retry_at=now(),lease_token=null,lease_until=null,last_error=null
 where j.last_error='Archive request budget/reserve reached' and exists(select 1 from mark_reference_coverage c join mark_history_assets a using(asset) where a.active and c.asset=j.asset and c.reference_at is null and(case when c.horizon<=60 then 60 else c.horizon end)=j.band);
notify pgrst,'reload schema';
