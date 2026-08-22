-- Run once as a PostgreSQL role administrator. The application connection role
-- is NOINHERIT and must SET LOCAL ROLE inside each transaction.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rutbusiness_app') THEN
    CREATE ROLE rutbusiness_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$roles$;

ALTER ROLE rutbusiness_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
