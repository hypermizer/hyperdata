-- The append-only public evidence has a daily backup; owner data/results retain 15-minute backups.
create table screener_evidence_epoch(singleton boolean primary key default true check(singleton),token uuid not null,changed_at timestamptz not null default now());
revoke all on screener_evidence_epoch from public,anon,authenticated,service_role;
grant select,insert,update on screener_evidence_epoch to "hyperdata-screener";
insert into screener_evidence_epoch(token) values(gen_random_uuid());
insert into screener_state(key,value) select 'evidence_epoch',jsonb_build_object('token',token) from screener_evidence_epoch;

create function screener_evidence_ok() returns boolean language sql stable security definer set search_path=public as $$
 select coalesce((select e.token::text=s.value->>'token' from screener_evidence_epoch e join screener_state s on s.key='evidence_epoch' where e.singleton),false)
$$;
revoke all on function screener_evidence_ok() from public,anon,service_role;
grant execute on function screener_evidence_ok() to authenticated,"hyperdata-screener";

create or replace function screener_results(p_filters jsonb default '{}',p_sort text default 'ropc',p_ascending boolean default false,p_page integer default 0) returns jsonb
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
 q:=format($q$with filtered as (select m.*,w.last_error as refresh_error,w.analysis_in_progress from screener_metrics m join screener_wallets w on w.address=m.address where
  (not $1 or (verified and screener_evidence_ok() and computed_at>now()-interval '48 hours')) and (not $2 or active_30d) and (not $3 or not is_market_maker)
  and position($4 in m.address)>0
  and ($5='all' or (not has_vault_activity and not (flags ? 'micro_account') and coalesce((detail->>'quality_history_complete')::boolean,false)))
  and (pnl_all >= $6 or ($5='all' and $6=-1000000000000 and pnl_all is null))
  and (peak_net_deposits <= $7 or ropc >= $8 or ($5='all' and $7=1000000000000 and $8=-1000000 and peak_net_deposits is null))
  and (rogd >= $9 or ($5='all' and $9=-1000000 and rogd is null)) and closed_trades >= $10
  and ($10=0 or single_trade_conc <= $11)
  and ($5<>'hip3_tradfi_alpha' or tradfi_vol_share >= 0.25 or tradfi_realized_pnl >=25000)
 ), page as (select (to_jsonb(f)-'detail') || jsonb_build_object('verified',f.verified and screener_evidence_ok(),'flags',f.flags || case when screener_evidence_ok() then '[]'::jsonb else '["evidence_restore_pending"]'::jsonb end) as row from filtered f order by %I %s nulls last,tradfi_realized_pnl desc nulls last,address limit 50 offset $12)
 select jsonb_build_object('total',(select count(*) from filtered),'rows',coalesce((select jsonb_agg(row) from page),'[]'),'page',$13,'page_size',50) $q$,p_sort,case when p_ascending then 'asc' else 'desc' end);
 execute q into result using verified_only,active_only,exclude_mm,a,preset,minp,maxc,minr,ming,mint,maxs,p_page*50,p_page;
 return result;
end$$;
notify pgrst,'reload schema';

create or replace function screener_status() returns jsonb language plpgsql security definer set search_path=public as $$begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 return jsonb_build_object('evidence_consistent',screener_evidence_ok(),'discovered',(select count(*) from screener_wallets),'hip3_wallets',(select count(*) from screener_wallets where seen_on_hip3),
 'analyzed',(select count(*) from screener_metrics),'verified',(select count(*) from screener_metrics where verified and screener_evidence_ok()),
 'pending_manual',(select count(*) from screener_wallets where refresh_requested_at is not null),
 'run',(select to_jsonb(r) from screener_runs r order by id desc limit 1),'state',(select coalesce(jsonb_object_agg(key,jsonb_build_object('value',value,'updated_at',updated_at)),'{}') from screener_state where key in ('markets','analysis','analysis_progress','discovery','discovery_started','discovery_gaps','leaderboard','evidence_recovery')));
end$$;

create or replace function screener_wallet_detail(p_address text) returns jsonb language plpgsql security definer set search_path=public as $$
declare a text:=lower(trim(p_address)); result jsonb;begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 select jsonb_build_object('wallet',to_jsonb(w),'metrics',(select to_jsonb(m) || jsonb_build_object('verified',m.verified and screener_evidence_ok(),'flags',m.flags || case when screener_evidence_ok() then '[]'::jsonb else '["evidence_restore_pending"]'::jsonb end) from screener_metrics m where m.address=a),
  'ledger',(select coalesce(jsonb_agg(to_jsonb(l) order by time_ms desc),'[]') from (select time_ms,event_type,usdc_delta,is_external,classification,raw from screener_ledger where address=a order by time_ms desc,event_key limit 200)l),
  'ledger_events',(select count(*) from screener_ledger where address=a)) into result from screener_wallets w where w.address=a;
 return result;
end$$;

create or replace function request_screener_wallet(p_address text) returns text language plpgsql security definer set search_path=public as $$
declare a text:=lower(trim(p_address));begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if a !~ '^0x[0-9a-f]{40}$' or a='0x0000000000000000000000000000000000000000' then raise exception 'Invalid wallet address';end if;
 perform pg_advisory_xact_lock(71673301);
 if (select count(*) from screener_wallets where refresh_requested_at is not null)>=100 and not exists(select 1 from screener_wallets where address=a) then raise exception 'Wallet refresh queue full';end if;
 insert into screener_wallets(address,refresh_requested_at) values(a,now()-interval '1 minute') on conflict(address) do update set refresh_requested_at=case when screener_wallets.last_enriched_at>now()-interval '10 minutes' then null else least(coalesce(screener_wallets.refresh_requested_at,now()),now()-interval '1 minute') end;
 return a;
end$$;
notify pgrst,'reload schema';
