begin;
-- Only the retired market-wide map cache; account/risk data lives separately.
drop table if exists liquidation_snapshots;
drop table if exists liquidation_requests;
drop table if exists liquidation_fetch_log;
drop table if exists liquidation_provider_state;
do $$
begin
 if exists(select 1 from pg_roles where rolname='hyperdata-liquidity') then
  execute format('revoke all on database %I from "hyperdata-liquidity"',current_database());
  revoke all on schema public from "hyperdata-liquidity";
  drop role "hyperdata-liquidity";
 end if;
end $$;
insert into runtime_migrations(version) values(4) on conflict do nothing;
commit;
