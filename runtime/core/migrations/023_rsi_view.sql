do $$begin if not exists(select 1 from pg_roles where rolname='rsi_collector') then create role rsi_collector nologin;end if;end $$;
grant rsi_collector to "hyperdata-rest";
grant usage on schema public to rsi_collector;
create table public.rsi_asset_cache(asset text primary key,readings jsonb not null default '[]',state jsonb not null default '{}',updated_at timestamptz not null default now());
create table public.rsi_yahoo_cache(symbol text not null,kind text not null,data jsonb not null,updated_at timestamptz not null default now(),primary key(symbol,kind));
create table public.rsi_collector_state(id boolean primary key default true check(id),heartbeat_at timestamptz,connected boolean not null default false,assets integer not null default 0,seeded integer not null default 0,last_error text);
alter table rsi_asset_cache enable row level security;
alter table rsi_yahoo_cache enable row level security;
alter table rsi_collector_state enable row level security;
revoke all on rsi_asset_cache,rsi_yahoo_cache,rsi_collector_state from public,anon,authenticated,service_role;
grant select,insert,update on rsi_asset_cache,rsi_yahoo_cache,rsi_collector_state to rsi_collector;
grant select(asset,readings,updated_at) on rsi_asset_cache to authenticated;
grant select on rsi_collector_state to authenticated;
create policy rsi_worker_assets on rsi_asset_cache for all to rsi_collector using(true) with check(true);
create policy rsi_worker_yahoo on rsi_yahoo_cache for all to rsi_collector using(true) with check(true);
create policy rsi_worker_state on rsi_collector_state for all to rsi_collector using(true) with check(true);
create policy rsi_owner_read on rsi_asset_cache for select to authenticated using(auth.jwt()->>'email'='jasonblick@zohomail.com');
create policy rsi_owner_state on rsi_collector_state for select to authenticated using(auth.jwt()->>'email'='jasonblick@zohomail.com');
create function public.asset_rsi_snapshot() returns jsonb language sql stable security invoker set search_path=public as $$
 select jsonb_build_object('asOf',clock_timestamp(),'collector',(select to_jsonb(s) from rsi_collector_state s where id),
 'rows',coalesce((select jsonb_agg(jsonb_build_object('asset',asset,'readings',readings,'updatedAt',updated_at)order by asset)from rsi_asset_cache),'[]'));
$$;
revoke all on function asset_rsi_snapshot() from public,anon,service_role;
grant execute on function asset_rsi_snapshot() to authenticated;
notify pgrst,'reload schema';
