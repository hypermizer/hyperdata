begin;
select no_plan();
select sync_mark_history_assets('[{"asset":"AVAIL_GAP","dex":"io"},{"asset":"AVAIL_OTHER","dex":""}]');
select merge_mark_observations('AVAIL_GAP',(select jsonb_agg(jsonb_build_object('time',extract(epoch from now()-make_interval(mins=>h)-interval '15 seconds')*1000,'price','53.8'))from unnest(array[5,10,30,60,360,1440])h),'hyperliquid_mark');
select merge_mark_observations('AVAIL_OTHER',(select jsonb_agg(jsonb_build_object('time',extract(epoch from now()-make_interval(mins=>h)-interval '15 seconds')*1000,'price','50'))from unnest(array[5,10,30,60,360,1440,10080])h),'0xarchive_mark');
select refresh_mark_reference_coverage();
select is((mark_reference_health()->>'recovering')::integer,1,'unknown historical gaps remain a recovery problem');
select is((mark_reference_health()->>'unavailable')::integer,0,'missing data alone cannot prove archive unavailability');

update mark_archive_jobs set state='running',lease_token='00000000-0000-0000-0000-000000000021' where asset='AVAIL_GAP' and band=10080;
select ok(finish_mark_archive_page('AVAIL_GAP',10080,'00000000-0000-0000-0000-000000000021',jsonb_build_array(jsonb_build_object('time',extract(epoch from now()-interval '7 days'+interval '5 minutes')*1000,'price','52')),'next',null,0,null),'first archive page is accepted');
update mark_archive_jobs set state='running',lease_token='00000000-0000-0000-0000-000000000021' where asset='AVAIL_GAP' and band=10080;
select ok(finish_mark_archive_page('AVAIL_GAP',10080,'00000000-0000-0000-0000-000000000021','[]',null,null,3600,null),'empty final page is accepted');
select is((mark_reference_health()->>'unavailable')::integer,1,'completed pagination proves the empty prefix before a new market begins');
select is((select empty_end_ms=first_point_ms-1 from mark_archive_jobs where asset='AVAIL_GAP' and band=10080),true,'empty-prefix proof stops strictly before the first real observation');
select is((select points_received::integer from mark_archive_jobs where asset='AVAIL_GAP' and band=10080),1,'real observations remain counted across pagination');

update mark_archive_jobs set state='running',points_received=0,first_point_ms=null,lease_token='00000000-0000-0000-0000-000000000021' where asset='AVAIL_GAP' and band=10080;
select ok(finish_mark_archive_page('AVAIL_GAP',10080,'00000000-0000-0000-0000-000000000021','[]',null,'Archive price request 503',60,null),'provider failure is recorded');
select is((mark_reference_health()->>'unavailable')::integer,0,'a provider error cannot excuse a missing reference');

update mark_archive_jobs set state='running',lease_token='00000000-0000-0000-0000-000000000021' where asset='AVAIL_GAP' and band=10080;
select ok(finish_mark_archive_page('AVAIL_GAP',10080,'00000000-0000-0000-0000-000000000021','[]',null,null,0,null),'a fully empty successful range is recorded');
select is((mark_reference_health()->>'unavailable')::integer,1,'recent verified absent history is distinguished from recovery failures');
select is((mark_reference_health()->>'missing')::integer,1,'unavailable history remains missing in coverage totals');
select is((mark_reference_health()->>'ready')::integer,13,'no reference or return was synthesized');
select ok((select retry_at>=now()+interval '1 minute' and retry_at<now()+interval '15 minutes' from mark_archive_jobs where asset='AVAIL_GAP' and band=10080),'empty archive ranges retry before their verified window expires');
select is((select r->'missing_references'->0->>'status' from jsonb_array_elements(asset_mark_reference_snapshot()->'rows')r where r->>'asset'='AVAIL_GAP'),'unavailable','browser snapshot explains the affected horizon');
select ok(not has_column_privilege('authenticated','mark_archive_jobs','lease_token','SELECT'),'browser has no access to recovery lease tokens');

update mark_archive_jobs set empty_checked_at=now()-interval '3 hours' where asset='AVAIL_GAP' and band=10080;
select is((mark_reference_health()->>'unavailable')::integer,0,'stalled recovery cannot indefinitely excuse missing history');
update mark_archive_jobs set empty_checked_at=now(),empty_start_ms=extract(epoch from now()-interval '7 days'+interval '3 minutes')*1000 where asset='AVAIL_GAP' and band=10080;
select is((mark_reference_health()->>'unavailable')::integer,0,'an empty range outside the required timestamp cannot excuse a gap');
update mark_archive_jobs set empty_start_ms=extract(epoch from now()-interval '7 days 2 minutes')*1000 where asset='AVAIL_GAP' and band=10080;
select is((mark_reference_health()->>'unavailable')::integer,1,'the proof covers the full permitted reference interval');
update mark_archive_jobs set retry_at=now()-interval '1 second',state='complete',points_received=100 where asset='AVAIL_GAP' and band=10080;
select refresh_mark_reference_coverage();
select is((select points_received::integer from mark_archive_jobs where asset='AVAIL_GAP' and band=10080),0,'a new fixed recovery range resets pagination counts');
select is((mark_reference_health()->>'unavailable')::integer,1,'recent empty evidence remains visible while its retry is queued');

set local role authenticated;
select set_config('request.jwt.claims','{"email":"jasonblick@zohomail.com"}',true);
select is((mark_reference_health()->>'total')::integer,14,'owner can read coverage through invoker views and RLS');
select is(jsonb_array_length(asset_mark_reference_snapshot()->'rows'),2,'owner can read detailed missing references');
select set_config('request.jwt.claims','{"email":"someone-else@example.com"}',true);
select is((mark_reference_health()->>'total')::integer,0,'other identities cannot read recovery coverage');
reset role;

select merge_mark_observations('AVAIL_GAP',jsonb_build_array(jsonb_build_object('time',extract(epoch from now()-interval '7 days 15 seconds')*1000,'price','51')),'0xarchive_mark');
select refresh_mark_reference_coverage();
select is((mark_reference_health()->>'ready')::integer,14,'a real recovered observation immediately restores full coverage');
select is((mark_reference_health()->>'unavailable')::integer,0,'recovered references override older no-data evidence');
select * from finish();
rollback;
