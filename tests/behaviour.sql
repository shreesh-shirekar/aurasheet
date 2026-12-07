-- Behaviour tests for the AuraSheet voting rules. Run via tests/run.sh.
\set ON_ERROR_STOP 1

create or replace function pg_temp.check(cond boolean, msg text) returns void language plpgsql as $$
begin if not coalesce(cond, false) then raise exception 'FAILED: %', msg; end if; end $$;

create or replace function pg_temp.fails(sql text, expect text) returns void language plpgsql as $$
begin
  execute sql;
  raise exception 'FAILED: expected error "%" from %', expect, sql;
exception when others then
  if sqlerrm not like '%' || expect || '%' then raise exception 'FAILED: got "%" expected "%"', sqlerrm, expect; end if;
end $$;

-- Five sign-ups: A (first => admin), B, C, D, E
insert into auth.users (id, email, raw_user_meta_data) values
  ('00000000-0000-0000-0000-00000000000a', 'a@x.com', '{"display_name":"Alice"}'),
  ('00000000-0000-0000-0000-00000000000b', 'b@x.com', '{"display_name":"Bob"}'),
  ('00000000-0000-0000-0000-00000000000c', 'c@x.com', '{}'),
  ('00000000-0000-0000-0000-00000000000d', 'd@x.com', '{"display_name":"Dan"}'),
  ('00000000-0000-0000-0000-00000000000e', 'e@x.com', '{"display_name":"Eve"}');

select pg_temp.check((select status = 'active' and is_admin from profiles where display_name = 'Alice'), 'first user is active admin');
select pg_temp.check((select count(*) = 4 from profiles where status = 'pending'), 'others pending');
select pg_temp.check((select display_name = 'c' from profiles where id = '00000000-0000-0000-0000-00000000000c'), 'name falls back to email');
select pg_temp.check((select count(*) = 4 from notifications where user_id = '00000000-0000-0000-0000-00000000000a'), 'admin notified of sign-ups');

-- Pending user can't see others or propose
set role authenticated; set test.uid = '00000000-0000-0000-0000-00000000000b';
select pg_temp.check((select count(*) = 1 from profiles), 'pending sees only self');
select pg_temp.fails($$select create_proposal('00000000-0000-0000-0000-00000000000a', 5, 'x')$$, 'Only active members');
select pg_temp.fails($$select admin_set_member('00000000-0000-0000-0000-00000000000c', 'active')$$, 'Admins only');
-- Direct writes are blocked
select pg_temp.fails($$update profiles set aura = 999 where id = auth.uid()$$, 'permission denied');
select pg_temp.fails($$insert into votes values (1, auth.uid(), true)$$, 'permission denied');
reset role;

-- Admin approves B, C, D (E stays pending for now)
set role authenticated; set test.uid = '00000000-0000-0000-0000-00000000000a';
select admin_set_member('00000000-0000-0000-0000-00000000000b', 'active');
select admin_set_member('00000000-0000-0000-0000-00000000000c', 'active');
select admin_set_member('00000000-0000-0000-0000-00000000000d', 'active');
select pg_temp.fails($$select admin_set_member('00000000-0000-0000-0000-00000000000a', 'disabled')$$, 'own membership');
reset role;
select pg_temp.check((select count(*) = 4 from profiles where status = 'active'), '4 active');

-- Make activation times strictly earlier than the proposals below
update profiles set activated_at = now() - interval '1 hour' where status = 'active';

-- Proposal 1: Alice proposes +10 for Bob. Eligible = A, C, D = 3, need 2.
set role authenticated; set test.uid = '00000000-0000-0000-0000-00000000000a';
select pg_temp.fails($$select create_proposal('00000000-0000-0000-0000-00000000000a', 5, 'me')$$, 'yourself');
select pg_temp.fails($$select create_proposal('00000000-0000-0000-0000-00000000000b', 5, 'x', array['someoneelse/pic.jpg'])$$, 'uploaded by the proposer');
select create_proposal('00000000-0000-0000-0000-00000000000b', 10, 'Carried the group project', array['00000000-0000-0000-0000-00000000000a/p.jpg']) as p1 \gset
reset role;
select pg_temp.check((select status = 'open' and eligible_voters = 3 and approvals = 1 from proposals where id = :p1), 'p1 open, 3 eligible, auto-approve');
select pg_temp.check((select count(*) = 1 from notifications where user_id = '00000000-0000-0000-0000-00000000000b' and title like 'Someone proposed +10%'), 'target told');
select pg_temp.check((select count(*) = 2 from notifications where title like 'Vote: +10 aura for Bob'), 'C and D asked to vote');

-- Bob (target) cannot vote; Carol approves => approved (2 of 3)
set role authenticated; set test.uid = '00000000-0000-0000-0000-00000000000b';
select pg_temp.fails(format('select cast_vote(%s, true)', :p1), 'your own aura');
set test.uid = '00000000-0000-0000-0000-00000000000c';
select pg_temp.check((select cast_vote(:p1, true) = 'approved'), 'p1 approved by majority');
set test.uid = '00000000-0000-0000-0000-00000000000d';
select pg_temp.fails(format('select cast_vote(%s, false)', :p1), 'already approved');
reset role;
select pg_temp.check((select aura = 10 from profiles where display_name = 'Bob'), 'Bob has 10 aura');
select pg_temp.check((select count(*) = 4 from notifications where title like '%+10 aura (approved)' or title = 'You gained 10 aura'), 'everyone told of outcome');

-- Proposal 2: Bob proposes -20 for Dan. Eligible = A, B, C = 3. Two rejections => rejected.
set role authenticated; set test.uid = '00000000-0000-0000-0000-00000000000b';
select create_proposal('00000000-0000-0000-0000-00000000000d', -20, 'Ate my fries') as p2 \gset
set test.uid = '00000000-0000-0000-0000-00000000000a';
select pg_temp.check((select cast_vote(:p2, false) = 'open'), 'p2 still open at 1-1');
select pg_temp.fails(format('select cast_vote(%s, true)', :p2), 'already voted');
set test.uid = '00000000-0000-0000-0000-00000000000c';
select pg_temp.check((select cast_vote(:p2, false) = 'rejected'), 'p2 rejected');
reset role;
select pg_temp.check((select aura = 0 from profiles where display_name = 'Dan'), 'Dan unchanged');

-- Proposal 3 with an even electorate: Carol proposes +5 for Alice. Eligible = B, C, D = 3.
-- Now activate Eve AFTER the proposal: she must not be able to vote on it.
set role authenticated; set test.uid = '00000000-0000-0000-0000-00000000000c';
select create_proposal('00000000-0000-0000-0000-00000000000a', 5, 'Nice hat') as p3 \gset
set test.uid = '00000000-0000-0000-0000-00000000000a';
select admin_set_member('00000000-0000-0000-0000-00000000000e', 'active');
set test.uid = '00000000-0000-0000-0000-00000000000e';
select pg_temp.fails(format('select cast_vote(%s, true)', :p3), 'joined after');
-- Proposal 4 now has 4 eligible voters (A,B,C,E for target D) -> need 3; 2-2 tie => rejected
set test.uid = '00000000-0000-0000-0000-00000000000e';
select create_proposal('00000000-0000-0000-0000-00000000000d', 7, 'Tie test') as p4 \gset
reset role;
select pg_temp.check((select eligible_voters = 4 from proposals where id = :p4), 'p4 has 4 eligible');
update profiles set activated_at = activated_at - interval '2 hours' where display_name = 'Eve';
set role authenticated;
set test.uid = '00000000-0000-0000-0000-00000000000a'; select cast_vote(:p4, true);
set test.uid = '00000000-0000-0000-0000-00000000000b'; select cast_vote(:p4, false);
set test.uid = '00000000-0000-0000-0000-00000000000c';
select pg_temp.check((select cast_vote(:p4, false) = 'rejected'), 'tie 2-2 rejected');

-- Cancel: only proposer or admin
set test.uid = '00000000-0000-0000-0000-00000000000d';
select pg_temp.fails(format('select cancel_proposal(%s)', :p3), 'Only the proposer');
set test.uid = '00000000-0000-0000-0000-00000000000c';
select cancel_proposal(:p3);
reset role;
select pg_temp.check((select status = 'cancelled' from proposals where id = :p3), 'p3 cancelled');

-- Notifications: user sees only own, can mark read but not edit title
set role authenticated; set test.uid = '00000000-0000-0000-0000-00000000000b';
select pg_temp.check((select bool_and(user_id = auth.uid()) from notifications), 'only own notifications');
update notifications set read = true;
select pg_temp.fails($$update notifications set title = 'hacked'$$, 'permission denied');

-- Push: no subscription => no HTTP call; with one => call queued
select save_push_subscription('https://push.example/abc', 'key', 'auth');
reset role;
insert into private.config values ('push_function_url', 'https://proj.supabase.co/functions/v1/push'), ('push_secret', 's3cret');
select count(*) as before from net.calls \gset
select private.notify('00000000-0000-0000-0000-00000000000c', 'hi', '', '#/');
select pg_temp.check((select count(*) = :before from net.calls), 'no push without subscription');
select private.notify('00000000-0000-0000-0000-00000000000b', 'hi', 'there', '#/');
select pg_temp.check((select count(*) = :before + 1 and bool_or(headers->>'x-push-secret' = 's3cret') from net.calls), 'push queued');

-- Anonymous users see nothing and can call nothing
set role anon; set test.uid = '';
select pg_temp.fails($$select * from profiles$$, 'permission denied');
select pg_temp.fails($$select cast_vote(1, true)$$, 'permission denied');
reset role;

-- Storage policy shape: folder check
select pg_temp.check((storage.foldername('abc/def.jpg'))[1] = 'abc', 'foldername stub');
