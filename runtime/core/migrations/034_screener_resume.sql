-- Restarted workers resume unfinished wallets instead of aging them out for a day.
alter table screener_wallets add column analysis_in_progress boolean not null default false;

