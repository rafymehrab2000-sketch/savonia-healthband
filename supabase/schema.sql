-- Savonia AI HealthBand: per-user accounts on Supabase (Postgres + Supabase Auth).
-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run: every object is created with "if not exists" or replaced.
--
-- Security model
--   * Supabase Auth owns sign-up, email verification, password hashing and sessions (auth.users).
--   * Every table below has Row Level Security: a signed-in user can read and change only rows
--     whose user_id is their own auth.uid(). Signed-out (anon) requests get nothing.
--   * Deleting the auth user cascades to all of that user's rows (GDPR Art. 17).

-- ---------- profiles: one row per account ----------
create table if not exists public.profiles (
  id                      uuid primary key references auth.users (id) on delete cascade,
  display_name            text check (char_length(display_name) <= 80),
  health_data_consent_at  timestamptz,                   -- explicit consent (GDPR Art. 9(2)(a)); null until given
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

-- Google sign-in creates the account before the app can ask for consent, so the column is nullable;
-- until consent is recorded the Row Level Security rules below block every health-data table.
alter table public.profiles alter column health_data_consent_at drop not null;

-- ---------- user_data: the app's saved state, one JSON document per kind ----------
create table if not exists public.user_data (
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  key         text not null check (key in ('history', 'reminders', 'prefs')),
  value       jsonb not null,
  updated_at  timestamptz not null default now(),
  primary key (user_id, key),
  constraint user_data_size check (pg_column_size(value) < 2000000)
);

-- ---------- watch_readings: real smartwatch samples (about one per second while connected) ----------
create table if not exists public.watch_readings (
  id            bigint generated always as identity primary key,
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  recorded_at   timestamptz not null,
  device        text check (char_length(device) <= 80),
  heart_rate    smallint check (heart_rate between 25 and 240),
  hrv_rmssd     smallint check (hrv_rmssd between 0 and 1000),
  spo2          smallint check (spo2 between 50 and 100),
  temp_c        numeric(4, 1) check (temp_c between 25 and 45),
  rr_ms         smallint[] check (cardinality(rr_ms) <= 20),
  skin_contact  boolean,
  unique (user_id, recorded_at)
);
create index if not exists watch_readings_user_time on public.watch_readings (user_id, recorded_at desc);

-- ---------- keep updated_at honest ----------
create or replace function public.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before update on public.profiles for each row execute function public.touch_updated_at();
drop trigger if exists user_data_touch on public.user_data;
create trigger user_data_touch before update on public.user_data for each row execute function public.touch_updated_at();

-- ---------- create the profile when someone signs up ----------
-- Email sign-up: the app sends display_name and health_data_consent=true as metadata; an email
-- sign-up without consent is rejected. Google sign-up: name comes from Google, consent is asked in
-- the app on first sign-in (give_health_data_consent) and no health data can be saved before that.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  consent boolean := coalesce((new.raw_user_meta_data ->> 'health_data_consent') = 'true', false);
  provider text := coalesce(new.raw_app_meta_data ->> 'provider', 'email');
begin
  if provider = 'email' and not consent then
    raise exception 'health data consent is required' using errcode = '23502';
  end if;
  insert into public.profiles (id, display_name, health_data_consent_at)
  values (
    new.id,
    left(nullif(trim(coalesce(new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name')), ''), 80),
    case when consent then now() end
  );
  return new;
end $$;

-- ---------- consent ----------
create or replace function public.has_health_consent() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and health_data_consent_at is not null)
$$;

create or replace function public.give_health_data_consent() returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare at timestamptz;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  update public.profiles set health_data_consent_at = coalesce(health_data_consent_at, now())
   where id = auth.uid() returning health_data_consent_at into at;
  return at;
end $$;

-- ---------- smartwatch history: one row per day, computed under the caller's own RLS ----------
create or replace function public.my_daily_readings(p_days int default 30, p_tz text default 'UTC')
returns table (day date, readings bigint, avg_hr numeric, min_hr smallint, max_hr smallint,
               avg_hrv numeric, avg_spo2 numeric, avg_temp numeric, devices text)
language sql stable security invoker set search_path = '' as $$
  select (r.recorded_at at time zone p_tz)::date as day,
         count(*),
         round(avg(r.heart_rate), 0), min(r.heart_rate), max(r.heart_rate),
         round(avg(r.hrv_rmssd), 0), round(avg(r.spo2), 0), round(avg(r.temp_c), 1),
         string_agg(distinct r.device, ', ')
    from public.watch_readings r
   where r.user_id = auth.uid()
     and r.recorded_at > now() - make_interval(days => least(greatest(coalesce(p_days, 30), 1), 366))
   group by 1
   order by 1 desc
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- ---------- self-service account deletion (removes everything through ON DELETE CASCADE) ----------
create or replace function public.delete_my_account() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  delete from auth.users where id = auth.uid();
end $$;

-- ---------- Row Level Security ----------
alter table public.profiles       enable row level security;
alter table public.user_data      enable row level security;
alter table public.watch_readings enable row level security;

drop policy if exists "own profile: read"   on public.profiles;
drop policy if exists "own profile: update" on public.profiles;
create policy "own profile: read"   on public.profiles for select to authenticated using ((select auth.uid()) = id);
create policy "own profile: update" on public.profiles for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

drop policy if exists "own data: all" on public.user_data;
create policy "own data: all" on public.user_data for all to authenticated
  using ((select auth.uid()) = user_id and (select public.has_health_consent()))
  with check ((select auth.uid()) = user_id and (select public.has_health_consent()));

drop policy if exists "own readings: read"   on public.watch_readings;
drop policy if exists "own readings: insert" on public.watch_readings;
drop policy if exists "own readings: delete" on public.watch_readings;
create policy "own readings: read"   on public.watch_readings for select to authenticated using ((select auth.uid()) = user_id and (select public.has_health_consent()));
create policy "own readings: insert" on public.watch_readings for insert to authenticated with check ((select auth.uid()) = user_id and (select public.has_health_consent()));
create policy "own readings: delete" on public.watch_readings for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------- privileges: nothing for signed-out visitors ----------
revoke all on public.profiles, public.user_data, public.watch_readings from anon, authenticated;
grant select, update (display_name)          on public.profiles       to authenticated;
grant select, insert, update, delete         on public.user_data      to authenticated;
grant select, insert, delete                 on public.watch_readings to authenticated;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.give_health_data_consent(), public.has_health_consent(), public.my_daily_readings(int, text) from public, anon;
grant execute on function public.give_health_data_consent(), public.has_health_consent(), public.my_daily_readings(int, text) to authenticated;
