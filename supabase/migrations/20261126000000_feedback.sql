-- Feedback from Preferences. Write-only for users: a person can send feedback
-- and read their own, nobody can read anyone else's, and nobody can edit or
-- delete. The team reads it from the dashboard with the service role.
create table public.feedback (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  kind text not null default 'idea' check (kind in ('bug', 'idea', 'other')),
  message text not null check (char_length(btrim(message)) between 1 and 2000),
  app_version text not null default '' check (char_length(app_version) <= 32),
  platform text not null default '' check (char_length(platform) <= 64),
  created_at timestamptz not null default now()
);

create index feedback_user_created_idx on public.feedback (user_id, created_at desc);

alter table public.feedback enable row level security;

create policy "feedback_select_own" on public.feedback for select to authenticated
  using (user_id = (select auth.uid()));
create policy "feedback_insert_own" on public.feedback for insert to authenticated
  with check (user_id = (select auth.uid()));

-- Stops spam: at most 5 messages per hour per person.
create or replace function public.feedback_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select count(*) from public.feedback
      where user_id = new.user_id and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'feedback_rate_limited' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke all on function public.feedback_rate_limit() from public, anon, authenticated;

create trigger feedback_rate_limit before insert on public.feedback
  for each row execute function public.feedback_rate_limit();
