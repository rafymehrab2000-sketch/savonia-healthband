-- Row Level Security test for supabase/schema.sql. Run against a scratch database that has a
-- minimal auth schema (see supabase/tests/run_rls_test.sh). Any failed check raises an error.
\set ON_ERROR_STOP 1
set client_min_messages = notice;

-- Two accounts sign up (the trigger creates their profiles); a third without consent must fail.
insert into auth.users (id, email, raw_user_meta_data) values
  ('11111111-1111-1111-1111-111111111111', 'aino@example.fi', '{"display_name":"Aino","health_data_consent":"true"}'),
  ('22222222-2222-2222-2222-222222222222', 'mikko@example.fi', '{"display_name":"Mikko","health_data_consent":"true"}');
do $$ begin
  begin
    insert into auth.users (email, raw_user_meta_data) values ('noconsent@example.fi', '{"display_name":"X"}');
    raise exception 'FAIL: sign-up without consent was accepted';
  exception when not_null_violation then raise notice 'PASS email sign-up without health-data consent is rejected';
  end;
end $$;

create or replace function pg_temp.as_user(uid text) returns void language plpgsql as $$
begin perform set_config('request.jwt.claim.sub', uid, false); perform set_config('role', 'authenticated', false); end $$;

-- Aino saves data
select pg_temp.as_user('11111111-1111-1111-1111-111111111111') \gset
insert into public.user_data (key, value) values ('history', '[{"symptoms":"headache"}]'), ('reminders', '[]');
insert into public.watch_readings (recorded_at, device, heart_rate, spo2, rr_ms) values (now(), 'Forerunner 265', 72, 97, '{830,842}');

-- Mikko saves data, then tries to read, change and delete Aino's
select pg_temp.as_user('22222222-2222-2222-2222-222222222222') \gset
insert into public.user_data (key, value) values ('history', '[{"symptoms":"cough"}]');
do $$ declare n int; begin
  select count(*) into n from public.user_data;               if n <> 1 then raise exception 'FAIL: Mikko sees % user_data rows', n; end if;
  select count(*) into n from public.watch_readings;          if n <> 0 then raise exception 'FAIL: Mikko sees Aino''s readings'; end if;
  select count(*) into n from public.profiles;                if n <> 1 then raise exception 'FAIL: Mikko sees % profiles', n; end if;
  update public.user_data set value = '[]' where user_id = '11111111-1111-1111-1111-111111111111';
  get diagnostics n = row_count;                              if n <> 0 then raise exception 'FAIL: Mikko changed Aino''s data'; end if;
  delete from public.watch_readings;
  get diagnostics n = row_count;                              if n <> 0 then raise exception 'FAIL: Mikko deleted Aino''s readings'; end if;
  raise notice 'PASS a user cannot read, change or delete another user''s rows';
  begin
    insert into public.user_data (user_id, key, value) values ('11111111-1111-1111-1111-111111111111', 'prefs', '{}');
    raise exception 'FAIL: Mikko wrote a row into Aino''s account';
  exception when insufficient_privilege then raise notice 'PASS a user cannot write rows into another account';
  end;
  begin
    update public.profiles set health_data_consent_at = now() - interval '1 year';
    raise exception 'FAIL: consent timestamp is editable';
  exception when insufficient_privilege then raise notice 'PASS the consent timestamp cannot be edited by the user';
  end;
  begin
    insert into public.watch_readings (recorded_at, heart_rate) values (now(), 400);
    raise exception 'FAIL: impossible heart rate stored';
  exception when check_violation then raise notice 'PASS impossible readings are rejected by the database';
  end;
end $$;

-- A Google user exists before giving consent: no health data in or out until consent is recorded
reset role;
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('33333333-3333-3333-3333-333333333333', 'sanna@gmail.com', '{"full_name":"Sanna Korhonen"}', '{"provider":"google"}');
select pg_temp.as_user('33333333-3333-3333-3333-333333333333') \gset
do $$ declare n int; name text; begin
  select display_name into name from public.profiles;
  if name is distinct from 'Sanna Korhonen' then raise exception 'FAIL: Google name not used (%)', name; end if;
  begin
    insert into public.user_data (key, value) values ('history', '[]');
    raise exception 'FAIL: data saved before consent';
  exception when insufficient_privilege then raise notice 'PASS a Google user cannot save health data before giving consent';
  end;
  perform public.give_health_data_consent();
  insert into public.user_data (key, value) values ('history', '[{"symptoms":"fever"}]');
  insert into public.watch_readings (recorded_at, device, heart_rate) values
    ('2026-12-24 08:00+00', 'Venu 3', 60), ('2026-12-24 09:00+00', 'Venu 3', 80), ('2026-12-25 07:00+00', 'Venu 3', 70);
  select count(*) into n from public.user_data;
  if n <> 1 then raise exception 'FAIL: data not saved after consent'; end if;
  raise notice 'PASS after consent the Google user can save their data';
  begin
    update public.profiles set health_data_consent_at = null;
    raise exception 'FAIL: consent can be edited directly';
  exception when insufficient_privilege then null; end;
end $$;
do $$ declare r record; n int; begin
  select count(*) into n from public.my_daily_readings(3650, 'UTC');
  select * into r from public.my_daily_readings(3650, 'UTC') where day = '2026-12-24';
  if n <> 2 or r.readings <> 2 or r.avg_hr <> 70 or r.min_hr <> 60 or r.max_hr <> 80 then raise exception 'FAIL: daily summary wrong % %', n, r; end if;
  raise notice 'PASS the daily smartwatch summary is correct';
end $$;
select pg_temp.as_user('22222222-2222-2222-2222-222222222222') \gset
do $$ declare n int; begin
  select count(*) into n from public.my_daily_readings(3650, 'UTC');
  if n <> 0 then raise exception 'FAIL: daily summary leaks another user''s readings'; end if;
  raise notice 'PASS the daily summary only covers the caller''s own readings';
end $$;
reset role;

-- Signed-out visitors get nothing
reset role; set role anon; select set_config('request.jwt.claim.sub', '', false) \gset
do $$ begin
  begin perform 1 from public.user_data; raise exception 'FAIL: anon can query user_data';
  exception when insufficient_privilege then raise notice 'PASS signed-out visitors cannot read any table'; end;
  begin perform public.delete_my_account(); raise exception 'FAIL: anon can call delete_my_account';
  exception when insufficient_privilege then raise notice 'PASS signed-out visitors cannot call account deletion'; end;
end $$;

-- Aino deletes her account: all her rows disappear, Mikko's stay
reset role;
select pg_temp.as_user('11111111-1111-1111-1111-111111111111') \gset
select public.delete_my_account() \gset
reset role;
do $$ declare n int; begin
  select count(*) into n from public.user_data where user_id = '11111111-1111-1111-1111-111111111111'; if n <> 0 then raise exception 'FAIL: data left after deletion'; end if;
  select count(*) into n from public.watch_readings where user_id = '11111111-1111-1111-1111-111111111111'; if n <> 0 then raise exception 'FAIL: readings left after deletion'; end if;
  select count(*) into n from public.profiles;         if n <> 2 then raise exception 'FAIL: profile count %', n; end if;
  select count(*) into n from public.user_data where user_id = '22222222-2222-2222-2222-222222222222'; if n <> 1 then raise exception 'FAIL: Mikko''s data was affected'; end if;
  raise notice 'PASS deleting an account removes all of its data and nothing else';
end $$;
