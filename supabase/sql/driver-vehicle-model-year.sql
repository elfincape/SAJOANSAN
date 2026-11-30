begin;
set local lock_timeout = '5s';
alter table public.drivers add column vehicle_model_year integer
  constraint drivers_vehicle_model_year_range check (vehicle_model_year between 1900 and 2100);
commit;
