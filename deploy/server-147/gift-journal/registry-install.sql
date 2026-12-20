\set ON_ERROR_STOP on
begin;
set local search_path=pg_catalog;
do $$
begin
  if current_database()<>'gift106' or current_user<>'giftpg106'
     or current_setting('cluster_name')<>'gift106' or inet_server_addr() is not null
     or not exists(select from pilot.installation where version=1 and tenant_id is not null
         and instance_id='__GIFT_INSTANCE_UUID__')
  then raise exception 'Unexpected installation'; end if;
end $$;
create role giftview106 login noinherit nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls connection limit 3;
alter role giftview106 set default_transaction_read_only=on;
grant connect on database gift106 to giftview106;
create schema cup_registry;
revoke all on schema cup_registry from public;
\ir registry.sql
revoke all on cup_registry.journal from public;
grant usage on schema cup_registry to giftview106;
grant select on cup_registry.journal to giftview106;
commit;
