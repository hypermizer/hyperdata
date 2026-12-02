create table public.beta_view_preferences(
 user_id uuid primary key references auth.users(id) on delete cascade,
 settings jsonb not null default '{}'::jsonb check(jsonb_typeof(settings)='object' and octet_length(settings::text)<=16384),
 updated_at timestamptz not null default now()
);
alter table beta_view_preferences enable row level security;
revoke all on beta_view_preferences from public,anon,authenticated,service_role;
grant select,insert,update,delete on beta_view_preferences to authenticated;
create policy owner_beta_view on beta_view_preferences to authenticated using(user_id=auth.uid() and auth.jwt()->>'email'='jasonblick@zohomail.com') with check(user_id=auth.uid() and auth.jwt()->>'email'='jasonblick@zohomail.com');
notify pgrst,'reload schema';
