begin;
insert into mark_history_assets(asset,dex,active) values('TEST:INDEPENDENT_MARK','TEST',true);
do $$
declare stamp bigint;counted integer;point jsonb;
begin
 stamp:=floor(extract(epoch from now()-interval '6 hours 15 seconds')*1000)::bigint;
 counted:=import_cryptohftdata_mark_observations('TEST:INDEPENDENT_MARK',jsonb_build_array(jsonb_build_object('time',stamp,'price','352.420001')));
 if counted<>1 then raise exception 'Missing independent import';end if;
 if (select source from mark_price_samples where asset='TEST:INDEPENDENT_MARK')<>'cryptohftdata_mark' then raise exception 'Provider provenance lost';end if;
 if import_cryptohftdata_mark_observations('TEST:INDEPENDENT_MARK',jsonb_build_array(jsonb_build_object('time',stamp,'price','1')))<>0 then raise exception 'Existing mark overwritten';end if;
 insert into mark_reference_coverage(asset,horizon,checked_at,reference_at,price,source)
 values('TEST:INDEPENDENT_MARK',360,now(),to_timestamp(stamp/1000.0),352.420001,'cryptohftdata_mark');
 select r->'mark_history'->0 into point from jsonb_array_elements(asset_mark_reference_snapshot()->'rows')r where r->>'asset'='TEST:INDEPENDENT_MARK';
 if point->>'source'<>'hyperliquid_mark' or point->>'provider'<>'cryptohftdata' then raise exception 'Incompatible or unattributed snapshot';end if;
 if (point->>'price')::numeric<>352.420001 then raise exception 'Price precision lost';end if;
 if has_function_privilege('authenticated','import_cryptohftdata_mark_observations(text,jsonb)','execute') then raise exception 'Browser gained import authority';end if;
 if has_function_privilege('history_archive','import_cryptohftdata_mark_observations(text,jsonb)','execute') then raise exception 'Existing archive worker gained new authority';end if;
 begin
  perform import_cryptohftdata_mark_observations('TEST:INDEPENDENT_MARK',jsonb_build_array(jsonb_build_object('time',floor(extract(epoch from now()+interval '1 hour')*1000),'price','10')));
  raise exception 'Future sample accepted' using errcode='P9999';
 exception when sqlstate 'P0001' then null;
 end;
end$$;
rollback;
