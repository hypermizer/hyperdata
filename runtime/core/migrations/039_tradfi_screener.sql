-- TradFi cash performance is separate from legacy whole-wallet accounting.
alter table screener_wallets add column fills_from_ms bigint,add column funding_start_ms bigint,add column last_funding_ms bigint not null default 0,add column funding_end_ms bigint,add column funding_complete boolean not null default false;
alter table screener_wallets add column seen_on_tradfi boolean not null default false,add column observed_tradfi_trades bigint not null default 0;
create table screener_tradfi_profiles(address text not null references screener_wallets(address),days integer not null check(days in(30,90,180,365)),computed_at timestamptz not null default now(),data jsonb not null,primary key(address,days));
alter table screener_tradfi_profiles enable row level security;
revoke all on screener_tradfi_profiles from public,anon,authenticated,service_role;
grant select,insert,update,delete on screener_tradfi_profiles to "hyperdata-screener";
create policy researcher on screener_tradfi_profiles to "hyperdata-screener" using(true) with check(true);

create function screener_tradfi_results(p_filters jsonb default '{}',p_sort text default 'return_on_cash',p_ascending boolean default false,p_page integer default 0) returns jsonb language plpgsql security definer set search_path=public as $$
declare days integer:=coalesce((p_filters->>'days')::integer,90);scope text:=coalesce(p_filters->>'scope','all');search text:=lower(coalesce(p_filters->>'search',''));
 mintr integer:=coalesce((p_filters->>'min_trades')::integer,30);minw integer:=coalesce((p_filters->>'min_weeks')::integer,6);
 minrate numeric:=coalesce((p_filters->>'min_positive_weeks')::numeric,0.75);maxshare numeric:=coalesce((p_filters->>'max_biggest_share')::numeric,0.5);
 mincash numeric:=coalesce((p_filters->>'min_deposits')::numeric,100);minprofit numeric:=coalesce((p_filters->>'min_profit')::numeric,0);
 q text;result jsonb;
begin
 if auth.uid() is null or auth.jwt()->>'email' is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if days not in(30,90,180,365) or scope not in('all','candidates','established','emerging','needs_review','not_qualified') or length(search)>42 or p_page not between 0 and 100000 or mintr not between 1 and 1000000 or minw not between 1 and 52 or minrate not between 0 and 1 or maxshare not between 0 and 1 or mincash not between 0 and 1000000000000 or minprofit not between 0 and 1000000000000 or p_sort not in('return_on_cash','net_pnl','gross_deposits','positive_week_rate','profit_factor','closed_trades','realized_drawdown','recent_pnl','computed_at') then raise exception 'Invalid TradFi filters';end if;
 q:=format($q$with base as(select p.address,p.computed_at,p.data,m.flags,w.last_error as refresh_error,
   p.data || jsonb_build_object('account_verified',m.verified and screener_evidence_ok(),'evidence_ok',screener_evidence_ok(),'refresh_error',w.last_error,'stale',m.computed_at<now()-interval '48 hours','flags',m.flags) as public_data,
   x.* from screener_tradfi_profiles p join screener_metrics m using(address) join screener_wallets w using(address)
   cross join lateral jsonb_to_record(p.data) as x(has_tradfi boolean,net_pnl double precision,return_on_cash double precision,gross_deposits double precision,positive_week_rate double precision,profit_factor double precision,closed_trades integer,active_weeks integer,biggest_win_share double precision,profit_without_biggest double precision,recent_pnl double precision,realized_drawdown double precision,open_losses double precision,cash_complete boolean,trade_history_complete boolean,is_market_maker boolean)
   where p.days=$1 and x.has_tradfi and position($2 in p.address)>0), classified as(select b.*,
   case when not coalesce((public_data->>'account_verified')::boolean,false) or not coalesce(cash_complete,false) or gross_deposits is null or gross_deposits<=0 or open_losses is null or (public_data->>'stale')::boolean then 'needs_review'
   when is_market_maker or net_pnl<=$9 or gross_deposits<$8 or coalesce(recent_pnl,0)<=0 or abs(open_losses)>net_pnl*0.5 or (active_weeks>=$4 and coalesce(positive_week_rate,0)<$5) or (closed_trades>=$3 and (coalesce(profit_without_biggest,0)<=0 or coalesce(biggest_win_share,1)>$7)) then 'not_qualified'
   when closed_trades>=$3 and active_weeks>=$4 and positive_week_rate>=$5 and trade_history_complete and profit_without_biggest>0 and biggest_win_share<=$7 then 'established'
   else 'emerging' end as tier
   from base b), filtered as(select * from classified where $6='all' or tier=$6 or ($6='candidates' and tier in('established','emerging'))), page as(
   select (public_data-'trades'-'weeks'-'coins'-'positions'-'trend') || jsonb_build_object('address',address,'computed_at',computed_at,'tier',tier,'sparkline',coalesce((select jsonb_agg(point order by ord) from jsonb_array_elements(data->'trend') with ordinality a(point,ord) where ord%%greatest(1,jsonb_array_length(data->'trend')/24)=0 or ord=jsonb_array_length(data->'trend')),'[]'::jsonb)) as row
   from filtered order by case tier when 'established' then 0 when 'emerging' then 1 when 'needs_review' then 2 else 3 end,%I %s nulls last,address limit 50 offset $10)
 select jsonb_build_object('total',(select count(*) from filtered),'rows',coalesce((select jsonb_agg(row) from page),'[]'::jsonb),'counts',jsonb_build_object('established',(select count(*) from classified where tier='established'),'emerging',(select count(*) from classified where tier='emerging'),'needs_review',(select count(*) from classified where tier='needs_review'),'not_qualified',(select count(*) from classified where tier='not_qualified')),'profiled',(select count(*) from screener_tradfi_profiles where days=$1),'pending',(select count(*) from screener_metrics m where not exists(select 1 from screener_tradfi_profiles p where p.address=m.address and p.days=$1))) $q$,p_sort,case when p_ascending then 'asc' else 'desc' end);
 execute q into result using days,search,mintr,minw,minrate,scope,maxshare,mincash,minprofit,p_page*50;
 return result;
end$$;

create function screener_tradfi_detail(p_address text,p_days integer default 90) returns jsonb language plpgsql security definer set search_path=public as $$
declare result jsonb;
begin
 if auth.uid() is null or auth.jwt()->>'email' is distinct from 'jasonblick@zohomail.com' then raise exception 'Owner only';end if;
 if p_days not in(30,90,180,365) or lower(p_address)!~'^0x[0-9a-f]{40}$' then raise exception 'Invalid TradFi wallet';end if;
 select jsonb_build_object('address',p.address,'computed_at',p.computed_at,'profile',p.data || jsonb_build_object('account_verified',m.verified and screener_evidence_ok(),'evidence_ok',screener_evidence_ok(),'stale',m.computed_at<now()-interval '48 hours'),'flags',m.flags,'wallet',jsonb_build_object('last_error',w.last_error,'last_enriched_at',w.last_enriched_at),
 'ledger',(select coalesce(jsonb_agg(to_jsonb(l) order by time_ms desc),'[]') from(select time_ms,event_type,usdc_delta,is_external,classification from screener_ledger where address=p.address and is_external order by time_ms desc,event_key limit 100)l)) into result
 from screener_tradfi_profiles p join screener_metrics m using(address) join screener_wallets w using(address) where p.address=lower(p_address) and p.days=p_days;
 return result;
end$$;
revoke all on function screener_tradfi_results(jsonb,text,boolean,integer),screener_tradfi_detail(text,integer) from public,anon,service_role;
grant execute on function screener_tradfi_results(jsonb,text,boolean,integer),screener_tradfi_detail(text,integer) to authenticated;
notify pgrst,'reload schema';
