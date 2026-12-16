begin read only;
select snapshot from cup_registry.journal where current_user='giftview106';
commit;
