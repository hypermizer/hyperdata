-- Public market research, private results. The worker has no owner/account secrets.
do $$begin
 if not exists(select 1 from pg_roles where rolname='hyperdata-screener') then create role "hyperdata-screener" login noinherit;end if;
end$$;
do $$begin execute format('grant connect on database %I to "hyperdata-screener"',current_database());end$$;
grant usage on schema public to "hyperdata-screener";
create table screener_markets(coin text primary key,dex_name text not null,active boolean not null,tradfi boolean not null,category text,collateral_token integer,raw jsonb not null,last_updated timestamptz not null default now());
create table screener_wallets(
 address text primary key check(address ~ '^0x[0-9a-f]{40}$'),first_seen timestamptz not null default now(),last_seen timestamptz not null default now(),
 seen_on_leaderboard boolean not null default false,seen_on_hip3 boolean not null default false,observed_trades bigint not null default 0,
 leaderboard_pnl double precision,leaderboard_roi double precision,last_ledger_ms bigint not null default 0,last_fill_ms bigint not null default 0,
 ledger_complete boolean not null default false,fills_backfilled boolean not null default false,fills_truncated boolean not null default false,last_enriched_at timestamptz,
 refresh_requested_at timestamptz,last_attempt_at timestamptz,last_error text,attempts integer not null default 0
);
create index screener_wallet_queue on screener_wallets(last_enriched_at nulls first,last_seen desc);
create table screener_ledger(
 address text not null references screener_wallets(address),event_key text not null,time_ms bigint not null,event_type text not null,
 usdc_delta numeric,is_external boolean not null,classification text not null,raw jsonb not null,primary key(address,event_key)
);
create index screener_ledger_time on screener_ledger(address,time_ms);
create table screener_fills(
 address text not null references screener_wallets(address),fill_key text not null,time_ms bigint not null,coin text not null,raw jsonb not null,
 primary key(address,fill_key)
);
create index screener_fill_time on screener_fills(address,time_ms);
create table screener_metrics(
 address text primary key references screener_wallets(address),computed_at timestamptz not null default now(),
 equity_total double precision,pnl_all double precision,peak_net_deposits double precision,gross_deposits double precision,
 ropc double precision,rogd double precision,pnl_30d double precision,ropc_30d double precision,
 hip3_vol_share double precision,hip3_realized_pnl double precision,tradfi_vol_share double precision,tradfi_realized_pnl double precision,
 closed_trades integer,win_rate double precision,profit_factor double precision,max_drawdown double precision,single_trade_conc double precision,
 is_market_maker boolean not null default false,has_vault_activity boolean not null default false,verified boolean not null default false,
 active_30d boolean not null default false,compounder boolean not null default false,tradfi_alpha boolean not null default false,
 flags jsonb not null default '[]',detail jsonb not null
);
create index screener_rank on screener_metrics(ropc desc nulls last);
create table screener_runs(id bigint generated always as identity primary key,started_at timestamptz not null default now(),finished_at timestamptz,state text not null default 'running',target integer not null,done integer not null default 0,failed integer not null default 0,last_error text);
create unique index screener_one_running on screener_runs((true)) where state='running';
create table screener_state(key text primary key,value jsonb not null,updated_at timestamptz not null default now());
create table screener_preferences(user_id uuid primary key default auth.uid() references auth.users(id),settings jsonb not null default '{}',updated_at timestamptz not null default now(),check(jsonb_typeof(settings)='object' and octet_length(settings::text)<16384));
create table screener_discovery_trades(coin text not null,time_ms bigint not null,tid text not null,primary key(coin,time_ms,tid));
revoke all on screener_markets,screener_wallets,screener_ledger,screener_fills,screener_metrics,screener_runs,screener_state,screener_preferences,screener_discovery_trades from public,anon,authenticated,service_role;
grant select,insert,update,delete on screener_markets,screener_wallets,screener_ledger,screener_fills,screener_metrics,screener_runs,screener_state,screener_discovery_trades to "hyperdata-screener";
grant usage,select on sequence screener_runs_id_seq to "hyperdata-screener";
grant select on screener_metrics,screener_runs,screener_state to authenticated;
grant select,insert,update on screener_preferences to authenticated;
do $$declare t text;begin
 foreach t in array array['screener_metrics','screener_runs','screener_state','screener_preferences'] loop
  execute format('alter table %I enable row level security',t);
  execute format('create policy research_worker on %I to "hyperdata-screener" using(true) with check(true)',t);
  execute format('create policy research_owner_read on %I for select to authenticated using(auth.jwt()->>''email''=''jasonblick@zohomail.com''%s)',t,case when t='screener_preferences' then ' and user_id=auth.uid()' else '' end);
 end loop;
end$$;
create policy screener_preferences_write on screener_preferences for all to authenticated using(user_id=auth.uid() and auth.jwt()->>'email'='jasonblick@zohomail.com') with check(user_id=auth.uid() and auth.jwt()->>'email'='jasonblick@zohomail.com');
create function request_screener_wallet(p_address text) returns text language plpgsql security definer set search_path=public as $$
declare a text:=lower(trim(p_address));begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if a !~ '^0x[0-9a-f]{40}$' or a='0x0000000000000000000000000000000000000000' then raise exception 'Invalid wallet address';end if;
 perform pg_advisory_xact_lock(71673301);
 if (select count(*) from screener_wallets where refresh_requested_at is not null)>100 then raise exception 'Wallet refresh queue full';end if;
 insert into screener_wallets(address,refresh_requested_at) values(a,now()) on conflict(address) do update set refresh_requested_at=case when screener_wallets.last_enriched_at>now()-interval '10 minutes' then null else coalesce(screener_wallets.refresh_requested_at,now()) end;
 return a;
end$$;
create function screener_wallet_detail(p_address text) returns jsonb language plpgsql security definer set search_path=public as $$
declare a text:=lower(trim(p_address)); result jsonb;begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 select jsonb_build_object('wallet',to_jsonb(w),'metrics',(select to_jsonb(m) from screener_metrics m where m.address=a),
  'ledger',(select coalesce(jsonb_agg(to_jsonb(l) order by time_ms desc),'[]') from (select time_ms,event_type,usdc_delta,is_external,classification,raw from screener_ledger where address=a order by time_ms desc,event_key limit 200)l),
  'ledger_events',(select count(*) from screener_ledger where address=a)) into result from screener_wallets w where w.address=a;
 return result;
end$$;
create function screener_status() returns jsonb language plpgsql security definer set search_path=public as $$begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 return jsonb_build_object('discovered',(select count(*) from screener_wallets),'hip3_wallets',(select count(*) from screener_wallets where seen_on_hip3),
 'analyzed',(select count(*) from screener_metrics),'verified',(select count(*) from screener_metrics where verified),
 'pending_manual',(select count(*) from screener_wallets where refresh_requested_at is not null),
 'run',(select to_jsonb(r) from screener_runs r order by id desc limit 1),'state',(select coalesce(jsonb_object_agg(key,jsonb_build_object('value',value,'updated_at',updated_at)),'{}') from screener_state));
end$$;
revoke all on function request_screener_wallet(text),screener_wallet_detail(text),screener_status() from public,anon,service_role;
grant execute on function request_screener_wallet(text),screener_wallet_detail(text),screener_status() to authenticated;
notify pgrst,'reload schema';

create function screener_results(p_filters jsonb default '{}',p_sort text default 'ropc',p_ascending boolean default false,p_page integer default 0) returns jsonb
language plpgsql security definer set search_path=public as $$
declare preset text:=coalesce(p_filters->>'preset','hip3_tradfi_alpha');q text;result jsonb;
 minp numeric:=coalesce((p_filters->>'min_pnl')::numeric,50000);maxc numeric:=coalesce((p_filters->>'max_peak')::numeric,25000);
 minr numeric:=coalesce((p_filters->>'min_ropc')::numeric,3);ming numeric:=coalesce((p_filters->>'min_rogd')::numeric,1.5);
 mint integer:=coalesce((p_filters->>'min_trades')::integer,30);maxs numeric:=coalesce((p_filters->>'max_concentration')::numeric,0.6);
 verified_only boolean:=coalesce((p_filters->>'verified_only')::boolean,true);active_only boolean:=coalesce((p_filters->>'active_only')::boolean,true);
 exclude_mm boolean:=coalesce((p_filters->>'exclude_mm')::boolean,true);a text:=lower(coalesce(p_filters->>'search',''));
begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if preset not in ('compounders_all','hip3_tradfi_alpha','all') or p_sort not in ('ropc','rogd','pnl_all','pnl_30d','peak_net_deposits','gross_deposits','equity_total','hip3_vol_share','tradfi_vol_share','tradfi_realized_pnl','closed_trades','win_rate','profit_factor','max_drawdown','single_trade_conc','computed_at') or p_page not between 0 and 100000 or minp not between -1000000000000 and 1000000000000 or maxc not between 0 and 1000000000000 or minr not between -1000000 and 1000000 or ming not between -1000000 and 1000000 or mint not between 0 and 10000000 or maxs not between 0 and 1000000 or length(a)>42 then raise exception 'Invalid screener filters';end if;
 q:=format($q$with filtered as (select * from screener_metrics m where
  (not $1 or (verified and computed_at>now()-interval '48 hours')) and (not $2 or active_30d) and (not $3 or not is_market_maker)
  and position($4 in address)>0
  and ($5='all' or (not has_vault_activity and coalesce((detail->>'quality_history_complete')::boolean,false)))
  and pnl_all >= $6 and (peak_net_deposits <= $7 or ropc >= $8) and rogd >= $9 and closed_trades >= $10
  and ($10=0 or single_trade_conc <= $11)
  and ($5<>'hip3_tradfi_alpha' or tradfi_vol_share >= 0.25 or tradfi_realized_pnl >=25000)
 ), page as (select to_jsonb(f)-'detail' as row from filtered f order by %I %s nulls last,tradfi_realized_pnl desc nulls last,address limit 50 offset $12)
 select jsonb_build_object('total',(select count(*) from filtered),'rows',coalesce((select jsonb_agg(row) from page),'[]'),'page',$13,'page_size',50) $q$,p_sort,case when p_ascending then 'asc' else 'desc' end);
 execute q into result using verified_only,active_only,exclude_mm,a,preset,minp,maxc,minr,ming,mint,maxs,p_page*50,p_page;
 return result;
end$$;
revoke all on function screener_results(jsonb,text,boolean,integer) from public,anon,service_role;
grant execute on function screener_results(jsonb,text,boolean,integer) to authenticated;
notify pgrst,'reload schema';
