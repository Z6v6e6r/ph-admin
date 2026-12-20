\set ON_ERROR_STOP on
begin;
do $$
begin
  if current_database()<>'gift106' or current_user<>'giftpg106'
     or current_setting('cluster_name')<>'gift106' or inet_server_addr() is not null
     or not exists(select from pilot.installation where version=1
         and instance_id='__GIFT_INSTANCE_UUID__')
  then raise exception 'Unexpected installation'; end if;
end $$;
drop view cup_registry.journal;
drop schema cup_registry;
revoke connect on database gift106 from giftview106;
drop role giftview106;
commit;
