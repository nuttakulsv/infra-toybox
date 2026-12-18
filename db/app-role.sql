-- Login for the running app, separate from the admin user that owns the tables and runs migrations.
-- Run it as that admin, connected to the app's database, after migrations:
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -c "select set_config('app.password', '<a long random password>', false)" \
--     -f db/app-role.sql
--
-- Safe to run again (it just resets the password). The app only reads and inserts designs, so that is
-- all it gets. The connection limit and timeouts matter when the server is shared with other databases:
-- a stuck or flooded app can't use up everyone's max_connections or hold locks.

do $$
begin
  if not exists (select from pg_roles where rolname = 'infra_toybox_app') then
    execute format('create role infra_toybox_app login password %L', current_setting('app.password'));
  else
    execute format('alter role infra_toybox_app password %L', current_setting('app.password'));
  end if;
  -- nobody but the owner and the app may connect to this database (PUBLIC gets CONNECT and TEMP by default)
  execute format('revoke all on database %I from public', current_database());
  execute format('grant connect on database %I to infra_toybox_app', current_database());
end $$;

alter role infra_toybox_app connection limit 10;
alter role infra_toybox_app set statement_timeout = '5s';
alter role infra_toybox_app set idle_in_transaction_session_timeout = '10s';

grant usage on schema public to infra_toybox_app;
grant select, insert on designs to infra_toybox_app;
