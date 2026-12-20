-- Only in the dedicated single-tenant database, with a pinned tenant supplied at installation.
begin read only;
set local gift04.tenant='__SALES_TENANT_UUID__';
with recent as (
 select tenant_id,order_id,version,payload,occurred_at,
        to_jsonb(g)->'activations' as activations,
        (select jsonb_agg(jsonb_build_object('at',a.v->>'at','kind',a.v->>'kind','result',a.v->>'result') order by a.n)
           from (select v,n from jsonb_array_elements(nullif(to_jsonb(g)->'operator_events','null'::jsonb))
              with ordinality as x(v,n) order by n desc limit 20) a) operator_events
 from gift04.registry g where tenant_id=current_setting('gift04.tenant')::uuid
 order by occurred_at desc,order_id limit 101
), items as (
 select r.occurred_at, r.order_id, jsonb_build_object(
   'activations',r.activations,'actions',coalesce(r.operator_events,'[]'::jsonb),
   'current',r.payload,'created',min(e.occurred_at),
   'paid',min(e.occurred_at) filter(where e.payload->>'paymentStatus' ='PAID'),
   'queued',min(e.occurred_at) filter(where e.payload->>'receiptStatus'='QUEUED'),
   'verified',min(e.occurred_at) filter(where e.payload->>'receiptStatus'='VERIFIED'),
   'issued',min(e.occurred_at) filter(where e.payload->>'issuanceStatus'='ISSUED'),
   'held',min(e.occurred_at) filter(where e.payload->>'refundHold'='true'),
   'events',jsonb_agg(jsonb_build_object('at',e.occurred_at,'version',e.version,
    'reason',e.payload->>'reason','refund',e.payload->'refundedMinor') order by e.version)
    filter(where e.version>r.version-20)
 ) as item
 from (select * from recent order by occurred_at desc,order_id limit 100) r
 join gift04.events e using(tenant_id,order_id)
 group by r.order_id,r.occurred_at,r.version,r.payload,r.activations,r.operator_events
)
select json_build_object('source','GIFT04','version',1,'tenant',current_setting('gift04.tenant'),
 'checked',statement_timestamp(),'more',(select count(*)>100 from recent),
 'items',coalesce((select json_agg(item order by occurred_at desc,order_id) from items),'[]'::json))
where current_user='gift04registry' and current_database()='gift04' and session_user=current_user
 and inet_server_addr() is null and row_security_active('gift04.events')
 and current_setting('transaction_read_only')='on';
commit;
