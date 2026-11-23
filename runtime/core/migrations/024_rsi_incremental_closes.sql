create table public.rsi_candle_closes(asset text not null,time_ms bigint not null,close numeric not null check(close>0),primary key(asset,time_ms));
alter table rsi_candle_closes enable row level security;
revoke all on rsi_candle_closes from public,anon,authenticated,service_role;
grant select,insert,update,delete on rsi_candle_closes to rsi_collector;
create policy rsi_worker_closes on rsi_candle_closes for all to rsi_collector using(true) with check(true);
create index rsi_candle_closes_time on rsi_candle_closes(time_ms);
alter table rsi_asset_cache add check(jsonb_typeof(readings)='array' and jsonb_typeof(state)='object' and octet_length(state::text)<=4000000);
