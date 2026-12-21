-- Only a withdrawn MKTR copy can have no owner. Keep its creation provenance.
-- No existing lead is modified. The owner FK still validates every non-null ID.
set local lock_timeout = '3s';
-- Older installations provisioned these two receiver columns outside
-- the migration chain. Match the deployed nullable text fields on rebuild.
alter table public.leads add column if not exists recording_url text, add column if not exists transcript text;
alter table public.leads
  add constraint leads_owner_or_mktr_withdrawal
  check (assigned_to is not null or (source_name is not distinct from 'mktr' and external_id is not null)) not valid;
alter table public.leads alter column assigned_to drop not null;
-- Only an imported record can outlive the account that originally
-- received it. Do not substitute the new agent as its historical creator.
alter table public.leads
  add constraint leads_creator_or_mktr_history
  check (created_by is not null or (source_name is not distinct from 'mktr' and external_id is not null)) not valid;
alter table public.leads alter column created_by drop not null;
-- Registry channel verdicts are separate from suppression and its watermarks.
alter table public.leads add column mktr_dnc jsonb;

-- The general notification trigger includes the lead name and duplicates
-- our assignment message. The RPC owns notifications for imported leads.
drop trigger trg_notify_lead_reassigned on public.leads;
create trigger trg_notify_lead_reassigned after update on public.leads for each row
  when (old.assigned_to is distinct from new.assigned_to and new.source_name is distinct from 'mktr')
  execute function public.trigger_notify_lead_reassigned();

-- An unexpired token and the asynchronously synced MKTR user alone
-- cannot authorize a revoked Lyfe account. Reuse the ordinary team scope,
-- but reject stale elevated claims and check both active accounts locally.
create function public.mktr_lead_access(holder uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select from public.users viewer join public.users owner on owner.id=holder
    where viewer.id=auth.uid() and viewer.is_active is true and owner.is_active is true
      and viewer.role::text in ('admin','director','manager','agent','pa')
      and (coalesce(auth.jwt()->'app_metadata'->>'role','') not in ('admin','director')
           or viewer.role::text=auth.jwt()->'app_metadata'->>'role')
      and public.can_access_lead(holder,holder) is true
  )
$$;
revoke all on function public.mktr_lead_access(uuid) from public, anon;
grant execute on function public.mktr_lead_access(uuid) to authenticated;

-- The importer sets created_by to the FIRST agent. That historical fact
-- cannot confer ongoing access. Preserve the existing team/admin policy
-- and all non-MKTR behavior. The activity policies read through leads RLS.
create policy mktr_current_owner on public.leads as restrictive for all to authenticated
  using (source_name is distinct from 'mktr' or
    (assigned_to is not null and public.mktr_lead_access(assigned_to) is true))
  with check (source_name is distinct from 'mktr' or
    (assigned_to is not null and public.mktr_lead_access(assigned_to) is true));

-- The old offline client queues an activity separately from the owner
-- update. It must not be able to report a reassignment that never happened.
create policy mktr_assignment_activity on public.lead_activities as restrictive for insert to authenticated
  with check (type not in ('reassignment','unassignment') or exists (
    select from public.leads l where l.id=lead_activities.lead_id and l.source_name is distinct from 'mktr'
  ));

-- Also enforce the same check inside row updates from SECURITY DEFINER
-- status/assignment RPCs. Those bypass RLS and consult created_by.
create function public.protect_mktr_owner() returns trigger language plpgsql set search_path = '' as $$
begin
  if auth.uid() is not null and old.source_name = 'mktr' and
    (old.assigned_to is null or new.assigned_to is distinct from old.assigned_to or
     new.mktr_dnc is distinct from old.mktr_dnc or new.phone is distinct from old.phone or
     new.do_not_contact_at is distinct from old.do_not_contact_at or
     new.do_not_contact_scope is distinct from old.do_not_contact_scope or
     public.mktr_lead_access(old.assigned_to) is not true or
     new.source_name is distinct from old.source_name or new.external_id is distinct from old.external_id or
     new.created_by is distinct from old.created_by) then
    raise insufficient_privilege using message = 'Not permitted to update this MKTR lead';
  end if;
  return new;
end;
$$;
revoke all on function public.protect_mktr_owner() from public, anon, authenticated;
create trigger protect_mktr_owner before update on public.leads
  for each row when (old.source_name='mktr') execute function public.protect_mktr_owner();

-- Both account-deletion clients use service-role DELETE by captured
-- lead IDs (assigned_to OR created_by), then by activity author. These
-- requests can be delayed until after another assignment. Never cascade a
-- generic account cleanup onto a shared import, even with a stale ID list.
-- Keep normal lead deletion, synthetic cleanup and controlled SQL erasure
-- separate. An inactive author's personal notes follow normal cleanup.
create function public.keep_mktr_history() returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user <> 'service_role' then return old; end if;
  if tg_table_name = 'leads' then
    if old.source_name='mktr' and old.external_id is not null and old.external_id not like 'SYN-%' then
      return null;
    end if;
  elsif exists (select from public.leads l where l.id=old.lead_id
                and l.source_name='mktr' and l.external_id is not null and l.external_id not like 'SYN-%') then
    return null;
  end if;
  return old;
end;
$$;
revoke all on function public.keep_mktr_history() from public, anon, authenticated;
create trigger keep_mktr_lead before delete on public.leads for each row
  when (old.source_name='mktr') execute function public.keep_mktr_history();
create trigger keep_mktr_activity before delete on public.lead_activities for each row
  execute function public.keep_mktr_history();

-- Clear only references to the account being physically deleted.
-- lead_activities.user_id already uses ON DELETE SET NULL. No reassignment,
-- notification, change of receipt or loss of the replacement's notes.
create function public.detach_mktr_account() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Only delete this departing account's own free-text notes. A different
  -- agent might be temporarily inactive when the bulk delete runs.
  delete from public.lead_activities a using public.leads l
    where a.lead_id=l.id and l.source_name='mktr' and a.user_id=old.id and a.type='note';
  update public.leads set
    created_by=case when created_by=old.id then null else created_by end,
    assigned_to=case when assigned_to=old.id then null else assigned_to end,
    updated_at=now()
  where source_name='mktr' and external_id is not null and (created_by=old.id or assigned_to=old.id);
  return old;
end;
$$;
revoke all on function public.detach_mktr_account() from public, anon, authenticated;
create trigger detach_mktr_account before delete on public.users
  for each row execute function public.detach_mktr_account();

-- A withdrawal may precede a delayed creation, including on a missing lead.
-- Remember only the latest order and delivery id, with no contact information.
create table public.mktr_lead_receipts (
  external_id text primary key,
  revision bigint check (revision >= 0),
  phase smallint not null check (phase in (0,1)),
  delivery_id text not null
);
alter table public.mktr_lead_receipts enable row level security;
revoke all on public.mktr_lead_receipts from public, anon, authenticated;
grant select, insert, update on public.mktr_lead_receipts to service_role;

-- Serialize arrival with the suppression functions' initial INSERT ... ON
-- CONFLICT, including the case where neither table yet contains this lead.
create function public.lock_mktr_suppression_arrival() returns trigger language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('mktr-lead:'||new.external_id, 0));
  return new;
end;
$$;
revoke all on function public.lock_mktr_suppression_arrival() from public, anon, authenticated;
create trigger lock_mktr_suppression_arrival before insert on public.mktr_lead_suppressions
  for each row when (new.source_name='mktr') execute function public.lock_mktr_suppression_arrival();

-- A replacement at the same revision comes AFTER its withdrawal. The
-- receiver serializes, commits the receipt, owner, activity and notification
-- together. Only the signed webhook handler can submit an assignment.
create function public.receive_mktr_ownership(
  p_external_id text, p_delivery_id text, p_revision bigint, p_event text,
  p_agent_id uuid, p_fields jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  prev public.mktr_lead_receipts%rowtype;
  lead public.leads%rowtype;
  phase_in smallint := case when p_event='lead.unassigned' then 0 else 1 end;
  inserted boolean := false;
  block public.mktr_lead_suppressions%rowtype;
begin
  if p_external_id is null or p_external_id='' or p_delivery_id is null or p_delivery_id=''
    or p_event is null or p_event not in ('lead.created','lead.assigned','lead.unassigned')
    or p_agent_id is null or p_revision < 0 then
    raise invalid_parameter_value using message = 'Invalid MKTR assignment';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('mktr-lead:'||p_external_id, 0));
  insert into public.mktr_lead_receipts(external_id,revision,phase,delivery_id)
    values(p_external_id,p_revision,phase_in,p_delivery_id) on conflict (external_id) do nothing;
  if not found then
    select * into strict prev from public.mktr_lead_receipts where external_id=p_external_id for update;
    if prev.delivery_id=p_delivery_id then
      return jsonb_build_object('success',true,'duplicate',true);
    end if;
    -- Accept the previous sender only until the first numbered operation.
    if prev.revision is not null and (p_revision is null or
       (p_revision,phase_in) <= (prev.revision,prev.phase)) then
      raise exception using errcode='P0001',message='Stale assignment';
    end if;
    update public.mktr_lead_receipts set revision=p_revision,phase=phase_in,delivery_id=p_delivery_id
      where external_id=p_external_id;
  end if;

  -- Use the suppression RPC's lock order. Reads of the tombstone cannot
  -- reinstate lifted suppression or remove a stop request.
  if phase_in=1 then
    perform 1 from public.users where id=p_agent_id and is_active is true for share;
    if not found then raise exception using errcode='P0001',message='Recipient is unavailable'; end if;
    select * into block from public.mktr_lead_suppressions
      where source_name='mktr' and external_id=p_external_id for update;
  end if;

  select * into lead from public.leads where source_name='mktr' and external_id=p_external_id for update;
  if phase_in=0 then
    if lead.id is null or lead.assigned_to is null then
      return jsonb_build_object('success',true,'unassigned',true,'absent',true);
    end if;
    if lead.assigned_to is distinct from p_agent_id then
      raise exception using errcode='P0001',message='Previous owner does not match';
    end if;
    update public.leads set assigned_to=null, updated_at=now() where id=lead.id;
    insert into public.notifications(user_id,type,title,body,data)
      values(p_agent_id,'lead_reassigned','Lead removed','An MKTR lead is no longer assigned to you.','{}'::jsonb);
    insert into public.lead_activities(lead_id,user_id,type,description,metadata)
      values (lead.id,p_agent_id,'unassignment','Lead unassigned via MKTR',
        jsonb_build_object('source','mktr','delivery_id',p_delivery_id,'previous_agent_id',p_agent_id));
    return jsonb_build_object('success',true,'leadId',lead.id,'unassigned',true);
  end if;

  if lead.id is null then
    insert into public.leads(full_name,phone,email,source,source_name,external_id,status,product_interest,
      notes,recording_url,transcript,assigned_to,created_by,do_not_contact_at,do_not_contact_scope,mktr_dnc)
    values(coalesce(nullif(p_fields->>'full_name',''),'Unknown'),p_fields->>'phone',p_fields->>'email',
      'online','mktr',p_external_id,'new','general',p_fields->>'notes',p_fields->>'recording_url',
      p_fields->>'transcript',p_agent_id,p_agent_id,
      case when block.state='suppressed' then block.occurred_at end,
      case when block.state='suppressed' then block.scope end, nullif(p_fields->'dnc','null'::jsonb))
    returning * into lead;
    inserted := true;
  elsif p_event='lead.created' then
    if lead.assigned_to is distinct from p_agent_id then
      raise exception using errcode='P0001',message='Creation cannot override an assignment';
    end if;
    return jsonb_build_object('success',true,'leadId',lead.id,'duplicate',true);
  else
    update public.leads set assigned_to=p_agent_id, updated_at=now(),
      recording_url=p_fields->>'recording_url', transcript=p_fields->>'transcript',
      full_name=coalesce(nullif(p_fields->>'full_name',''),full_name),
      phone=p_fields->>'phone',email=p_fields->>'email',
      mktr_dnc=case when p_fields ? 'dnc' then nullif(p_fields->'dnc','null'::jsonb)
                    else mktr_dnc end where id=lead.id;
  end if;

  insert into public.lead_activities(lead_id,user_id,type,description,metadata)
    values(lead.id,p_agent_id,case when inserted then 'created' else 'reassignment' end::public.lead_activity_type,
      case when p_event='lead.created' then 'Lead received from MKTR' else 'Lead assigned from MKTR' end,
      jsonb_build_object('source','mktr','delivery_id',p_delivery_id,'campaign',p_fields->>'campaign',
        'routing_mode',p_fields->>'routing_mode'));
  insert into public.notifications(user_id,type,title,body,data)
    values(p_agent_id,'new_lead',case when p_event='lead.created' then 'New Lead' else 'Lead Assigned' end,
      'From '||coalesce(p_fields->>'campaign','MKTR')||' via MKTR',
      jsonb_build_object('route','/(tabs)/leads/'||lead.id,'leadId',lead.id));
  return jsonb_build_object('success',true,'leadId',lead.id,'reassigned',not inserted);
end;
$$;
revoke all on function public.receive_mktr_ownership(text,text,bigint,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.receive_mktr_ownership(text,text,bigint,text,uuid,jsonb) to service_role;
