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
  health_data_consent_at  timestamptz not null,          -- explicit consent (GDPR Art. 9(2)(a))
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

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
-- The app sends display_name and health_data_consent=true as sign-up metadata. Without consent the
-- NOT NULL constraint rejects the sign-up, so no account can exist without recorded consent.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name, health_data_consent_at)
  values (
    new.id,
    left(nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''), 80),
    case when (new.raw_user_meta_data ->> 'health_data_consent') = 'true' then now() end
  );
  return new;
end $$;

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
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "own readings: read"   on public.watch_readings;
drop policy if exists "own readings: insert" on public.watch_readings;
drop policy if exists "own readings: delete" on public.watch_readings;
create policy "own readings: read"   on public.watch_readings for select to authenticated using ((select auth.uid()) = user_id);
create policy "own readings: insert" on public.watch_readings for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own readings: delete" on public.watch_readings for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------- privileges: nothing for signed-out visitors ----------
revoke all on public.profiles, public.user_data, public.watch_readings from anon, authenticated;
grant select, update (display_name)          on public.profiles       to authenticated;
grant select, insert, update, delete         on public.user_data      to authenticated;
grant select, insert, delete                 on public.watch_readings to authenticated;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
