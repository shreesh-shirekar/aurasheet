-- =====================================================================
-- AuraSheet database setup
-- Paste this whole file into Supabase > SQL Editor and press Run, once.
-- It is safe to re-run: it drops and recreates functions/policies but
-- keeps your data.
-- =====================================================================

create extension if not exists pg_net with schema extensions;

create schema if not exists private;
revoke all on schema private from public;

-- ---------------------------------------------------------------------
-- Settings used to trigger push notifications (filled in setup step 5).
-- ---------------------------------------------------------------------
create table if not exists private.config (
  key   text primary key,
  value text not null
);

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------
create table if not exists public.profiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  display_name  text not null check (char_length(display_name) between 1 and 40),
  aura          integer not null default 0,
  status        text not null default 'pending' check (status in ('pending','active','disabled')),
  is_admin      boolean not null default false,
  activated_at  timestamptz,
  created_at    timestamptz not null default now()
);

create table if not exists public.proposals (
  id               bigint generated always as identity primary key,
  proposer_id      uuid not null references public.profiles(id) on delete cascade,
  target_id        uuid not null references public.profiles(id) on delete cascade,
  amount           integer not null check (amount <> 0 and abs(amount) <= 1000000),
  reason           text not null check (char_length(reason) between 1 and 1000),
  image_paths      text[] not null default '{}' check (cardinality(image_paths) <= 4),
  status           text not null default 'open' check (status in ('open','approved','rejected','cancelled')),
  eligible_voters  integer not null check (eligible_voters > 0),
  approvals        integer not null default 0,
  rejections       integer not null default 0,
  created_at       timestamptz not null default now(),
  resolved_at      timestamptz
);
create index if not exists proposals_status_idx on public.proposals(status, created_at desc);
create index if not exists proposals_target_idx on public.proposals(target_id, created_at desc);

create table if not exists public.votes (
  proposal_id  bigint not null references public.proposals(id) on delete cascade,
  voter_id     uuid not null references public.profiles(id) on delete cascade,
  approve      boolean not null,
  created_at   timestamptz not null default now(),
  primary key (proposal_id, voter_id)
);

create table if not exists public.notifications (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references public.profiles(id) on delete cascade,
  title        text not null,
  body         text not null default '',
  url          text not null default '#/',
  read         boolean not null default false,
  created_at   timestamptz not null default now()
);
create index if not exists notifications_user_idx on public.notifications(user_id, created_at desc);

create table if not exists public.push_subscriptions (
  endpoint     text primary key,
  user_id      uuid not null references public.profiles(id) on delete cascade,
  p256dh       text not null,
  auth         text not null,
  created_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------
create or replace function public.is_active_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and status = 'active');
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and status = 'active' and is_admin);
$$;

create or replace function private.notify(p_user uuid, p_title text, p_body text, p_url text)
returns void language sql security definer set search_path = public as $$
  insert into notifications(user_id, title, body, url) values (p_user, p_title, coalesce(p_body, ''), coalesce(p_url, '#/'));
$$;

create or replace function private.fmt_amount(p_amount int) returns text
language sql immutable as $$
  select case when p_amount > 0 then '+' || p_amount else p_amount::text end;
$$;

-- ---------------------------------------------------------------------
-- New sign-ups get a profile. The very first account becomes the admin
-- and is active straight away; everyone else waits for an admin.
-- ---------------------------------------------------------------------
create or replace function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_first boolean;
  v_name  text;
begin
  perform pg_advisory_xact_lock(4242);
  select not exists (select 1 from profiles) into v_first;
  v_name := left(coalesce(nullif(trim(new.raw_user_meta_data->>'display_name'), ''), split_part(new.email, '@', 1), 'Player'), 40);

  insert into profiles (id, display_name, status, is_admin, activated_at)
  values (new.id, v_name,
          case when v_first then 'active' else 'pending' end,
          v_first,
          case when v_first then now() end);

  if not v_first then
    perform private.notify(p.id, 'New sign-up waiting', v_name || ' wants to join AuraSheet.', '#/admin')
    from profiles p where p.is_admin and p.status = 'active';
  end if;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();

-- ---------------------------------------------------------------------
-- Voting
--
-- Rule: when a proposal is created, the eligible voters are every active
-- member except the target (the proposer counts and automatically votes
-- "approve"). The proposal is APPROVED as soon as approvals are more than
-- half of eligible voters, and REJECTED as soon as that can no longer
-- happen (so a tie is a rejection). Members who join later can't vote on
-- proposals that were already open. Votes are final.
-- ---------------------------------------------------------------------
create or replace function private.tally(p_id bigint) returns void
language plpgsql security definer set search_path = public as $$
declare
  p       proposals;
  v_a     int;
  v_r     int;
  v_need  int;
  v_tname text;
  v_pname text;
begin
  select * into p from proposals where id = p_id for update;
  if p.status <> 'open' then return; end if;

  select count(*) filter (where approve), count(*) filter (where not approve)
    into v_a, v_r from votes where proposal_id = p_id;
  v_need := p.eligible_voters / 2 + 1;

  select display_name into v_tname from profiles where id = p.target_id;
  select display_name into v_pname from profiles where id = p.proposer_id;

  if v_a >= v_need then
    update proposals set approvals = v_a, rejections = v_r, status = 'approved', resolved_at = now() where id = p_id;
    update profiles set aura = aura + p.amount where id = p.target_id;
    perform private.notify(m.id,
      case when m.id = p.target_id
           then 'You ' || case when p.amount > 0 then 'gained ' else 'lost ' end || abs(p.amount) || ' aura'
           else v_tname || ' ' || private.fmt_amount(p.amount) || ' aura (approved)' end,
      p.reason, '#/proposal/' || p.id)
    from profiles m where m.status = 'active';
  elsif v_r > p.eligible_voters - v_need then
    update proposals set approvals = v_a, rejections = v_r, status = 'rejected', resolved_at = now() where id = p_id;
    perform private.notify(m.id,
      'Rejected: ' || private.fmt_amount(p.amount) || ' aura for ' || v_tname,
      p.reason, '#/proposal/' || p.id)
    from profiles m where m.id in (p.proposer_id, p.target_id);
  else
    update proposals set approvals = v_a, rejections = v_r where id = p_id;
  end if;
end $$;

create or replace function public.create_proposal(p_target uuid, p_amount int, p_reason text, p_images text[] default '{}')
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_me       profiles;
  v_target   profiles;
  v_eligible int;
  v_id       bigint;
  v_status   text;
begin
  select * into v_me from profiles where id = auth.uid() and status = 'active';
  if not found then raise exception 'Only active members can make proposals'; end if;
  select * into v_target from profiles where id = p_target and status = 'active';
  if not found then raise exception 'That player is not an active member'; end if;
  if v_target.id = v_me.id then raise exception 'You cannot propose aura for yourself'; end if;
  if coalesce(p_amount, 0) = 0 then raise exception 'Amount cannot be zero'; end if;
  if exists (select 1 from unnest(coalesce(p_images, '{}')) img where img not like v_me.id::text || '/%') then
    raise exception 'Images must be uploaded by the proposer';
  end if;

  select count(*) into v_eligible from profiles where status = 'active' and id <> p_target;

  insert into proposals (proposer_id, target_id, amount, reason, image_paths, eligible_voters)
  values (v_me.id, p_target, p_amount, trim(p_reason), coalesce(p_images, '{}'), v_eligible)
  returning id into v_id;

  insert into votes (proposal_id, voter_id, approve) values (v_id, v_me.id, true);
  perform private.tally(v_id);

  select status into v_status from proposals where id = v_id;
  if v_status = 'open' then
    perform private.notify(m.id,
      'Vote: ' || private.fmt_amount(p_amount) || ' aura for ' || v_target.display_name,
      v_me.display_name || ': ' || trim(p_reason), '#/proposal/' || v_id)
    from profiles m where m.status = 'active' and m.id not in (v_me.id, p_target);
    perform private.notify(p_target,
      'Someone proposed ' || private.fmt_amount(p_amount) || ' aura for you',
      trim(p_reason), '#/proposal/' || v_id);
  end if;
  return v_id;
end $$;

create or replace function public.cast_vote(p_proposal bigint, p_approve boolean)
returns text language plpgsql security definer set search_path = public as $$
declare
  p    proposals;
  v_me profiles;
begin
  select * into v_me from profiles where id = auth.uid() and status = 'active';
  if not found then raise exception 'Only active members can vote'; end if;
  select * into p from proposals where id = p_proposal for update;
  if not found then raise exception 'Proposal not found'; end if;
  if p.status <> 'open' then raise exception 'This proposal is already %', p.status; end if;
  if p.target_id = v_me.id then raise exception 'You cannot vote on your own aura'; end if;
  if v_me.activated_at > p.created_at then raise exception 'You joined after this proposal was made'; end if;
  if exists (select 1 from votes where proposal_id = p_proposal and voter_id = v_me.id) then
    raise exception 'You already voted';
  end if;

  insert into votes (proposal_id, voter_id, approve) values (p_proposal, v_me.id, p_approve);
  perform private.tally(p_proposal);
  return (select status from proposals where id = p_proposal);
end $$;

create or replace function public.cancel_proposal(p_proposal bigint)
returns void language plpgsql security definer set search_path = public as $$
declare p proposals;
begin
  select * into p from proposals where id = p_proposal for update;
  if not found then raise exception 'Proposal not found'; end if;
  if p.status <> 'open' then raise exception 'This proposal is already %', p.status; end if;
  if p.proposer_id <> auth.uid() and not public.is_admin() then
    raise exception 'Only the proposer or an admin can cancel';
  end if;
  update proposals set status = 'cancelled', resolved_at = now() where id = p_proposal;
end $$;

-- ---------------------------------------------------------------------
-- Profile + admin
-- ---------------------------------------------------------------------
create or replace function public.update_my_name(p_name text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if char_length(trim(coalesce(p_name, ''))) not between 1 and 40 then
    raise exception 'Name must be 1-40 characters';
  end if;
  update profiles set display_name = trim(p_name) where id = auth.uid();
end $$;

create or replace function public.admin_set_member(p_user uuid, p_status text default null, p_is_admin boolean default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_old profiles;
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  if p_user = auth.uid() then raise exception 'You cannot change your own membership'; end if;
  if p_status is not null and p_status not in ('pending','active','disabled') then
    raise exception 'Bad status';
  end if;
  select * into v_old from profiles where id = p_user for update;
  if not found then raise exception 'Member not found'; end if;

  update profiles set
    status       = coalesce(p_status, status),
    is_admin     = coalesce(p_is_admin, is_admin),
    activated_at = case when p_status = 'active' and v_old.status <> 'active' then now() else activated_at end
  where id = p_user;

  if p_status = 'active' and v_old.status <> 'active' then
    perform private.notify(p_user, 'Welcome to AuraSheet!', 'An admin approved your account. Go farm some aura.', '#/');
  end if;
end $$;

-- ---------------------------------------------------------------------
-- Push subscriptions + delivery
-- ---------------------------------------------------------------------
create or replace function public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  insert into push_subscriptions (endpoint, user_id, p256dh, auth)
  values (p_endpoint, auth.uid(), p_p256dh, p_auth)
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth;
end $$;

create or replace function private.push_notification() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_url    text;
  v_secret text;
begin
  if not exists (select 1 from push_subscriptions where user_id = new.user_id) then return new; end if;
  select value into v_url from private.config where key = 'push_function_url';
  select value into v_secret from private.config where key = 'push_secret';
  if v_url is null or v_secret is null then return new; end if;

  perform net.http_post(
    url     := v_url,
    body    := jsonb_build_object('user_id', new.user_id, 'title', new.title, 'body', new.body, 'url', new.url, 'id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', v_secret)
  );
  return new;
end $$;

drop trigger if exists on_notification_push on public.notifications;
create trigger on_notification_push
  after insert on public.notifications
  for each row execute function private.push_notification();

-- ---------------------------------------------------------------------
-- Row level security and privileges
-- ---------------------------------------------------------------------
alter table public.profiles           enable row level security;
alter table public.proposals          enable row level security;
alter table public.votes              enable row level security;
alter table public.notifications      enable row level security;
alter table public.push_subscriptions enable row level security;

revoke all on public.profiles, public.proposals, public.votes, public.notifications, public.push_subscriptions from anon, authenticated;
grant select on public.profiles, public.proposals, public.votes to authenticated;
grant select, delete on public.notifications, public.push_subscriptions to authenticated;
grant update (read) on public.notifications to authenticated;

drop policy if exists "see members" on public.profiles;
create policy "see members" on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_active_member());

drop policy if exists "members see proposals" on public.proposals;
create policy "members see proposals" on public.proposals for select to authenticated
  using (public.is_active_member());

drop policy if exists "members see votes" on public.votes;
create policy "members see votes" on public.votes for select to authenticated
  using (public.is_active_member());

drop policy if exists "own notifications read" on public.notifications;
create policy "own notifications read" on public.notifications for select to authenticated using (user_id = auth.uid());
drop policy if exists "own notifications update" on public.notifications;
create policy "own notifications update" on public.notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "own notifications delete" on public.notifications;
create policy "own notifications delete" on public.notifications for delete to authenticated using (user_id = auth.uid());

drop policy if exists "own push subs read" on public.push_subscriptions;
create policy "own push subs read" on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
drop policy if exists "own push subs delete" on public.push_subscriptions;
create policy "own push subs delete" on public.push_subscriptions for delete to authenticated using (user_id = auth.uid());

revoke execute on function public.create_proposal(uuid, int, text, text[]) from public, anon;
revoke execute on function public.cast_vote(bigint, boolean) from public, anon;
revoke execute on function public.cancel_proposal(bigint) from public, anon;
revoke execute on function public.update_my_name(text) from public, anon;
revoke execute on function public.admin_set_member(uuid, text, boolean) from public, anon;
revoke execute on function public.save_push_subscription(text, text, text) from public, anon;
grant execute on function public.create_proposal(uuid, int, text, text[]) to authenticated;
grant execute on function public.cast_vote(bigint, boolean) to authenticated;
grant execute on function public.cancel_proposal(bigint) to authenticated;
grant execute on function public.update_my_name(text) to authenticated;
grant execute on function public.admin_set_member(uuid, text, boolean) to authenticated;
grant execute on function public.save_push_subscription(text, text, text) to authenticated;

-- ---------------------------------------------------------------------
-- Image storage (private bucket; only active members can see images)
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('proposal-images', 'proposal-images', false, 5242880, array['image/jpeg','image/png','image/webp','image/gif'])
on conflict (id) do nothing;

drop policy if exists "members read proposal images" on storage.objects;
create policy "members read proposal images" on storage.objects for select to authenticated
  using (bucket_id = 'proposal-images' and public.is_active_member());

drop policy if exists "members upload proposal images" on storage.objects;
create policy "members upload proposal images" on storage.objects for insert to authenticated
  with check (bucket_id = 'proposal-images' and public.is_active_member()
              and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------------------------------------------------------------------
-- Live updates
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['profiles','proposals','votes','notifications'] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
