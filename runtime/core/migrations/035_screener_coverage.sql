-- Bound status payloads and permit explicit inspection of unresolved accounts.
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
  (not $1 or (verified and computed_at>now()-interval '48 hours')) and (not $2 or active_30d) and (not $3 or not is_market_maker)
  and position($4 in m.address)>0
  and ($5='all' or (not has_vault_activity and coalesce((detail->>'quality_history_complete')::boolean,false)))
  and (pnl_all >= $6 or ($5='all' and $6=-1000000000000 and pnl_all is null))
  and (peak_net_deposits <= $7 or ropc >= $8 or ($5='all' and $7=1000000000000 and $8=-1000000 and peak_net_deposits is null))
  and (rogd >= $9 or ($5='all' and $9=-1000000 and rogd is null)) and closed_trades >= $10
  and ($10=0 or single_trade_conc <= $11)
  and ($5<>'hip3_tradfi_alpha' or tradfi_vol_share >= 0.25 or tradfi_realized_pnl >=25000)
 ), page as (select to_jsonb(f)-'detail' as row from filtered f order by %I %s nulls last,tradfi_realized_pnl desc nulls last,address limit 50 offset $12)
 select jsonb_build_object('total',(select count(*) from filtered),'rows',coalesce((select jsonb_agg(row) from page),'[]'),'page',$13,'page_size',50) $q$,p_sort,case when p_ascending then 'asc' else 'desc' end);
 execute q into result using verified_only,active_only,exclude_mm,a,preset,minp,maxc,minr,ming,mint,maxs,p_page*50,p_page;
 return result;
end$$;
notify pgrst,'reload schema';

create or replace function screener_status() returns jsonb language plpgsql security definer set search_path=public as $$begin
 if auth.uid() is null or (auth.jwt()->>'email') is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 return jsonb_build_object('discovered',(select count(*) from screener_wallets),'hip3_wallets',(select count(*) from screener_wallets where seen_on_hip3),
 'analyzed',(select count(*) from screener_metrics),'verified',(select count(*) from screener_metrics where verified),
 'pending_manual',(select count(*) from screener_wallets where refresh_requested_at is not null),
 'run',(select to_jsonb(r) from screener_runs r order by id desc limit 1),'state',(select coalesce(jsonb_object_agg(key,jsonb_build_object('value',value,'updated_at',updated_at)),'{}') from screener_state where key in ('markets','analysis','analysis_progress','discovery','discovery_started','discovery_gaps','leaderboard')));
end$$;
notify pgrst,'reload schema';
