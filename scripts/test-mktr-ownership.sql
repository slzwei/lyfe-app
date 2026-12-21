-- Only for the disposable PG17 rebuild with scripts/db-rebuild-shim.sql.
-- The Supabase platform shim implements no HTTP delivery.
\set ON_ERROR_STOP on
begin;
set local statement_timeout='4s';
set local lock_timeout='1s';
do $$ begin
 if current_database()<>'replay' or inet_server_addr() is not null then
   raise exception 'Requires isolated offline migration replay';
 end if;
end $$;
grant select,insert,update on public.leads,public.lead_activities to authenticated;
-- Synthetic UUIDs with no login or contact data.
insert into auth.users(id) values ('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002');
insert into public.users(id,role,full_name)
values ('00000000-0000-4000-8000-000000000001','agent','Fixture One'),
       ('00000000-0000-4000-8000-000000000002','agent','Fixture Two')
on conflict(id) do update set role='agent',is_active=true;
create function pg_temp.check_result(ok boolean, label text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'Failed %',label; end if; end; $$;
select pg_temp.check_result(not has_function_privilege('authenticated',
  'public.receive_mktr_ownership(text,text,bigint,text,uuid,jsonb)','execute'),'no authenticated RPC');
select pg_temp.check_result(not has_function_privilege('anon',
  'public.receive_mktr_ownership(text,text,bigint,text,uuid,jsonb)','execute'),'no anon RPC');

set local role service_role;
do $$
declare a constant uuid:='00000000-0000-4000-8000-000000000001';
        b constant uuid:='00000000-0000-4000-8000-000000000002';
        fields constant jsonb:='{"full_name":"Synthetic","dnc":{"status":"registered","noVoiceCall":false,"noTextMessage":true,"noFax":false}}';
        outcome jsonb;
begin
 outcome:=public.receive_mktr_ownership('offline-one','first',0,'lead.created',a,fields);
 perform pg_temp.check_result((outcome->>'success')::boolean,'created');
 perform pg_temp.check_result((public.receive_mktr_ownership('offline-one','first',0,'lead.created',a,fields)->>'duplicate')::boolean,'dedup');
 begin
   perform public.receive_mktr_ownership('offline-one','wrong-owner',1,'lead.unassigned',b,null);
   raise check_violation;
 exception when raise_exception then null; end;
 perform public.receive_mktr_ownership('offline-one','withdraw',1,'lead.unassigned',a,null);
 perform public.receive_mktr_ownership('offline-missing','early',2,'lead.unassigned',a,null);
 begin
   perform public.receive_mktr_ownership('offline-missing','late',0,'lead.created',a,fields);
   raise check_violation;
 exception when raise_exception then null; end;
 perform public.receive_mktr_ownership('offline-legacy','old',null,'lead.created',a,fields);
 perform public.receive_mktr_ownership('offline-legacy','new',1,'lead.assigned',b,fields);
 begin
   perform public.receive_mktr_ownership('offline-legacy','late-old',null,'lead.assigned',a,fields);
   raise check_violation;
 exception when raise_exception then null; end;
end $$;
reset role;
-- Give an actual manager access through a report. Exercise both a direct
-- offline mutation and the older privileged reassignment RPC.
insert into auth.users(id) values ('00000000-0000-4000-8000-000000000003');
insert into public.users(id,role,full_name) values ('00000000-0000-4000-8000-000000000003','manager','Test Manager')
on conflict(id) do update set role='manager',is_active=true;
update public.users set reports_to='00000000-0000-4000-8000-000000000003'
 where id='00000000-0000-4000-8000-000000000001';
select public.receive_mktr_ownership('offline-manager','manager-owned',0,'lead.created',
 '00000000-0000-4000-8000-000000000001','{"full_name":"Private Fixture"}');
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000003","app_metadata":{"role":"manager"}}';
do $$ declare lid uuid; next_agent uuid:='00000000-0000-4000-8000-000000000002';
begin
 select id into strict lid from leads where external_id='offline-manager';
 begin
   perform public.assign_lead_with_activity(lid,next_agent,auth.uid());
   raise exception 'Definer unexpectedly reassigned imported lead';
 exception when insufficient_privilege then null; end;
 begin
   update leads set assigned_to=next_agent where id=lid;
   raise exception 'Offline mutation unexpectedly reassigned imported lead';
 exception when insufficient_privilege then null; end;
 begin
   insert into public.lead_activities(lead_id,user_id,type,description) values(lid,auth.uid(),'reassignment','queued');
   raise exception 'Queued activity recorded a reassignment that never happened';
 exception when insufficient_privilege then null; end;
 begin
   update leads set mktr_dnc='{}' where id=lid;
   raise exception 'Manager overwrote signed registry evidence';
 exception when insufficient_privilege then null; end;
end $$;
reset role;
set local request.jwt.claims='{}';
select public.receive_mktr_ownership('offline-manager','manager-withdraw',1,'lead.unassigned',
 '00000000-0000-4000-8000-000000000001',null);
select pg_temp.check_result((select assigned_to is null from leads where external_id='offline-manager'),'manager withdrawal');
select pg_temp.check_result(not exists(select from notifications where body like '%Private Fixture%'),'no name in notifications');
select pg_temp.check_result((select count(*)=2 from notifications where type='lead_reassigned' and
 user_id='00000000-0000-4000-8000-000000000001' and body='An MKTR lead is no longer assigned to you.'
 and data='{}'::jsonb), 'one private notice for each actual removal');
select pg_temp.check_result((select mktr_dnc->>'noTextMessage'='true' from leads where external_id='offline-one'),
 'channel flags preserved');
select public.apply_mktr_lead_suppression('mktr','suppressed-first','all','erasure',now(),null);
select public.receive_mktr_ownership('suppressed-first','suppressed-create',0,'lead.created',
 '00000000-0000-4000-8000-000000000001','{"full_name":"Synthetic"}');
select pg_temp.check_result((select do_not_contact_scope='all' from leads where external_id='suppressed-first'),
 'suppression applied at arrival');
select public.receive_mktr_ownership('suppressed-first','suppressed-return',1,'lead.unassigned',
 '00000000-0000-4000-8000-000000000001',null);
select pg_temp.check_result((select assigned_to is null from leads where external_id='offline-one'),'withdrawn, retained');
select pg_temp.check_result((select count(*)=2 from lead_activities where lead_id=(select id from leads where external_id='offline-one')),'atomic activity');
select set_config('test.lead_id',(select id::text from leads where external_id='offline-one'),true);
insert into public.leads(created_by,assigned_to,full_name,source_name)
values ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','Other','offline');
do $$ begin
 update public.leads set assigned_to=null where source_name='offline';
 raise exception 'Non-MKTR unassigned';
exception when check_violation then null; end $$;
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000001","app_metadata":{"role":"agent"}}';
select pg_temp.check_result(not exists(select from leads where source_name='mktr'),'previous creator denied');
select pg_temp.check_result(not exists(select from lead_activities where lead_id=current_setting('test.lead_id')::uuid),'history hidden');
select pg_temp.check_result(exists(select from leads where source_name='offline'),'non-MKTR unchanged');
do $$ begin
 perform public.update_lead_status_with_activity(current_setting('test.lead_id')::uuid,'won','new',auth.uid());
 raise exception 'Unauthorized change';
exception when insufficient_privilege then null; end $$;
reset role;
set local request.jwt.claims='{}';
select public.receive_mktr_ownership('offline-one','replacement',1,'lead.assigned',
 '00000000-0000-4000-8000-000000000002','{"full_name":"Synthetic"}');
select pg_temp.check_result((select count(*)=1 from notifications where user_id='00000000-0000-4000-8000-000000000002'
 and data->>'leadId'=current_setting('test.lead_id')),'single replacement notification');
do $$ begin
 perform public.receive_mktr_ownership('offline-one','late-withdrawal',1,'lead.unassigned',
 '00000000-0000-4000-8000-000000000001',null);
 raise check_violation;
exception when raise_exception then null; end $$;
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000001","app_metadata":{"role":"agent"}}';
select pg_temp.check_result(not exists(select from leads where source_name='mktr'),'former agent cannot read replacement');
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000002","app_metadata":{"role":"agent"}}';
select pg_temp.check_result((select count(*)=2 from leads where source_name='mktr'),'new owner sees replacements only');
select pg_temp.check_result((select count(*)=3 from lead_activities where lead_id=current_setting('test.lead_id')::uuid),'activity retained');
-- A valid old JWT cannot bypass local deactivation or stale privilege.
reset role;
set local request.jwt.claims='{}';
update public.users set is_active=false where id='00000000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000002","app_metadata":{"role":"agent"}}';
select pg_temp.check_result(not exists(select from leads where source_name='mktr'),'disabled owner denied');
select pg_temp.check_result(not exists(select from lead_activities where lead_id=current_setting('test.lead_id')::uuid),
 'disabled history denied');
do $$ begin
 perform public.update_lead_status_with_activity(current_setting('test.lead_id')::uuid,'won','new',auth.uid());
 raise exception 'Inactive owner changed lead';
exception when insufficient_privilege then null; end $$;
reset role;
set local request.jwt.claims='{}';
update public.users set is_active=true where id='00000000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000001","app_metadata":{"role":"director"}}';
select pg_temp.check_result(not exists(select from leads where source_name='mktr'),'stale elevated token refused');
reset role;
set local request.jwt.claims='{"role":"service_role"}';

-- Replay the deletion order shared by delete-account and the admin app.
-- The original creator A no longer owns B's lead. Also cover a stale list
-- of IDs captured while A still owned a different imported record.
set local role service_role;
select public.receive_mktr_ownership('offline-late','initial',0,'lead.created',
 '00000000-0000-4000-8000-000000000001','{"full_name":"Initially assigned"}');
select public.receive_mktr_ownership('offline-current','current',0,'lead.created',
 '00000000-0000-4000-8000-000000000001','{"full_name":"Current"}');
insert into lead_activities (lead_id,user_id,type,description)
  values(current_setting('test.lead_id')::uuid,'00000000-0000-4000-8000-000000000002','note','Replacement note'),
        (current_setting('test.lead_id')::uuid,'00000000-0000-4000-8000-000000000001','note','Departing note');
update users set is_active=false where id='00000000-0000-4000-8000-000000000001';
create temporary table captured on commit drop as
 select id from public.leads where assigned_to='00000000-0000-4000-8000-000000000001'
   or created_by='00000000-0000-4000-8000-000000000001';
select public.receive_mktr_ownership('offline-late','later',1,'lead.assigned',
 '00000000-0000-4000-8000-000000000002','{"full_name":"Replacement"}');
delete from lead_activities where lead_id in (select id from captured);
delete from leads where id in (select id from captured);
delete from notifications where user_id='00000000-0000-4000-8000-000000000001';
delete from lead_activities where user_id='00000000-0000-4000-8000-000000000001';
delete from users where id='00000000-0000-4000-8000-000000000001';
reset role;
delete from auth.users where id='00000000-0000-4000-8000-000000000001';
select pg_temp.check_result(not exists(select from public.users where id='00000000-0000-4000-8000-000000000001'),
 'creator physically removed');
select pg_temp.check_result(not exists(select from public.leads where source_name='offline'),'normal cleanup');
select pg_temp.check_result((select assigned_to is null and created_by is null from leads where external_id='offline-current'),
 'former sole owner detached');
select pg_temp.check_result((select count(*)=1 from lead_activities a join leads l on a.lead_id=l.id
 where l.external_id='offline-current' and a.user_id is null), 'sole owner attribution detached');
do $$ begin
 insert into public.leads(assigned_to,created_by,full_name) values ('00000000-0000-4000-8000-000000000002',null,'Other');
 raise exception 'Non-MKTR creator constraint lost';
exception when check_violation then null; end $$;
select pg_temp.check_result((select count(*)=2 from public.leads where external_id in ('offline-one','offline-late')
 and created_by is null and assigned_to='00000000-0000-4000-8000-000000000002'),'new owner preserved');
select pg_temp.check_result(not exists(select from lead_activities where description='Departing note'),'private note removed');
select pg_temp.check_result((select revision=1 and phase=1 from public.mktr_lead_receipts where external_id='offline-one'),
 'receipt preserved');
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000002","app_metadata":{"role":"agent"}}';
select pg_temp.check_result((select count(*)=4 from lead_activities where lead_id=current_setting('test.lead_id')::uuid),
 'replacement reads history after deletion');
select pg_temp.check_result(exists(select from lead_activities where description='Replacement note'),'replacement note preserved');
reset role;
rollback;
\echo PASS ownership, precedence, legacy transition, RLS and rollback
