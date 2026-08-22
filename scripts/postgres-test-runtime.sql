CREATE ROLE rutbusiness_runtime LOGIN PASSWORD 'rutbusiness_test_only'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT rutbusiness_app TO rutbusiness_runtime;
