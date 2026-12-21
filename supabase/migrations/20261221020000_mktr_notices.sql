-- An old notification can contain the name in the message or JSON even
-- when its deep link no longer opens. Leave history in place. The ordinary
-- recipient policy still applies and unrelated notifications are unchanged.
set local lock_timeout = '3s';
create schema mktr_notice_guard;
revoke all on schema mktr_notice_guard from public, anon, authenticated, service_role;

-- Older clients used either leadId, lead_id or a route. Check all supplied
-- links, including conflicting links. Invalid fields must never abort a list.
create function mktr_notice_guard.links(payload jsonb)
returns setof uuid language sql immutable strict set search_path='' as $$
  select distinct case
    when raw ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then raw::uuid end
  from (values (payload->>'leadId'), (payload->>'lead_id'),
               (substring(payload->>'route' from '/leads/([^/?#]+)'))) link(raw)
  where raw is not null
$$;
revoke all on function mktr_notice_guard.links(jsonb) from public, anon, authenticated, service_role;

-- Only check an existing notice addressed to this session. No arbitrary
-- lead lookup or result rows are exposed to the app. A definer is needed to
-- distinguish a hidden import from a historic non-MKTR notification.
create function mktr_notice_guard.visible(notice_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (
    select from public.notifications n
    where n.id=notice_id and n.user_id=auth.uid()
      and not exists (
        select from mktr_notice_guard.links(n.data) k(lead_id)
        join public.leads l on l.id=k.lead_id
        where l.source_name='mktr' and
              (l.assigned_to is null or public.mktr_lead_access(l.assigned_to) is not true)
      )
  )
$$;
revoke all on function mktr_notice_guard.visible(uuid) from public, anon, authenticated, service_role;
grant execute on function mktr_notice_guard.visible(uuid) to authenticated;
create policy mktr_notice_access on public.notifications as restrictive for all to authenticated
  using (case when data ?| array['leadId','lead_id'] or data->>'route' like '%/leads/%'
              then mktr_notice_guard.visible(id) else true end)
  with check (true);

-- The push dispatcher receives the row immediately after INSERT. Remove
-- names from the JSON payload and milestone/reminder text before that hook.
create function mktr_notice_guard.sanitize() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if exists (select from mktr_notice_guard.links(new.data) k(lead_id)
             join public.leads l on l.id=k.lead_id where l.source_name='mktr') then
    new.data := new.data - 'leadName' - 'lead_name';
    if new.type='lead_milestone' then
      new.body := 'An MKTR lead reached a milestone.';
    elsif new.type='lead_stale' and coalesce(new.body,'') !~ '^An MKTR lead has had no activity for [0-9]+ days$' then
      new.body := 'An MKTR lead needs a follow-up.';
    elsif new.type in ('lead_reassigned','lead_reassigned_global') then
      new.body := 'An MKTR lead changed assignment.';
    end if;
  end if;
  return new;
end $$;
revoke all on function mktr_notice_guard.sanitize() from public, anon, authenticated, service_role;
create trigger mktr_private_notice before insert on public.notifications for each row
  when (new.data ?| array['leadId','lead_id'] or new.data->>'route' like '%/leads/%')
  execute function mktr_notice_guard.sanitize();
