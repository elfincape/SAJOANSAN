begin;
set local lock_timeout = '5s';
alter table public.drivers
  add column vehicle_manufacture_year integer
    constraint drivers_vehicle_manufacture_year_range check (vehicle_manufacture_year between 1900 and 2100),
  add constraint drivers_single_vehicle_year
    check (vehicle_model_year is null or vehicle_manufacture_year is null);
commit;
