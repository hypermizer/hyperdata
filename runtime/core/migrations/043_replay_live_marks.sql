-- Replay original observations; never manufacture prices inside an outage gap.
create function replay_live_mark_frames(p_frames jsonb) returns integer language plpgsql security definer set search_path=public as $$
declare affected integer;
begin
 if jsonb_typeof(p_frames)<>'array' or jsonb_array_length(p_frames)>32 then raise exception 'Invalid buffered mark batch';end if;
 if exists(select 1 from jsonb_array_elements(p_frames) f where jsonb_typeof(f->'samples')<>'array' or jsonb_array_length(f->'samples')>1000 or (f->>'time')::numeric<extract(epoch from now()-interval '8 days')*1000 or (f->>'time')::numeric>extract(epoch from now()+interval '5 seconds')*1000) then raise exception 'Invalid buffered mark time or size';end if;
 if exists(select 1 from jsonb_array_elements(p_frames) f cross join lateral jsonb_array_elements(f->'samples') p where not exists(select 1 from mark_history_assets a where a.asset=p->>'asset')) then raise exception 'Synchronize market catalog before replay';end if;
 insert into mark_price_samples as existing(asset,bucket,observed_at,price,source)
 select distinct on(p->>'asset',date_trunc('minute',to_timestamp((f->>'time')::numeric/1000)))
 p->>'asset',date_trunc('minute',to_timestamp((f->>'time')::numeric/1000)),to_timestamp((f->>'time')::numeric/1000),(p->>'price')::numeric,'hyperliquid_mark'
 from jsonb_array_elements(p_frames) f cross join lateral jsonb_array_elements(f->'samples') p join mark_history_assets a on a.asset=p->>'asset' and a.active
 where (p->>'price')::numeric>0 and (p->>'price')::numeric<'Infinity'::numeric
 order by p->>'asset',date_trunc('minute',to_timestamp((f->>'time')::numeric/1000)),(f->>'time')::numeric desc
 on conflict(asset,bucket) do update set observed_at=excluded.observed_at,price=excluded.price,source=excluded.source where excluded.observed_at>existing.observed_at;
 get diagnostics affected=row_count;return affected;
end$$;
revoke all on function replay_live_mark_frames(jsonb) from public,anon,authenticated;
grant execute on function replay_live_mark_frames(jsonb) to service_role;
notify pgrst,'reload schema';
