-- On-demand research only. This role cannot read accounts, credentials or orders.
do $$begin
 if not exists(select 1 from pg_roles where rolname='hyperdata-scan') then
  create role "hyperdata-scan" login noinherit;
 end if;
end$$;
do $$begin execute format('grant connect on database %I to "hyperdata-scan"',current_database());end$$;
grant usage on schema public to "hyperdata-scan";
grant select on mark_history_assets to "hyperdata-scan";
create policy scanner_catalog on mark_history_assets for select to "hyperdata-scan" using(true);

create table pair_scan_runs(
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id),
 created_at timestamptz not null default now(),
 as_of timestamptz not null default date_trunc('hour',now()),
 started_at timestamptz, finished_at timestamptz,
 state text not null default 'queued' check(state in ('queued','running','completed','failed','cancelled')),
 config jsonb not null, universe jsonb not null,
 progress jsonb not null default '{}', summary jsonb not null default '{}',
 cancel_requested boolean not null default false,
 heartbeat_at timestamptz, lease_id uuid, lease_until timestamptz,
 last_error text, engine_version text not null default '1'
);
create unique index pair_scan_one_active on pair_scan_runs(user_id) where state in ('queued','running');
create table pair_scan_candles(
 asset text not null, open_ms bigint not null, close_ms bigint not null,
 o double precision not null, h double precision not null, l double precision not null,
 c double precision not null check(c>0 and c<'Infinity'::float8),
 volume double precision not null, trades bigint not null check(trades>0),
 fetched_at timestamptz not null default now(),
 primary key(asset,open_ms), check(close_ms=open_ms+3599999),
 check(o>0 and l>0 and h>=greatest(o,c) and l<=least(o,c) and h<'Infinity'::float8)
);
create table pair_scan_inputs(
 run_id uuid not null references pair_scan_runs(id) on delete cascade,
 asset text not null, data jsonb not null, sha256 text not null,
 coverage jsonb not null, created_at timestamptz not null default now(),
 primary key(run_id,asset)
);
create table pair_scan_results(
 run_id uuid not null references pair_scan_runs(id) on delete cascade,
 asset_a text not null, asset_b text not null,
 classification text not null, status text not null,
 score double precision, metrics jsonb not null, detail jsonb,
 primary key(run_id,asset_a,asset_b), check(asset_a<asset_b)
);
create index pair_scan_ranking on pair_scan_results(run_id,score desc nulls last);
create table pair_scan_cache_state(
 asset text primary key, start_ms bigint, end_ms bigint,
 checked_at timestamptz not null default now(), last_error text
);
create table pair_scan_evidence(
 run_id uuid not null references pair_scan_runs(id) on delete cascade,
 asset text not null, kind text not null, data jsonb not null,
 sha256 text not null, fetched_at timestamptz not null default now(),
 primary key(run_id,asset,kind)
);
revoke all on pair_scan_runs,pair_scan_candles,pair_scan_inputs,pair_scan_results,pair_scan_cache_state,pair_scan_evidence from public,anon,authenticated,service_role;
grant select,insert,update,delete on pair_scan_runs,pair_scan_candles,pair_scan_inputs,pair_scan_results,pair_scan_cache_state,pair_scan_evidence to "hyperdata-scan";
grant select on pair_scan_runs,pair_scan_results to authenticated;
alter table pair_scan_runs enable row level security;
alter table pair_scan_results enable row level security;
create policy scanner_runs on pair_scan_runs to "hyperdata-scan" using(true) with check(true);
create policy scanner_results on pair_scan_results to "hyperdata-scan" using(true) with check(true);
create policy owner_scan_runs on pair_scan_runs for select to authenticated using(user_id=auth.uid() and auth.jwt()->>'email'='jasonblick@zohomail.com');
create policy owner_scan_results on pair_scan_results for select to authenticated using(exists(select 1 from pair_scan_runs r where r.id=run_id and r.user_id=auth.uid() and auth.jwt()->>'email'='jasonblick@zohomail.com'));

create function start_pair_scan(p_config jsonb default '{}') returns uuid
language plpgsql security definer set search_path=public as $$
declare cfg jsonb; assets jsonb; result uuid; days integer; fee numeric; slip numeric; cov numeric; vol numeric; shortlist integer;
begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if jsonb_typeof(p_config)<>'object' or octet_length(p_config::text)>16384 then raise exception 'Invalid scan configuration';end if;
 if exists(select 1 from jsonb_object_keys(p_config)k where k not in ('days','fee_bps','slippage_bps','min_coverage','min_volume','research_limit','assets')) then raise exception 'Unknown scan option';end if;
 days:=coalesce((p_config->>'days')::integer,180);
 fee:=coalesce((p_config->>'fee_bps')::numeric,4);
 slip:=coalesce((p_config->>'slippage_bps')::numeric,5);
 cov:=coalesce((p_config->>'min_coverage')::numeric,0.90);
 vol:=coalesce((p_config->>'min_volume')::numeric,100000);
 shortlist:=coalesce((p_config->>'research_limit')::integer,100);
 if days not between 30 and 365 or fee not between 0 and 100 or slip not between 0 and 500 or cov not between 0.5 and 1 or vol not between 0 and 10000000000 or shortlist not between 1 and 200 then raise exception 'Scan option out of range';end if;
 if p_config?'assets' then
  if jsonb_typeof(p_config->'assets')<>'array' or jsonb_array_length(p_config->'assets') not between 2 and 500 then raise exception 'Choose 2–500 active assets';end if;
  if exists(select 1 from jsonb_array_elements_text(p_config->'assets')v where not exists(select 1 from mark_history_assets a where a.asset=v and a.active)) then raise exception 'Unknown or inactive asset';end if;
 end if;
 select jsonb_agg(asset order by asset) into assets from mark_history_assets where active and (not(p_config?'assets') or p_config->'assets'?asset);
 if coalesce(jsonb_array_length(assets),0)<2 then raise exception 'Not enough active assets';end if;
 cfg:=jsonb_build_object('days',days,'fee_bps',fee,'slippage_bps',slip,'min_coverage',cov,'min_volume',vol,'research_limit',shortlist,'interval','1h','funding','historical_when_available','scope',case when p_config?'assets' then 'custom' else 'all_active' end);
 perform pg_advisory_xact_lock(71673292);
 select id into result from pair_scan_runs where user_id=auth.uid() and state in ('queued','running');
 if result is not null then return result;end if;
 insert into pair_scan_runs(user_id,config,universe) values(auth.uid(),cfg,assets) returning id into result;
 return result;
end $$;
create function cancel_pair_scan(p_run uuid) returns boolean
language plpgsql security definer set search_path=public as $$
begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 update pair_scan_runs set cancel_requested=true,state=case when state='queued' then 'cancelled' else state end,finished_at=case when state='queued' then now() else finished_at end where id=p_run and user_id=auth.uid() and state in ('queued','running');
 return found;
end $$;
revoke all on function start_pair_scan(jsonb),cancel_pair_scan(uuid) from public,anon,service_role;
grant execute on function start_pair_scan(jsonb),cancel_pair_scan(uuid) to authenticated;
notify pgrst,'reload schema';
