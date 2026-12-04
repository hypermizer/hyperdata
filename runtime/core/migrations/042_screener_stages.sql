alter table screener_wallets add column screen_claimed_until timestamptz;
create table screener_screenings(address text not null references screener_wallets(address),days integer not null check(days in(30,90,180,365)),checked_at timestamptz not null default now(),sample_end_ms bigint not null,raw_count integer not null,coverage_from_ms bigint not null,eligible boolean not null,has_tradfi boolean not null,data jsonb not null,source text not null default 'api',sample_retained boolean not null default false,primary key(address,days));
create index screener_screen_candidates on screener_screenings(days,eligible,checked_at);
create table screener_screen_runs(id bigint generated always as identity primary key,days integer not null,started_at timestamptz not null default now(),finished_at timestamptz,state text not null default 'running',target integer not null,done integer not null default 0,failed integer not null default 0);
create unique index screener_screen_running on screener_screen_runs(days) where state='running';
create table screener_funding_coverage(address text not null references screener_wallets(address),days integer not null check(days in(30,90,180,365)),start_ms bigint not null,end_ms bigint not null default 0,cursor_ms bigint not null,complete boolean not null default false,updated_at timestamptz not null default now(),primary key(address,days));
insert into screener_funding_coverage(address,days,start_ms,end_ms,cursor_ms,complete) select address,365,funding_start_ms,funding_end_ms,coalesce(funding_end_ms,0),true from screener_wallets where funding_complete and funding_start_ms is not null and funding_end_ms is not null;
create table screener_stage_events(id bigint generated always as identity primary key,address text not null,stage text not null check(stage in('screen','audit','costs')),outcome text not null check(outcome in('completed','failed')),finished_at timestamptz not null default now(),elapsed_ms integer not null,source text,detail text);
create index screener_stage_throughput on screener_stage_events(finished_at,stage);
revoke all on screener_screenings,screener_screen_runs,screener_funding_coverage,screener_stage_events from public,anon,authenticated,service_role;
grant select,insert,update,delete on screener_screenings,screener_screen_runs,screener_funding_coverage,screener_stage_events to "hyperdata-screener";
grant usage,select on sequence screener_screen_runs_id_seq,screener_stage_events_id_seq to "hyperdata-screener";
alter table screener_screenings enable row level security;
alter table screener_screen_runs enable row level security;
alter table screener_funding_coverage enable row level security;
alter table screener_stage_events enable row level security;
create policy researcher on screener_screenings to "hyperdata-screener" using(true) with check(true);
create policy researcher on screener_screen_runs to "hyperdata-screener" using(true) with check(true);
create policy researcher on screener_funding_coverage to "hyperdata-screener" using(true) with check(true);
create policy researcher on screener_stage_events to "hyperdata-screener" using(true) with check(true);
insert into screener_state(key,value) values('selected_period','{"days":90}') on conflict do nothing;
create function set_screener_period(p_days integer) returns void language plpgsql security definer set search_path=public as $$begin
 if auth.uid() is null or auth.jwt()->>'email' is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if p_days not in(30,90,180,365) then raise exception 'Invalid screener period';end if;
 insert into screener_state(key,value) values('selected_period',jsonb_build_object('days',p_days)) on conflict(key) do update set value=excluded.value,updated_at=now();
end$$;
create function screener_pipeline_status(p_days integer default 90) returns jsonb language plpgsql security definer set search_path=public as $$begin
 if auth.uid() is null or auth.jwt()->>'email' is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if p_days not in(30,90,180,365) then raise exception 'Invalid screener period';end if;
 return jsonb_build_object('days',p_days,'screened',(select count(*) from screener_screenings where days=p_days),'screened_24h',(select count(*) from screener_screenings where days=p_days and checked_at>now()-interval '24 hours'),
 'awaiting_audit',(select count(*) from screener_screenings s join screener_wallets w using(address) where s.days=p_days and s.eligible and (w.last_enriched_at is null or w.last_enriched_at<to_timestamp(s.sample_end_ms/1000.0)-interval '24 hours')),
 'audited',(select count(*) from screener_metrics),'period_verified',(select count(*) from screener_tradfi_profiles p join screener_metrics m using(address) where p.days=p_days and m.verified and screener_evidence_ok() and (p.data->>'cash_complete')::boolean and (p.data->>'end_ms')::bigint=coalesce((m.detail->>'snapshot_start_ms')::bigint,(m.detail->>'computed_ms')::bigint)),'screens_hour',(select count(*) from screener_stage_events where stage='screen' and outcome='completed' and finished_at>now()-interval '1 hour'),
 'audits_hour',(select count(*) from screener_stage_events where stage='audit' and outcome='completed' and finished_at>now()-interval '1 hour'),
 'cost_upgrades_hour',(select count(*) from screener_stage_events where stage='costs' and outcome='completed' and finished_at>now()-interval '1 hour'),
 'screen_errors_hour',(select count(*) from screener_stage_events where stage='screen' and outcome='failed' and finished_at>now()-interval '1 hour'),
 'cached_screens_hour',(select count(*) from screener_stage_events where stage='screen' and outcome='completed' and source='cached audit' and finished_at>now()-interval '1 hour'),
 'run',(select to_jsonb(r) from screener_screen_runs r where days=p_days order by id desc limit 1),
 'funding_pending',(select count(*) from screener_tradfi_profiles where days=p_days and(data->>'has_tradfi')::boolean and not(data->>'funding_complete')::boolean),
 'screen_state',(select jsonb_build_object('value',value,'updated_at',updated_at) from screener_state where key='screening'));
end$$;
create function screener_first_pass(p_days integer default 90,p_search text default '',p_page integer default 0) returns jsonb language plpgsql security definer set search_path=public as $$
declare result jsonb;begin
 if auth.uid() is null or auth.jwt()->>'email' is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if p_days not in(30,90,180,365) or length(p_search)>42 or p_page not between 0 and 100000 then raise exception 'Invalid first-pass filters';end if;
 with filtered as(select s.*,w.last_enriched_at,w.last_error,w.analysis_in_progress from screener_screenings s join screener_wallets w using(address) where s.days=p_days and s.has_tradfi and position(lower(p_search) in s.address)>0),page as(
 select data||jsonb_build_object('address',address,'checked_at',checked_at,'source',source,'last_enriched_at',last_enriched_at,'audit_in_progress',analysis_in_progress,'last_error',last_error) as row from filtered order by eligible desc,coalesce((data->>'positive_week_rate')::numeric,0) desc,(data->>'observed_pnl')::numeric desc nulls last,address limit 50 offset p_page*50)
 select jsonb_build_object('total',(select count(*) from filtered),'rows',coalesce((select jsonb_agg(row) from page),'[]')) into result;
 return result;
end$$;
revoke all on function set_screener_period(integer),screener_pipeline_status(integer),screener_first_pass(integer,text,integer) from public,anon,service_role;
grant execute on function set_screener_period(integer),screener_pipeline_status(integer),screener_first_pass(integer,text,integer) to authenticated;
notify pgrst,'reload schema';
