-- Run via psql -f against the disposable local database, never a hosted project.
\set ON_ERROR_STOP on
begin;
set local statement_timeout = '4s';
set local lock_timeout = '1s';
do $$ begin
 if current_database()<>'replay' or inet_server_addr() is not null then
   raise exception 'Requires isolated offline migration replay';
 end if;
end $$;
grant select,update on public.notifications to authenticated;
grant select on public.leads to authenticated;
insert into auth.users(id) select ('00000000-0000-4000-8000-00000000000'||i)::uuid from generate_series(1,3) i;
insert into public.users(id,role,full_name) values
 ('00000000-0000-4000-8000-000000000001','agent','Test A'),
 ('00000000-0000-4000-8000-000000000002','agent','Test B'),
 ('00000000-0000-4000-8000-000000000003','manager','Test Team')
on conflict(id) do update set role=excluded.role,is_active=true;
update public.users set reports_to='00000000-0000-4000-8000-000000000003'
 where id='00000000-0000-4000-8000-000000000001';
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'Failed %',label; end if; end; $$;
select public.receive_mktr_ownership('offline-inbox','first',0,'lead.created',
 '00000000-0000-4000-8000-000000000001','{"full_name":"Private Fixture"}');
select set_config('test.inbox_lead',(select id::text from public.leads where external_id='offline-inbox'),true);
-- Simulate old rows exactly, including an embedded name no longer used on new assignments.
insert into public.notifications(user_id,type,title,body,data)
select '00000000-0000-4000-8000-000000000001', 'new_lead', 'Legacy', 'Existing', d
 from (values(jsonb_build_object('leadId',current_setting('test.inbox_lead'))),
             (jsonb_build_object('lead_id',upper(current_setting('test.inbox_lead')))),
             (jsonb_build_object('route','/(tabs)/leads/'||current_setting('test.inbox_lead')||'?test=yes'))) v(d);
update public.notifications set data=data||'{"leadName":"Private Fixture"}'::jsonb where title='Legacy';
insert into public.leads(created_by,assigned_to,full_name,source_name)
values ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002','Other','ordinary');
insert into public.notifications(user_id,type,title,body,data)
select '00000000-0000-4000-8000-000000000001','lead_reassigned','Ordinary','Ordinary',jsonb_build_object('leadId',id)
 from public.leads where source_name='ordinary';
insert into public.notifications(user_id,type,title,body,data)
select '00000000-0000-4000-8000-000000000003','lead_stale','Reminder','Private Fixture',
       jsonb_build_object('leadId',id,'leadName',full_name,'lead_name',full_name)
  from public.leads where external_id='offline-inbox';
select pg_temp.expect(exists(select from public.notifications where title='Reminder'
   and body='An MKTR lead needs a follow-up.' and not (data ?| array['leadName','lead_name']) and data ? 'leadId'),
   'legacy push payload cleared before dispatch');
select pg_temp.expect(not has_schema_privilege('authenticated','mktr_notice_guard','usage')
 and not has_function_privilege('anon','mktr_notice_guard.visible(uuid)','execute'),'private guard');
update public.leads set status='won' where external_id='offline-inbox';
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000001","app_metadata":{"role":"agent"}}';
select pg_temp.expect((select count(*)=3 from public.notifications where title='Legacy'),'owner still has linked notices');
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000003","app_metadata":{"role":"manager"}}';
select pg_temp.expect((select count(*)=1 from public.notifications where type='lead_milestone'),'manager still has milestone');
reset role;
set local request.jwt.claims='{}';
select public.receive_mktr_ownership('offline-inbox','drop',1,'lead.unassigned',
 '00000000-0000-4000-8000-000000000001',null);
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000001","app_metadata":{"role":"agent"}}';
select pg_temp.expect(not exists(select from public.notifications where title='Legacy' or type='new_lead'),'withdrawal hides previous alerts');
select pg_temp.expect(exists(select from public.notifications where title='Ordinary'),'ordinary notice remains');
select pg_temp.expect(exists(select from public.notifications where title='Lead removed'),'removal notice remains');
update public.notifications set is_read=true where user_id=auth.uid();
select pg_temp.expect(exists(select from public.notifications where title='Ordinary' and is_read),'ordinary read receipts still work');
reset role;
set local request.jwt.claims='{}';
select public.receive_mktr_ownership('offline-inbox','second',1,'lead.assigned',
 '00000000-0000-4000-8000-000000000002','{"full_name":"Replacement Fixture"}');
select pg_temp.expect((select count(*)=3 from public.notifications where title='Legacy' and not is_read and data ? 'leadName'),
 'history preserved untouched');
select pg_temp.expect(not exists(select from public.notifications where type='lead_milestone' and body like '%Private Fixture%'),
 'private milestone body');
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000001","app_metadata":{"role":"agent"}}';
select pg_temp.expect(not exists(select from public.notifications where data ? 'leadName' or type='new_lead'),'former owner cannot read');
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000003","app_metadata":{"role":"manager"}}';
select pg_temp.expect(not exists(select from public.notifications where type in ('lead_milestone','lead_stale')),'old manager cannot read');
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000002","app_metadata":{"role":"agent"}}';
select pg_temp.expect((select count(*)=1 from public.notifications where type='new_lead'),'new owner has their own notice');
reset role;
set local request.jwt.claims='{}';
update public.users set is_active=false where id='00000000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claims='{"sub":"00000000-0000-4000-8000-000000000002","app_metadata":{"role":"agent"}}';
select pg_temp.expect(not exists(select from public.notifications where type='new_lead'),'deactivated owner denied');
reset role;
rollback;
\echo PASS notice access, private messages, ordinary notices, unread status, and rollback
