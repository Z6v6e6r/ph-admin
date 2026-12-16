create view cup_registry.journal with (security_barrier=true) as
-- Body of a private, owner-checked view. No caller-supplied tenant or filters.
select json_build_object(
  'source','gift106', 'version',1, 'checked',statement_timestamp(),
  'items',coalesce((
    select json_agg(json_build_object(
      'order',o.order_id, 'created',o.created_at, 'amount',o.amount_minor,
      -- This closed product has a single face value and no discounts.
      'nominal',o.amount_minor, 'buyer',null::text, 'recipient',null::text,
      'attempt',a.attempt_id, 'started',a.created_at, 'updated',a.updated_at,
      'payment',a.bank_id, 'state',a.state, 'confirmed',a.confirmed_at,
      'refund',coalesce(a.refunded_minor,0), 'held',h.held_at,
      'queued',s.queued_at, 'verified',s.verified_at,
      'receipt',case when s.verified_at is not null and s.fd is not null and s.fp is not null
                     then s.receipt_id end,
      'certificate',c.certificate_id, 'issued',c.issued_at, 'actor',c.actor_ref,
      'activations',null::json,
      'events',coalesce((
        select json_agg(json_build_object('state',e.state,'at',e.recorded_at,
                          'refund',e.refunded_minor) order by e.recorded_at,e.event_id)
        from pilot.events e
        where (e.tenant_id,e.order_id,e.attempt_id)=(a.tenant_id,a.order_id,a.attempt_id)
      ),'[]'::json)
    ) order by o.created_at desc,o.order_id)
    from pilot.orders o
    left join pilot.attempt a using(tenant_id,order_id)
    left join pilot.income n using(tenant_id,order_id,attempt_id)
    left join pilot.cloud_send s on s.request_id=n.request_id
    left join pilot.refund_hold h on h.request_id=n.request_id
    left join pilot.certificate c on (c.tenant_id,c.order_id,c.attempt_id,c.request_id)=
                                     (a.tenant_id,a.order_id,a.attempt_id,n.request_id)
    where o.tenant_id=i.tenant_id and o.merchant='ffc' and o.provider='ALFA'
      and o.issuer='CLOUDKASSIR_DIRECT' and o.currency='RUB' and o.amount_minor=1000
  ),'[]'::json)
) as snapshot
from pilot.installation i
where i.version=1 and i.instance_id='__GIFT_INSTANCE_UUID__'
  and i.tenant_id is not null and current_database()='gift106'
  and current_setting('cluster_name')='gift106' and inet_server_addr() is null
  and current_setting('transaction_read_only')='on';
