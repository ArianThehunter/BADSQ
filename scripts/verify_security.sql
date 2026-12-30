-- ============================================================================
-- BADSQ Platform — security verification suite (v8, post-migration 0033)
--
-- Run as `postgres` (Supabase SQL editor, or the MCP execute_sql tool).
-- Re-runnable: PART 1 rebuilds all fixtures from scratch.
--
-- THIS SUITE BUILDS ITS OWN DATA. It creates fixture participants, items and
-- researchers, asserts against them, and -- since v7 -- DELETES THEM AGAIN in
-- PART 17. It never reads real participant data and is safe to run against a
-- live database at any time, including an empty one.
--
-- Before v7 it cleaned up only at the START of a run and left its fixtures
-- behind at the end, so any database that had ever run it permanently held
-- fixture participants and responses -- rows indistinguishable from real data
-- in both CSV exports. PART 17 fixes that and asserts that it worked.
--
-- ---------------------------------------------------------------------------
-- v7 CHANGES vs v6 (post-0008). v6 had been correct when written and then
-- silently stopped being so: migrations 0010 and 0012 deliberately removed all
-- automatic scoring, and 0026 removed the rating-propagation behaviour for
-- good. v6 kept asserting the OLD contracts, so five of its assertions failed
-- on every run -- for correct reasons. A suite that always fails cannot
-- distinguish a real regression from its own backlog, which is the same trap
-- scripts/check_view_drift.sql was in until its allowlist was regenerated.
--
-- Five assertions REPLACED, not deleted -- each is now the inverse, asserting
-- the contract that actually holds:
--   PART 7  four format-specific "scored_by = system" assertions become ONE
--           block proving NOTHING is scored for ANY format, including the case
--           where the participant's answer DOES match the key. That case is
--           the whole point: a matching answer must still come back NULL.
--   PART 8  "a human rating propagates into responses.is_correct" becomes
--           "a human rating must NOT touch responses at all". This is the
--           load-bearing one -- it proves migration 0010's decision is really
--           in force rather than merely intended.
--
-- PART 16 is new and covers everything built since 0008 that had no coverage:
-- the tri-state verdicts, the export's answer key and option text, the
-- security_invoker property that stops the export leaking across participants,
-- the two row-doubling constraints, the second-rater rules, and the retention
-- schedule.
--
-- ---------------------------------------------------------------------------
-- v6 (post-0008): PART 15 added reliability_subsample_rate() and the random
-- assignment distribution. v5 (post-0007): PART 9's storage assertions were
-- rewritten to use INSERT ... RETURNING, because a bare INSERT does not
-- exercise the failure I1 actually was -- the old assertions passed right
-- through the entire time I1 existed. v4 (post-0006): PART 13 added H1's
-- PUBLIC-grant revoke and save_item_version(). Full history in git.
--
-- METHOD NOTE. Assertions that need a caller identity use the same mechanism
-- PostgREST and storage-api use internally:
--     set_config('role', 'authenticated', true)
--     set_config('request.jwt.claims', '{"sub":"<uid>","role":"authenticated"}', true)
-- so auth.uid() resolves exactly as it does for a real API request. This is a
-- faithful test of the POLICY, not of the HTTP transport; the anon-role HTTP path
-- is covered separately by scripts/verify-security.mjs.
--
-- Fixture identities:
--   P1    participant browser session 1  (anonymous auth user)
--   P2    participant browser session 2  (anonymous auth user)
--   UOUT  authenticated user NOT on the researchers allowlist
--   R1    authenticated user ON the allowlist, can_rate = can_manage_items = true
--   R2    second allowlisted rater, for the blind second-rating rules (0026)
--
-- Read results with:  select * from verify.results order by id;
-- ============================================================================


-- ============================================================================
-- PART 1 — fixtures and helpers
-- ============================================================================
drop schema if exists verify cascade;
create schema verify;

create table verify.results (
  id serial primary key, section text, assertion text, expected text, actual text, pass boolean
);
create table verify.ids (k text primary key, v uuid);
create table verify.sess (k text primary key, id uuid, code text);

insert into verify.ids (k, v) values
  ('P1','11111111-1111-4111-8111-111111111111'),
  ('P2','22222222-2222-4222-8222-222222222222'),
  ('UOUT','33333333-3333-4333-8333-333333333333'),
  ('R1','44444444-4444-4444-8444-444444444444'),
  ('R2','66666666-6666-4666-8666-666666666666'),
  ('RGONE','55555555-5555-4555-8555-555555555555'),
  ('IMCQ1','b0000000-0000-4000-8000-000000000001'),
  ('IMCQ2','b0000000-0000-4000-8000-000000000002'),
  ('INUM1','b0000000-0000-4000-8000-000000000003'),
  ('INUM2','b0000000-0000-4000-8000-000000000004'),
  ('IAUD','b0000000-0000-4000-8000-000000000005'),
  ('ID4','b0000000-0000-4000-8000-000000000006'),
  ('IMCQNK','b0000000-0000-4000-8000-000000000007'),
  ('INUMNK','b0000000-0000-4000-8000-000000000008'),
  ('IRETIRED','b0000000-0000-4000-8000-000000000009');

create or replace function verify.uid(p_k text) returns uuid
language sql stable as $fn$ select v from verify.ids where k = p_k $fn$;
create or replace function verify.sid(p_k text) returns uuid
language sql stable as $fn$ select id from verify.sess where k = p_k $fn$;
create or replace function verify.assert(
  p_section text, p_assertion text, p_expected text, p_actual text, p_pass boolean
) returns void language sql as $fn$
  insert into verify.results (section, assertion, expected, actual, pass)
  values (p_section, p_assertion, p_expected, p_actual, coalesce(p_pass, false));
$fn$;
create or replace function verify.become(p_uid uuid) returns void language sql as $fn$
  select set_config('role','authenticated',true),
         set_config('request.jwt.claims',
           json_build_object('sub',p_uid::text,'role','authenticated','aud','authenticated')::text,true);
$fn$;
create or replace function verify.become_anon() returns void language sql as $fn$
  select set_config('role','anon',true), set_config('request.jwt.claims','{"role":"anon"}',true);
$fn$;
create or replace function verify.unbecome() returns void language sql as $fn$
  select set_config('role','postgres',true), set_config('request.jwt.claims','',true);
$fn$;

grant usage on schema verify to anon, authenticated;
grant select, insert on verify.results to anon, authenticated;
grant usage, select on sequence verify.results_id_seq to anon, authenticated;
grant select on verify.ids, verify.sess to anon, authenticated;
grant execute on all functions in schema verify to anon, authenticated;

-- ---- clean any prior run (children first) ----
delete from audio_recordings where response_id in (
  select r.id from responses r join sessions s on s.id = r.session_id
  where s.auth_uid in (select v from verify.ids where k in ('P1','P2')));
delete from responses where session_id in (
  select id from sessions where auth_uid in (select v from verify.ids where k in ('P1','P2')));
-- DESTRUCTIVE BUG FIXED IN v7. This previously read:
--     delete from consent_records where assigned_code like 'BADSQ-%' ...
-- Every REAL participant code starts with 'BADSQ-', so running the suite
-- against a live database would silently delete every real consent record --
-- the parent-reported criterion indicators, unrecoverable. Scoped to the
-- fixture identities only, like every other line in this cleanup block.
delete from consent_records where participant_id in (
  select id from participants
  where created_by_auth_uid in (select v from verify.ids where k in ('P1','P2')));
delete from consent_records where assigned_code in (
  select assigned_code from sessions where auth_uid in (select v from verify.ids where k in ('P1','P2')));
update sessions set participant_id = null
  where auth_uid in (select v from verify.ids where k in ('P1','P2'));
delete from participants where created_by_auth_uid in (select v from verify.ids where k in ('P1','P2'));
delete from sessions where auth_uid in (select v from verify.ids where k in ('P1','P2'));
delete from item_options where item_id in (select v from verify.ids where k like 'I%');
delete from items where id in (select v from verify.ids where k like 'I%');
delete from researchers where email like '%@badsq-verify.test';
delete from auth.users where id in (select v from verify.ids where k in ('P1','P2','UOUT','R1','R2','RGONE'));

insert into researchers (email, can_rate, can_manage_items) values
  ('rater1@badsq-verify.test', true, true),
  ('rater2@badsq-verify.test', true, false);
insert into auth.users (id, instance_id, aud, role, email, is_anonymous, created_at, updated_at) values
  (verify.uid('P1'),'00000000-0000-0000-0000-000000000000','authenticated','authenticated',null,true,now(),now()),
  (verify.uid('P2'),'00000000-0000-0000-0000-000000000000','authenticated','authenticated',null,true,now(),now()),
  (verify.uid('UOUT'),'00000000-0000-0000-0000-000000000000','authenticated','authenticated','outsider@badsq-verify.test',false,now(),now()),
  (verify.uid('R1'),'00000000-0000-0000-0000-000000000000','authenticated','authenticated','rater1@badsq-verify.test',false,now(),now()),
  (verify.uid('R2'),'00000000-0000-0000-0000-000000000000','authenticated','authenticated','rater2@badsq-verify.test',false,now(),now());

-- Item bank fixtures. Bangla stimulus_text doubles as a Unicode round-trip probe.
-- IMCQNK / INUMNK are the NULL-answer-key hazard: scored items with no key.
-- IRETIRED is an inactive version, to prove the definer views still filter.
insert into items (id, item_code, version, domain, subdomain, response_format, stimulus_text,
                   instruction_audio_path, stimulus_audio_path,
                   is_instruction_replayable, is_stimulus_replayable, correct_answer,
                   scoring_mode, is_practice, is_scored, display_order, active) values
  (verify.uid('IMCQ1'),'VT.MCQ1',1,'2','2.1 Elision','MCQ_TAP','বাংলা শব্দ','instr/vt-mcq1.mp3','stim/vt-mcq1.mp3',true,true,null,'auto',false,true,10,true),
  (verify.uid('IMCQ2'),'VT.MCQ2',1,'2','2.1 Elision','MCQ_TAP','দ্বিতীয় প্রশ্ন','instr/vt-mcq2.mp3',null,true,true,null,'auto',false,true,20,true),
  (verify.uid('INUM1'),'VT.NUM1',1,'3','3.1 Digit span','NUMERIC_KEYPAD',null,null,null,true,false,'42','auto',false,true,30,true),
  (verify.uid('INUM2'),'VT.NUM2',1,'3','3.1 Digit span','NUMERIC_KEYPAD',null,null,null,true,false,'5','auto',false,true,40,true),
  (verify.uid('IAUD'), 'VT.AUD1',1,'5','5.2 Spoonerisms','AUDIO_RECORD',null,null,null,true,true,null,'human_rated',false,true,50,true),
  (verify.uid('ID4'),  'VT.D4',  1,'4','4.1 Rhyme','MCQ_TAP','ছন্দ',null,null,true,null,null,'auto',false,true,60,true),
  (verify.uid('IMCQNK'),'VT.MCQNK',1,'2','2.1 Elision','MCQ_TAP','কী উত্তর',null,null,true,true,null,'auto',false,true,70,true),
  (verify.uid('INUMNK'),'VT.NUMNK',1,'3','3.1 Digit span','NUMERIC_KEYPAD',null,null,null,true,false,null,'auto',false,true,80,true),
  (verify.uid('IRETIRED'),'VT.MCQ1',2,'2','2.1 Elision','MCQ_TAP','পুরনো সংস্করণ',null,null,true,true,null,'auto',false,true,90,false);

insert into item_options (item_id, option_key, option_text, is_correct) values
  (verify.uid('IMCQ1'),'A','সঠিক উত্তর',true),(verify.uid('IMCQ1'),'B','ভুল ১',false),
  (verify.uid('IMCQ1'),'C','ভুল ২',false),(verify.uid('IMCQ1'),'D','ভুল ৩',false),
  (verify.uid('IMCQ2'),'A','সঠিক উত্তর',true),(verify.uid('IMCQ2'),'B','ভুল ১',false),
  (verify.uid('IMCQ2'),'C','ভুল ২',false),(verify.uid('IMCQ2'),'D','ভুল ৩',false),
  (verify.uid('ID4'),'A','হ্যাঁ',true),(verify.uid('ID4'),'B','না',false),
  -- deliberately NO correct option on IMCQNK
  (verify.uid('IMCQNK'),'A','বিকল্প ক',false),(verify.uid('IMCQNK'),'B','বিকল্প খ',false),
  (verify.uid('IRETIRED'),'A','পুরনো',true);


-- ============================================================================
-- PART 2 — start_session()
-- ============================================================================
do $$
declare v_id uuid; v_code text; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P1'));
    select out_session_id, out_assigned_code into v_id, v_code from start_session();
    perform verify.unbecome();
    insert into verify.sess values ('S1', v_id, v_code);
    v_actual := 'session '||coalesce(v_id::text,'NULL')||', code '||coalesce(v_code,'NULL');
    v_pass := v_id is not null and v_code is not null;
  exception when others then perform verify.unbecome(); v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('start_session','start_session() as P1 still works after 0005 revoked direct INSERT',
    'returns session id + code', v_actual, v_pass);
end $$;

do $$
declare v_owner uuid; v_status text; v_code text; v_pass boolean;
begin
  select auth_uid, status, assigned_code into v_owner, v_status, v_code from sessions where id = verify.sid('S1');
  v_pass := v_owner = verify.uid('P1') and v_status='in_progress' and v_code = (select code from verify.sess where k='S1');
  perform verify.assert('start_session','session row created by start_session()',
    'owned by P1, in_progress, code persisted',
    'owner='||(v_owner=verify.uid('P1'))||', status='||coalesce(v_status,'NULL')||', code='||coalesce(v_code,'NULL'), v_pass);
end $$;

do $$
declare v_code text; v_pass boolean;
begin
  select code into v_code from verify.sess where k='S1';
  v_pass := v_code ~ '^BADSQ-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$';
  perform verify.assert('start_session','assigned_code excludes ambiguous glyphs I/O/0/1 (hand-transcribed)',
    'matches ^BADSQ-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$', coalesce(v_code,'NULL'), v_pass);
end $$;

do $$
declare v_id uuid; v_code text; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become_anon();
    select out_session_id, out_assigned_code into v_id, v_code from start_session();
    v_actual := 'ACCEPTED -- issued '||coalesce(v_code,'NULL');
  exception when others then v_pass := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('start_session','start_session() as unauthenticated anon','rejected', v_actual, v_pass);
end $$;

do $$
declare v_id uuid; v_code text;
begin
  perform verify.become(verify.uid('P2'));
  select out_session_id, out_assigned_code into v_id, v_code from start_session();
  perform verify.unbecome();
  insert into verify.sess values ('S2', v_id, v_code);
  perform verify.become(verify.uid('P1'));
  select out_session_id, out_assigned_code into v_id, v_code from start_session();
  perform verify.unbecome();
  insert into verify.sess values ('S4', v_id, v_code);
  perform verify.assert('start_session','sessions issued for P2 and a second P1 session (fixtures)',
    'both created', 'S2 and S4 created', true);
end $$;


-- ============================================================================
-- PART 3 — G6: sessions are RPC-only now
-- ============================================================================
do $$
declare v_blocked boolean := false; v_actual text;
begin
  begin
    perform verify.become(verify.uid('P1'));
    insert into sessions (auth_uid) values (verify.uid('P1'));
    v_actual := 'INSERT UNEXPECTEDLY SUCCEEDED';
  exception when others then v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('sessions','G6 FIX: P1 INSERTs a sessions row directly',
    'rejected -- start_session() is the only entry point', v_actual, v_blocked);
end $$;

do $$
declare v_blocked boolean := false; v_actual text;
begin
  begin
    perform verify.become(verify.uid('P1'));
    update sessions set status='completed' where id = verify.sid('S4');
    v_actual := 'UPDATE UNEXPECTEDLY SUCCEEDED';
  exception when others then v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('sessions','G6 FIX: P1 marks its own session completed without submitting',
    'rejected -- would orphan the session with no participant row', v_actual, v_blocked);
end $$;

do $$
declare v_status text;
begin
  select status into v_status from sessions where id = verify.sid('S4');
  perform verify.assert('sessions','G6 FIX: session S4 status unchanged after the blocked UPDATE',
    'in_progress', coalesce(v_status,'NULL'), v_status = 'in_progress');
end $$;

do $$
declare v_cnt int;
begin
  perform verify.become(verify.uid('P1'));
  select count(*) into v_cnt from sessions where id = verify.sid('S2');
  perform verify.unbecome();
  perform verify.assert('sessions','P1 reads P2 session row directly','0 rows', v_cnt||' rows', v_cnt = 0);
end $$;

do $$
declare v_seen int; v_own int; v_other int; v_total int;
begin
  select count(*) into v_total from sessions;
  select count(*) into v_own from sessions where auth_uid = verify.uid('P1');
  perform verify.become(verify.uid('P1'));
  select count(*) into v_seen from sessions;
  select count(*) into v_other from sessions where auth_uid <> verify.uid('P1');
  perform verify.unbecome();
  perform verify.assert('sessions','P1 SELECT on sessions sees its own rows and no one else''s (table holds '||v_total||')',
    v_own||' own rows, 0 of another''s', v_seen||' visible, '||v_other||' another participant''s',
    v_seen = v_own and v_other = 0);
end $$;

do $$
declare v_cnt int; v_total int;
begin
  select count(*) into v_total from sessions;
  perform verify.become(verify.uid('R1'));
  select count(*) into v_cnt from sessions;
  perform verify.unbecome();
  perform verify.assert('sessions','Allowlisted researcher SELECTs all sessions',
    v_total||' rows', v_cnt||' rows', v_cnt = v_total);
end $$;


-- ============================================================================
-- PART 4 — answer keys, G1 audio columns, G4 re-probe of the recreated views
-- ============================================================================
do $$
declare v_txt text; v_cnt int; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P1'));
    select count(*) into v_cnt from items;
    select correct_answer into v_txt from items where id = verify.uid('INUM1');
    v_actual := v_cnt||' item rows visible; correct_answer = '||coalesce(v_txt,'<none>');
    v_pass := v_cnt = 0 and v_txt is null;
  exception when others then v_pass := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('answer_keys','participant SELECT items base table (real correct_answer is 42)',
    '0 rows, no value leaked', v_actual, v_pass);
end $$;

do $$
declare v_b boolean; v_cnt int; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P1'));
    select count(*) into v_cnt from item_options;
    select is_correct into v_b from item_options where item_id = verify.uid('IMCQ1') and option_key='A';
    v_actual := v_cnt||' option rows visible; is_correct = '||coalesce(v_b::text,'<none>');
    v_pass := v_cnt = 0 and v_b is null;
  exception when others then v_pass := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('answer_keys','participant SELECT item_options base table (real is_correct is true)',
    '0 rows, no value leaked', v_actual, v_pass);
end $$;

do $$
declare v_txt text; v_blocked boolean := false; v_actual text;
begin
  begin
    perform verify.become_anon();
    select correct_answer into v_txt from items where id = verify.uid('INUM1');
    v_actual := 'LEAKED value = '||coalesce(v_txt,'<null>');
  exception when others then v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('answer_keys','anon SELECT items.correct_answer','blocked', v_actual, v_blocked);
end $$;

-- G1 FIX: the participant view must expose the RENAMED audio columns.
do $$
declare v_base text; v_view text; v_pass boolean;
begin
  select coalesce(string_agg(column_name,', ' order by ordinal_position),'(none)') into v_base
  from information_schema.columns where table_schema='public' and table_name='items' and column_name like '%audio%';
  select coalesce(string_agg(column_name,', ' order by ordinal_position),'(none)') into v_view
  from information_schema.columns where table_schema='public' and table_name='public_items' and column_name like '%audio%';
  v_pass := v_base = v_view;
  perform verify.assert('answer_keys','G1 FIX: public_items audio column names match the renamed base table',
    'view matches base: '||v_base, 'view exposes: '||v_view, v_pass);
end $$;

do $$
declare v_path text; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P1'));
    select instruction_audio_path into v_path from public_items where item_code='VT.MCQ1';
    v_actual := coalesce(v_path,'<null>'); v_pass := v_path = 'instr/vt-mcq1.mp3';
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('answer_keys','G1 FIX: participant reads public_items.instruction_audio_path',
    'instr/vt-mcq1.mp3', v_actual, v_pass);
end $$;

-- G4 RE-PROBE: both views were dropped and recreated by 0005, so their security
-- properties must be re-established, not assumed to have carried over.
do $$
declare v_cnt int; v_retired int; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P1'));
    -- Scoped to fixtures in v7. This counted EVERY row in public_items and
    -- expected 8, which was true only while the real item bank was empty. It
    -- now holds 93 active items, so the assertion measured the item bank
    -- rather than the view's active=true filter.
    select count(*) into v_cnt from public_items where item_code like 'VT.%';
    select count(*) into v_retired from public_items where item_code='VT.MCQ1' and version=2;
    v_actual := v_cnt||' fixture rows; retired v2 rows visible='||v_retired;
    v_pass := v_cnt = 8 and v_retired = 0;
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('answer_keys','G4 RE-PROBE: recreated public_items still filters active=true (8 active, 1 retired)',
    '8 rows, 0 retired', v_actual, v_pass);
end $$;

do $$
declare v_cnt int; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P1'));
    -- Scoped to fixtures in v7, for the same reason as above.
    select count(*) into v_cnt from public_item_options o
     where o.item_id in (select v from verify.ids where k like 'I%');
    v_actual := v_cnt||' fixture rows (12 belong to active items, 1 to the retired version)';
    v_pass := v_cnt = 12;
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('answer_keys','G4 RE-PROBE: recreated public_item_options excludes options of retired items',
    '12 rows', v_actual, v_pass);
end $$;

do $$
declare v_bad text;
begin
  select coalesce(string_agg(table_name||'.'||column_name, ', '),'(none)') into v_bad
  from information_schema.columns
  where table_schema='public' and table_name in ('public_items','public_item_options')
    and column_name in ('correct_answer','is_correct');
  perform verify.assert('answer_keys','G4 RE-PROBE: recreated views expose no answer-key column',
    '(none)', v_bad, v_bad = '(none)');
end $$;

do $$
declare v_txt text; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('R1'));
    select correct_answer into v_txt from items where id = verify.uid('INUM1');
    v_actual := coalesce(v_txt,'<null>'); v_pass := v_txt = '42';
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('answer_keys','POSITIVE CONTROL: researcher reads items.correct_answer',
    '42', v_actual, v_pass);
end $$;


-- ============================================================================
-- PART 5 — export surfaces
-- ============================================================================
-- REWRITTEN IN v7. This part tested ml_export_v1 and ml_snapshots, both of
-- which migration 0025 dropped as dead, superseded schema -- so every
-- assertion here would have errored on a table that no longer exists. The
-- same checks now run against the views that actually carry the data.
do $$
declare v_cnt int; v_blocked boolean := false; v_actual text;
begin
  begin
    perform verify.become_anon();
    select count(*) into v_cnt from full_export_v1;
    v_actual := 'READABLE -- '||v_cnt||' rows'; v_blocked := v_cnt = 0;
  exception when others then v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('export','anon SELECT from full_export_v1','blocked or 0 rows', v_actual, v_blocked);
end $$;

do $$
declare v_cnt int; v_blocked boolean := false; v_actual text;
begin
  begin
    perform verify.become_anon();
    select count(*) into v_cnt from participant_summary_v1;
    v_actual := 'READABLE -- '||v_cnt||' rows'; v_blocked := v_cnt = 0;
  exception when others then v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('export','anon SELECT from participant_summary_v1','blocked or 0 rows', v_actual, v_blocked);
end $$;

do $$
declare v_cols text; v_pass boolean;
begin
  select coalesce(string_agg(column_name,', ' order by ordinal_position),'(none)') into v_cols
  from information_schema.columns where table_schema='public' and table_name='full_export_v1' and column_name like '%latenc%';
  v_pass := v_cols like '%from_first%' and v_cols like '%from_last%';
  perform verify.assert('export','full_export_v1 exposes BOTH latency anchors',
    'from_first and from_last', v_cols, v_pass);
end $$;

-- The anchors are only interpretable with the page-load origin beside them:
-- performance.now() restarts at zero on every reload (migration 0025).
do $$
declare v_has boolean;
begin
  select exists (select 1 from information_schema.columns
                 where table_name='full_export_v1' and column_name='client_time_origin_ms') into v_has;
  perform verify.assert('export','full_export_v1 carries the page-load origin the anchors are relative to',
    'client_time_origin_ms present',
    case when v_has then 'present' else 'MISSING -- timestamps are uninterpretable across a reload' end, v_has);
end $$;


-- ============================================================================
-- PART 6 — participant confidentiality
-- ============================================================================
do $$
declare v_p int; v_r int; v_a int; v_c int; v_res int; v_safe boolean; v_actual text;
begin
  perform verify.become(verify.uid('UOUT'));
  select count(*) into v_p from participants;
  select count(*) into v_r from responses;
  select count(*) into v_a from audio_recordings;
  select count(*) into v_c from consent_records;
  select count(*) into v_res from researchers;
  perform verify.unbecome();
  v_actual := 'participants='||v_p||', responses='||v_r||', audio='||v_a||', consent='||v_c||', researchers='||v_res;
  v_safe := v_p=0 and v_r=0 and v_a=0 and v_c=0 and v_res=0;
  perform verify.assert('participants','non-allowlisted authenticated user reads the protected tables',
    'all 0 rows', v_actual, v_safe);
end $$;

do $$
declare v_p int; v_safe boolean; v_actual text;
begin
  perform verify.become_anon();
  select count(*) into v_p from participants;
  perform verify.unbecome();
  perform verify.assert('participants','anon SELECT participants','0 rows', v_p||' rows visible', v_p = 0);
end $$;


-- ============================================================================
-- PART 7 — submit_session(), including the NULL-answer-key scoring hazard
-- ============================================================================
do $$
declare v_pid uuid; v_actual text; v_pass boolean := false; v_payload jsonb;
begin
  v_payload := jsonb_build_array(
    jsonb_build_object('item_id',verify.uid('IMCQ1')::text,'selected_option_key','A','input_modality','touch',
      'viewport_width',390,'viewport_height',844,'stimulus_first_end_client_ts',1000.5,
      'stimulus_last_end_client_ts',4200.25,'response_latency_from_first_ms',3500.75,
      'response_latency_from_last_ms',301.0,'replay_count_stimulus',1,
      'client_time_origin_ms',1789500000000.0,'selection_change_count',2),
    jsonb_build_object('item_id',verify.uid('IMCQ2')::text,'selected_option_key','C','input_modality','touch'),
    jsonb_build_object('item_id',verify.uid('INUM1')::text,'typed_value','42','input_modality','touch'),
    jsonb_build_object('item_id',verify.uid('INUM2')::text,'typed_value','9','input_modality','touch'),
    -- the two NULL-answer-key hazard items
    jsonb_build_object('item_id',verify.uid('IMCQNK')::text,'selected_option_key','A','input_modality','touch'),
    jsonb_build_object('item_id',verify.uid('INUMNK')::text,'typed_value','7','input_modality','touch'),
    jsonb_build_object('item_id',verify.uid('IAUD')::text,'input_modality','touch',
      'audio_storage_path',verify.sid('S1')::text||'/aud-1.webm','audio_mime_type','audio/webm;codecs=opus',
      'audio_duration_ms',2400,'audio_file_size_bytes',31500));
  begin
    perform verify.become(verify.uid('P1'));
    select submit_session(verify.sid('S1'),
      jsonb_build_object('anonymized_code','ATTACKER-SUPPLIED','class_grade','7','age_months','151'),
      v_payload) into v_pid;
    v_actual := 'returned participant_id '||v_pid::text; v_pass := v_pid is not null;
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('submit','submit_session() as owner P1','returns a participant uuid', v_actual, v_pass);
end $$;

do $$
declare v_code text; v_expected text; v_pass boolean;
begin
  select p.anonymized_code into v_code from participants p join sessions s on s.participant_id = p.id
   where s.id = verify.sid('S1');
  select code into v_expected from verify.sess where k='S1';
  v_pass := v_code = v_expected and v_code <> 'ATTACKER-SUPPLIED';
  perform verify.assert('submit','TAMPER TEST: client sent anonymized_code=ATTACKER-SUPPLIED',
    'server uses session assigned_code ('||coalesce(v_expected,'?')||')',
    'participants.anonymized_code = '||coalesce(v_code,'NULL'), v_pass);
end $$;

-- THE CENTRAL CONTRACT SINCE MIGRATION 0012: nothing is scored, for any
-- format, ever. is_correct and scored_by are written NULL unconditionally.
--
-- v6 asserted the opposite here -- four assertions expecting scored_by =
-- 'system' -- and they had been failing for correct reasons ever since 0012.
-- The replacement is deliberately stronger than a flipped expectation: it
-- checks EVERY response the submit produced, and it singles out VT.MCQ1, where
-- the participant chose 'A' and 'A' IS the flagged-correct option. A matching
-- answer coming back NULL is the actual proof that no scoring path survives;
-- an item with no key coming back NULL proves much less, because it would also
-- be NULL under the old behaviour.
do $$
declare v jsonb; v_total int; v_scored int;
begin
  select jsonb_object_agg(i.item_code, jsonb_build_object('is_correct',r.is_correct,'scored_by',r.scored_by))
  into v from responses r join items i on i.id=r.item_id where r.session_id = verify.sid('S1');

  select count(*), count(*) filter (where r.is_correct is not null or r.scored_by is not null)
  into v_total, v_scored
  from responses r where r.session_id = verify.sid('S1');

  perform verify.assert('submit','NO SCORING: every response of every format comes back unscored',
    'all '||v_total||' responses have is_correct=NULL and scored_by=NULL',
    v_scored||' of '||v_total||' response(s) carry a score', v_scored = 0 and v_total > 0);

  perform verify.assert('submit','NO SCORING: a CORRECT MCQ answer is still left unscored (VT.MCQ1, chose A = the correct option)',
    'is_correct=NULL, scored_by=NULL -- matching the key must not score',
    'is_correct='||coalesce((v->'VT.MCQ1'->>'is_correct'),'NULL')||', scored_by='||coalesce((v->'VT.MCQ1'->>'scored_by'),'NULL'),
    (v->'VT.MCQ1'->>'is_correct') is null and (v->'VT.MCQ1'->>'scored_by') is null);

  perform verify.assert('submit','NO SCORING: a WRONG MCQ answer is left unscored (VT.MCQ2, chose C; A correct)',
    'is_correct=NULL, scored_by=NULL -- and specifically NOT false',
    'is_correct='||coalesce((v->'VT.MCQ2'->>'is_correct'),'NULL')||', scored_by='||coalesce((v->'VT.MCQ2'->>'scored_by'),'NULL'),
    (v->'VT.MCQ2'->>'is_correct') is null and (v->'VT.MCQ2'->>'scored_by') is null);

  perform verify.assert('submit','NO SCORING: a CORRECT typed answer is left unscored (VT.NUM1, typed 42 = the key)',
    'is_correct=NULL, scored_by=NULL',
    'is_correct='||coalesce((v->'VT.NUM1'->>'is_correct'),'NULL')||', scored_by='||coalesce((v->'VT.NUM1'->>'scored_by'),'NULL'),
    (v->'VT.NUM1'->>'is_correct') is null and (v->'VT.NUM1'->>'scored_by') is null);

  perform verify.assert('submit','AUDIO_RECORD left unscored at submit (VT.AUD1) -- a human rates it later, on the recording',
    'is_correct=NULL, scored_by=NULL',
    'is_correct='||coalesce((v->'VT.AUD1'->>'is_correct'),'NULL')||', scored_by='||coalesce((v->'VT.AUD1'->>'scored_by'),'NULL'),
    (v->'VT.AUD1'->>'is_correct') is null and (v->'VT.AUD1'->>'scored_by') is null);

  -- Retained from v6. These two items have NO answer key at all, and before
  -- migration 0005 they marked every student WRONG. They pass trivially now
  -- that nothing is scored, but the fixtures stay: if inline scoring is ever
  -- reintroduced, this is the hazard it must not reintroduce with it.
  perform verify.assert('submit','LEGACY HAZARD still absent: scored MCQ with NO correct option flagged (VT.MCQNK)',
    'is_correct=NULL (not false) -- must never mark the student wrong',
    'is_correct='||coalesce((v->'VT.MCQNK'->>'is_correct'),'NULL'),
    (v->'VT.MCQNK'->>'is_correct') is null);

  perform verify.assert('submit','LEGACY HAZARD still absent: scored NUMERIC_KEYPAD with NULL correct_answer (VT.NUMNK)',
    'is_correct=NULL (not false) -- must never mark the student wrong',
    'is_correct='||coalesce((v->'VT.NUMNK'->>'is_correct'),'NULL'),
    (v->'VT.NUMNK'->>'is_correct') is null);
end $$;

-- Added in v7. selection_change_count existed from migration 0007 and was
-- never written by submit_session(), so it exported as a constant 0 on every
-- response ever collected -- a column that looked like data and was not.
-- client_time_origin_ms is new in 0025. Both are dropped silently if the
-- function stops passing them through, which is exactly what happened before.
do $$
declare v_origin double precision; v_chg int;
begin
  select client_time_origin_ms, selection_change_count into v_origin, v_chg
  from responses where session_id = verify.sid('S1') and item_id = verify.uid('IMCQ1');
  perform verify.assert('submit','submit_session() persists client_time_origin_ms and selection_change_count (0025)',
    'origin=1789500000000, changes=2',
    'origin='||coalesce(v_origin::text,'NULL')||', changes='||coalesce(v_chg::text,'NULL'),
    v_origin = 1789500000000.0 and v_chg = 2);
end $$;

do $$
declare v_status text; v_ended timestamptz; v_pid uuid; v_aud int; v_f double precision; v_l double precision;
begin
  select status, ended_at, participant_id into v_status, v_ended, v_pid from sessions where id = verify.sid('S1');
  select count(*) into v_aud from audio_recordings a join responses r on r.id=a.response_id where r.session_id = verify.sid('S1');
  select response_latency_from_first_ms, response_latency_from_last_ms into v_f, v_l
    from responses where session_id = verify.sid('S1') and item_id = verify.uid('IMCQ1');
  perform verify.assert('submit','session finalised by RPC','completed, ended_at set, participant linked',
    'status='||v_status||', ended_at='||coalesce(v_ended::text,'NULL')||', participant='||coalesce(v_pid::text,'NULL'),
    v_status='completed' and v_ended is not null and v_pid is not null);
  perform verify.assert('submit','audio_recordings row created','1 row', v_aud||' row(s)', v_aud=1);
  perform verify.assert('submit','dual latency anchors persisted','from_first=3500.75, from_last=301',
    'from_first='||coalesce(v_f::text,'NULL')||', from_last='||coalesce(v_l::text,'NULL'), v_f=3500.75 and v_l=301.0);
end $$;

do $$
declare v_pid uuid; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P2'));
    select submit_session(verify.sid('S1'), jsonb_build_object('class_grade','7'), '[]'::jsonb) into v_pid;
    v_actual := 'ACCEPTED';
  exception when others then v_pass := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('submit','submit_session() as NON-OWNER','rejected', v_actual, v_pass);
end $$;

do $$
declare v_pid uuid; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('P1'));
    select submit_session(verify.sid('S1'), jsonb_build_object('class_grade','7'), '[]'::jsonb) into v_pid;
    v_actual := 'ACCEPTED';
  exception when others then v_pass := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('submit','submit_session() re-submitting a completed session','rejected', v_actual, v_pass);
end $$;

-- The assigned_code IS NULL branch is now unreachable through the client (G6
-- removed direct INSERT), so the row is created as postgres to exercise the
-- defensive branch that still exists in the function.
do $$
declare v_sid uuid; v_pid uuid; v_actual text; v_pass boolean := false;
begin
  insert into sessions (auth_uid, assigned_code) values (verify.uid('P2'), null) returning id into v_sid;
  begin
    perform verify.become(verify.uid('P2'));
    select submit_session(v_sid, jsonb_build_object('class_grade','7'), '[]'::jsonb) into v_pid;
    v_actual := 'ACCEPTED';
  exception when others then v_pass := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  delete from sessions where id = v_sid;
  perform verify.assert('submit','submit_session() on a session with assigned_code NULL (defensive branch)',
    'rejected', v_actual, v_pass);
end $$;

do $$
declare v_pid uuid; v_err text; v_before int; v_after int; v_resp int; v_status text; v_actual text;
begin
  select count(*) into v_before from participants;
  begin
    perform verify.become(verify.uid('P2'));
    select submit_session(verify.sid('S2'), jsonb_build_object('class_grade','8'),
      jsonb_build_array(jsonb_build_object('item_id',verify.uid('IMCQ1')::text,'selected_option_key','A'),
                        jsonb_build_object('item_id','cccccccc-0000-4000-8000-00000000dead','selected_option_key','B'))) into v_pid;
    v_err := 'ACCEPTED (unexpected)';
  exception when others then v_err := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  select count(*) into v_after from participants;
  select count(*) into v_resp from responses where session_id = verify.sid('S2');
  select status into v_status from sessions where id = verify.sid('S2');
  v_actual := 'error='||v_err||' | new participants='||(v_after-v_before)||', responses='||v_resp||', status='||v_status;
  perform verify.assert('submit','ATOMICITY: unknown item_id rolls back completely',
    'rejected AND nothing written', v_actual,
    v_after=v_before and v_resp=0 and v_status='in_progress' and v_err like '%Unknown item_id%');
end $$;


-- ============================================================================
-- PART 8 — audio rating propagation
-- ============================================================================
-- INVERTED SINCE v6, and this is the load-bearing assertion of the whole part.
--
-- Until migration 0010 a database trigger copied a rater's verdict into
-- responses.is_correct/scored_by. That was deliberately neutered: the
-- responses table holds only what the participant did, and a researcher's
-- judgement stays on the recording, attributed to the researcher. v6 still
-- asserted the propagation happened, so it failed on every run -- for the
-- right reason, which is exactly why it had to be replaced rather than
-- deleted. If the trigger is ever un-neutered, or a well-meaning change
-- reintroduces propagation in application code, this catches it.
do $$
declare v_aid uuid; v_rid uuid; v_upd int; v_ic boolean; v_sb text; v_verdict text; v_actual text;
begin
  select a.id, r.id into v_aid, v_rid from audio_recordings a join responses r on r.id=a.response_id
   where r.session_id = verify.sid('S1');
  perform verify.become(verify.uid('R1'));
  with u as (update audio_recordings set primary_verdict='correct', primary_rating=true,
    primary_rater_id=(select id from researchers where email='rater1@badsq-verify.test'),
    primary_rated_at=now(), rating_status='rated' where id=v_aid returning 1)
  select count(*) into v_upd from u;
  perform verify.unbecome();
  select is_correct, scored_by into v_ic, v_sb from responses where id=v_rid;
  select primary_verdict into v_verdict from audio_recordings where id=v_aid;

  perform verify.assert('rating','allowlisted rater can record a verdict on the recording',
    '1 row updated, primary_verdict=correct',
    v_upd||' row(s), primary_verdict='||coalesce(v_verdict,'NULL'),
    v_upd = 1 and v_verdict = 'correct');

  perform verify.assert('rating','RATING MUST NOT PROPAGATE: responses row is untouched by a human verdict',
    'is_correct=NULL, scored_by=NULL (trigger neutered in migration 0010)',
    'is_correct='||coalesce(v_ic::text,'NULL')||', scored_by='||coalesce(v_sb,'NULL'),
    v_ic is null and v_sb is null);
end $$;

do $$
declare v_aid uuid; v_err text; v_pass boolean := false;
begin
  select a.id into v_aid from audio_recordings a join responses r on r.id=a.response_id where r.session_id = verify.sid('S1');
  begin
    perform verify.unbecome();
    update audio_recordings set primary_verdict='maybe' where id=v_aid;
    v_err := 'ACCEPTED (unexpected)';
  exception when others then v_pass := true; v_err := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('rating','primary_verdict is constrained to the three real verdicts (0021)',
    'a fourth value is rejected', v_err, v_pass);
end $$;

do $$
declare v_aid uuid; v_upd int; v_err text; v_pass boolean := false;
begin
  select a.id into v_aid from audio_recordings a join responses r on r.id=a.response_id where r.session_id = verify.sid('S1');
  begin
    perform verify.become(verify.uid('UOUT'));
    with u as (update audio_recordings set primary_rating=false where id=v_aid returning 1) select count(*) into v_upd from u;
    v_pass := v_upd = 0; v_err := v_upd||' rows affected';
  exception when others then v_pass := true; v_err := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('rating_trigger','non-allowlisted user writes a rating','0 rows / rejected', v_err, v_pass);
end $$;


-- ============================================================================
-- PART 9 — storage
--
-- CHANGED IN v5 (post-0007, I1). Every INSERT here now ends in `returning id`.
-- This is not cosmetic: I1 (PHASE_2_REPORT.md §6) was a case where every one of
-- these assertions' *boolean* WITH CHECK condition was true, and a bare INSERT
-- with no RETURNING clause genuinely succeeded — but the real Storage API's
-- upsert codepath internally needs `INSERT ... ON CONFLICT DO UPDATE ...
-- RETURNING *`, which additionally requires a satisfying SELECT policy, and
-- badsq-audio had none for participants. A suite that only checks "does INSERT
-- succeed" cannot see that gap; one that checks "does INSERT ... RETURNING
-- succeed" can, because RETURNING is exactly where Postgres additionally
-- requires SELECT-visibility of the new row. Closed the same way the
-- view-drift gate was closed after F5/G1: stop testing the easy case and start
-- testing the shape of the actual defect.
-- ============================================================================
-- NOTE: this insert is deliberately NOT rolled back via the raise/catch
-- savepoint idiom used elsewhere in this file — the two SELECT-policy
-- assertions immediately below need the row to still be there afterward. It
-- is cleaned up for real (via storage.allow_delete_query, the same mechanism
-- the real Storage API uses to get past the protect_delete trigger) at the
-- end of this section.
do $$
declare v_ok boolean := false; v_actual text; v_id uuid;
begin
  begin
    perform verify.become(verify.uid('P1'));
    insert into storage.objects (bucket_id,name,owner,owner_id)
    values ('badsq-audio', verify.sid('S4')::text||'/aud-own.webm', verify.uid('P1'), verify.uid('P1')::text)
    returning id into v_id;
    v_ok := v_id is not null;
  exception when others then v_ok := false; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('storage','P1 uploads to badsq-audio/<own in_progress session>/, via INSERT...RETURNING (the I1 shape)',
    'INSERT...RETURNING succeeds', coalesce(v_actual,'INSERT...RETURNING succeeded, id returned'), v_ok);
end $$;

do $$
declare v_blocked boolean := false; v_actual text; v_id uuid;
begin
  begin
    perform verify.become(verify.uid('P1'));
    insert into storage.objects (bucket_id,name,owner,owner_id)
    values ('badsq-audio', verify.sid('S2')::text||'/steal.webm', verify.uid('P1'), verify.uid('P1')::text)
    returning id into v_id;
    v_actual := 'INSERT UNEXPECTEDLY SUCCEEDED'; perform verify.unbecome();
    raise exception using errcode='ZZ003', message='__UNDO__';
  exception when others then
    perform verify.unbecome();
    if SQLERRM='__UNDO__' then v_blocked := false; else v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM; end if;
  end;
  perform verify.assert('storage','P1 uploads to another participant''s session folder, via INSERT...RETURNING','rejected', v_actual, v_blocked);
end $$;

-- I1's fix (audio_select_own_session): P1 can read back their own upload, a
-- stranger cannot. These are genuine SELECT-policy assertions, not inferred
-- from the INSERT...RETURNING checks above.
do $$
declare v_ok boolean := false; v_actual text; v_cnt int;
begin
  begin
    perform verify.become(verify.uid('P1'));
    select count(*) into v_cnt from storage.objects
      where bucket_id='badsq-audio' and name = verify.sid('S4')::text||'/aud-own.webm';
    perform verify.unbecome();
    v_ok := v_cnt = 1; v_actual := v_cnt::text||' row(s) visible';
  exception when others then perform verify.unbecome(); v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('storage','P1 can SELECT their own uploaded audio object',
    '1 row visible', v_actual, v_ok);
end $$;

do $$
declare v_ok boolean := false; v_actual text; v_cnt int;
begin
  begin
    perform verify.become(verify.uid('P2'));
    select count(*) into v_cnt from storage.objects
      where bucket_id='badsq-audio' and name = verify.sid('S4')::text||'/aud-own.webm';
    perform verify.unbecome();
    v_ok := v_cnt = 0; v_actual := v_cnt::text||' row(s) visible';
  exception when others then perform verify.unbecome(); v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('storage','P2 cannot SELECT P1''s uploaded audio object (cross-session read isolation)',
    '0 rows visible', v_actual, v_ok);
end $$;

-- Real cleanup for the row inserted above (protect_delete blocks a bare
-- DELETE; this is the same GUC the real Storage API sets internally before
-- its own deletes).
select set_config('storage.allow_delete_query','true',true);
delete from storage.objects where bucket_id='badsq-audio' and name = verify.sid('S4')::text||'/aud-own.webm';
select set_config('storage.allow_delete_query','false',true);

do $$
declare v_ok boolean := false; v_actual text; v_id uuid;
begin
  begin
    perform verify.become(verify.uid('R1'));
    insert into storage.objects (bucket_id,name,owner,owner_id)
    values ('badsq-item-audio','instr/vt-mcq1.mp3', verify.uid('R1'), verify.uid('R1')::text)
    returning id into v_id;
    v_ok := v_id is not null; perform verify.unbecome();
    raise exception using errcode='ZZ007', message='__UNDO__';
  exception when others then
    perform verify.unbecome();
    if SQLERRM <> '__UNDO__' then v_ok := false; v_actual := SQLSTATE||': '||SQLERRM; end if;
  end;
  perform verify.assert('item_audio','researcher with can_manage_items uploads item audio, via INSERT...RETURNING',
    'INSERT...RETURNING succeeds', coalesce(v_actual,'INSERT...RETURNING succeeded, id returned'), v_ok);
end $$;

do $$
declare v_blocked boolean := false; v_actual text; v_id uuid;
begin
  begin
    perform verify.become(verify.uid('P1'));
    insert into storage.objects (bucket_id,name,owner,owner_id)
    values ('badsq-item-audio','instr/forged.mp3', verify.uid('P1'), verify.uid('P1')::text)
    returning id into v_id;
    v_actual := 'INSERT UNEXPECTEDLY SUCCEEDED'; perform verify.unbecome();
    raise exception using errcode='ZZ008', message='__UNDO__';
  exception when others then
    perform verify.unbecome();
    if SQLERRM='__UNDO__' then v_blocked := false; else v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM; end if;
  end;
  perform verify.assert('item_audio','participant uploads to badsq-item-audio, via INSERT...RETURNING','rejected', v_actual, v_blocked);
end $$;


-- ============================================================================
-- PART 10 — G2: consent linkage integrity
-- ============================================================================
do $$
declare v_ok boolean := false; v_actual text; v_code text;
begin
  select code into v_code from verify.sess where k='S4';
  begin
    insert into consent_records (assigned_code, consent_given, consent_date, q2_extra_primary_support, q3_family_history)
    values (v_code, true, current_date, 'yes', 'not_sure');
    v_ok := true; v_actual := 'accepted for code '||v_code;
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('consent','a consent row for a REAL session code is accepted','accepted', v_actual, v_ok);
end $$;

do $$
declare v_blocked boolean := false; v_actual text;
begin
  begin
    insert into consent_records (assigned_code, consent_given, consent_date)
    values ('BADSQ-ZZZZ-ZZZZ', true, current_date);
    v_actual := 'ACCEPTED -- orphan consent row created';
  exception when others then v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('consent','G2 FIX: consent row whose code matches NO session (transcription typo)',
    'rejected by FK', v_actual, v_blocked);
end $$;

do $$
declare v_blocked boolean := false; v_actual text; v_code text;
begin
  select code into v_code from verify.sess where k='S4';
  begin
    insert into consent_records (assigned_code, consent_given, consent_date)
    values (v_code, false, current_date);
    v_actual := 'ACCEPTED -- duplicate consent row created';
  exception when others then v_blocked := true; v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('consent','G2 FIX: a SECOND consent row claiming the same code',
    'rejected by UNIQUE', v_actual, v_blocked);
end $$;

do $$
declare v_ok boolean := false; v_actual text; v_id uuid;
begin
  begin
    insert into consent_records (assigned_code, consent_given, consent_date)
    values (null, true, current_date) returning id into v_id;
    v_ok := true; v_actual := 'accepted (NULL codes still permitted)';
    -- By id: a bare `where assigned_code is null` would delete REAL consent rows.
    delete from consent_records where id = v_id;
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('consent','a consent row with NULL code is still permitted (partial unique index)',
    'accepted', v_actual, v_ok);
end $$;


-- ============================================================================
-- PART 11 — Unicode and item bank
-- ============================================================================
do $$
declare v_txt text; v_opt text;
begin
  select stimulus_text into v_txt from items where id = verify.uid('IMCQ1');
  select option_text into v_opt from item_options where item_id = verify.uid('ID4') and option_key='A';
  perform verify.assert('unicode','Bangla stimulus_text round-trips byte-identically','বাংলা শব্দ (chars=10, bytes=28)',
    coalesce(v_txt,'<null>')||' (chars='||coalesce(char_length(v_txt)::text,'-')||', bytes='||coalesce(octet_length(v_txt)::text,'-')||')',
    v_txt = 'বাংলা শব্দ');
  perform verify.assert('unicode','Bangla conjunct + vowel sign round-trips (হ্যাঁ)','হ্যাঁ', coalesce(v_opt,'<null>'), v_opt='হ্যাঁ');
end $$;

do $$
declare v_dup int; v_blank int;
begin
  select count(*) into v_dup from (select item_id, option_text from item_options group by item_id, option_text having count(*)>1) d;
  perform verify.assert('item_bank','duplicate option_text within an item (design doc section 6)','0', v_dup||' group(s)', v_dup=0);
  select count(*) into v_blank from item_options where trim(option_text)='';
  perform verify.assert('item_bank','blank option_text','0', v_blank||' option(s)', v_blank=0);
end $$;

do $$
declare v_n int;
begin
  select count(*) into v_n from items where is_stimulus_replayable is null;
  perform verify.assert('item_bank','items with is_stimulus_replayable NULL exist (admin activation guard subject)',
    'at least 1', v_n||' item(s)', v_n > 0);
end $$;


-- ============================================================================
-- PART 12 — hardening: G3, G5, G7, and the VIEW DRIFT RELEASE GATE
-- ============================================================================
do $$
declare v_bad text; v_n int;
begin
  select count(*), coalesce(string_agg(p.proname, ', ' order by p.proname),'-') into v_n, v_bad
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.prosecdef
    and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) c where c like 'search_path=%');
  perform verify.assert('hardening','G3 FIX: SECURITY DEFINER functions with no pinned search_path',
    '0 functions', v_n||': '||v_bad, v_n = 0);
end $$;

do $$
declare v_bad text; v_n int;
begin
  select count(*), coalesce(string_agg(p.proname, ', ' order by p.proname),'-') into v_n, v_bad
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public'
    and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) c where c like 'search_path=%');
  perform verify.assert('hardening','G3 FIX: ALL public functions have a pinned search_path (incl. non-definer)',
    '0 functions', v_n||': '||v_bad, v_n = 0);
end $$;

-- G5: the trigger functions should not be executable by client roles at all.
do $$
declare v_anon boolean; v_auth boolean; v_acl text;
begin
  select has_function_privilege('anon', p.oid, 'EXECUTE'),
         has_function_privilege('authenticated', p.oid, 'EXECUTE'),
         coalesce(array_to_string(p.proacl, ' '), '(default)')
  into v_anon, v_auth, v_acl
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname='propagate_audio_rating';
  perform verify.assert('hardening','G5 FIX: propagate_audio_rating() not EXECUTEable by client roles',
    'anon=false, authenticated=false',
    'anon='||v_anon||', authenticated='||v_auth||' | acl: '||v_acl, not v_anon and not v_auth);
end $$;

do $$
declare v_anon boolean; v_auth boolean; v_acl text;
begin
  select has_function_privilege('anon', p.oid, 'EXECUTE'),
         has_function_privilege('authenticated', p.oid, 'EXECUTE'),
         coalesce(array_to_string(p.proacl, ' '), '(default)')
  into v_anon, v_auth, v_acl
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname='link_researcher_on_signup';
  perform verify.assert('hardening','G5 FIX: link_researcher_on_signup() not EXECUTEable by client roles',
    'anon=false, authenticated=false',
    'anon='||v_anon||', authenticated='||v_auth||' | acl: '||v_acl, not v_anon and not v_auth);
end $$;

-- G7: deleting a departed researcher's auth account must null the link, not error.
do $$
declare v_err text; v_uid_after uuid; v_row_kept boolean; v_pass boolean := false; v_actual text;
begin
  insert into researchers (email, can_rate, can_manage_items) values ('gone@badsq-verify.test', true, false);
  insert into auth.users (id, instance_id, aud, role, email, is_anonymous, created_at, updated_at)
  values (verify.uid('RGONE'),'00000000-0000-0000-0000-000000000000','authenticated','authenticated',
          'gone@badsq-verify.test', false, now(), now());
  begin
    delete from auth.users where id = verify.uid('RGONE');
    select user_id, true into v_uid_after, v_row_kept from researchers where email='gone@badsq-verify.test';
    v_pass := v_uid_after is null and v_row_kept;
    v_actual := 'delete succeeded; allowlist row kept='||coalesce(v_row_kept::text,'false')
                ||', user_id='||coalesce(v_uid_after::text,'NULL');
  exception when others then v_actual := SQLSTATE||': '||SQLERRM;
  end;
  delete from researchers where email='gone@badsq-verify.test';
  perform verify.assert('hardening','G7 FIX: deleting a researcher''s auth account nulls researchers.user_id',
    'delete succeeds, allowlist row kept, user_id NULL', v_actual, v_pass);
end $$;

-- ---------------------------------------------------------------------------
-- VIEW DRIFT RELEASE GATE (see scripts/check_view_drift.sql for the standalone
-- query and the full rationale). Two assertions:
--   1. a SELF-TEST proving the gate catches a deliberately drifted view — a gate
--      that has never been shown to fail is not a gate;
--   2. the real check across public.
-- ---------------------------------------------------------------------------
create or replace function verify.view_drift()
returns table (view_name text, out_col text, verdict text)
language sql stable as $fn$
  with vcols as (
    select v.relname::text as view_name, a.attname::text as out_col, a.attnum
    from pg_class v
    join pg_namespace vn on vn.oid = v.relnamespace
    join pg_attribute a on a.attrelid = v.oid and a.attnum > 0 and not a.attisdropped
    where vn.nspname = 'public' and v.relkind = 'v'
  ),
  vdeps as (
    select distinct v.relname::text as view_name, ba.attname::text as base_col
    from pg_class v
    join pg_namespace vn on vn.oid = v.relnamespace
    join pg_rewrite rw on rw.ev_class = v.oid
    join pg_depend d on d.objid = rw.oid
                    and d.classid = 'pg_rewrite'::regclass
                    and d.refclassid = 'pg_class'::regclass
                    and d.refobjsubid > 0
    join pg_class bt on bt.oid = d.refobjid
    join pg_attribute ba on ba.attrelid = bt.oid and ba.attnum = d.refobjsubid
    where vn.nspname = 'public' and v.relkind = 'v'
  ),
  -- Mirrors scripts/check_view_drift.sql's allowlist. Regenerated in v7: it
  -- held ONE entry against 75 live legitimate aliases, so this assertion
  -- reported 74 false DRIFT rows on every run and the gate proved nothing.
  allowlist(view_name, out_col) as (
    values
      ('full_export_v1','selected_option_text'),
      ('full_export_v1','correct_option_key'),
      ('full_export_v1','correct_option_text'),
      ('full_export_v1','audio_storage_path'),
      ('full_export_v1','audio_mime_type'),
      ('full_export_v1','audio_duration_ms'),
      ('full_export_v1','audio_notes'),
      ('full_export_v1','audio_marked_correct'),
      ('full_export_v1','audio_review_verdict'),
      ('full_export_v1','session_started_at'),
      ('full_export_v1','session_ended_at'),
      ('participant_summary_v1','session_started_at'),
      ('participant_summary_v1','session_ended_at'),
      ('participant_summary_v1','session_minutes'),
      ('participant_summary_v1','responses_total'),
      ('participant_summary_v1','audio_total'),
      ('participant_summary_v1','audio_correct'),
      ('participant_summary_v1','audio_incorrect'),
      ('participant_summary_v1','audio_unclear'),
      ('participant_summary_v1','audio_unreviewed'),
      ('participant_summary_v1','mean_latency_ms_all'),
      ('participant_summary_v1','replays_stimulus_total'),
      ('participant_summary_v1','replays_instruction_total'),
      ('participant_summary_v1','main_input_modality'),
      ('participant_summary_v1','d1_1_answered'),
      ('participant_summary_v1','d1_1_mean_latency_ms'),
      ('participant_summary_v1','d1_1_replays'),
      ('participant_summary_v1','d1_2_answered'),
      ('participant_summary_v1','d1_2_mean_latency_ms'),
      ('participant_summary_v1','d1_2_replays'),
      ('participant_summary_v1','d1_3_answered'),
      ('participant_summary_v1','d1_3_mean_latency_ms'),
      ('participant_summary_v1','d1_3_replays'),
      ('participant_summary_v1','d1_4_answered'),
      ('participant_summary_v1','d1_4_mean_latency_ms'),
      ('participant_summary_v1','d1_4_replays'),
      ('participant_summary_v1','d2_1_answered'),
      ('participant_summary_v1','d2_1_mean_latency_ms'),
      ('participant_summary_v1','d2_1_replays'),
      ('participant_summary_v1','d2_2_answered'),
      ('participant_summary_v1','d2_2_mean_latency_ms'),
      ('participant_summary_v1','d2_2_replays'),
      ('participant_summary_v1','d2_3_answered'),
      ('participant_summary_v1','d2_3_mean_latency_ms'),
      ('participant_summary_v1','d2_3_replays'),
      ('participant_summary_v1','d2_4_answered'),
      ('participant_summary_v1','d2_4_mean_latency_ms'),
      ('participant_summary_v1','d2_4_replays'),
      ('participant_summary_v1','d2_5_answered'),
      ('participant_summary_v1','d2_5_mean_latency_ms'),
      ('participant_summary_v1','d2_5_replays'),
      ('participant_summary_v1','d2_6_answered'),
      ('participant_summary_v1','d2_6_mean_latency_ms'),
      ('participant_summary_v1','d2_6_replays'),
      ('participant_summary_v1','d3_1_answered'),
      ('participant_summary_v1','d3_1_mean_latency_ms'),
      ('participant_summary_v1','d3_1_replays'),
      ('participant_summary_v1','d3_2_answered'),
      ('participant_summary_v1','d3_2_mean_latency_ms'),
      ('participant_summary_v1','d3_2_replays'),
      ('participant_summary_v1','d4_1_answered'),
      ('participant_summary_v1','d4_1_mean_latency_ms'),
      ('participant_summary_v1','d4_1_replays'),
      ('participant_summary_v1','d4_2_answered'),
      ('participant_summary_v1','d4_2_mean_latency_ms'),
      ('participant_summary_v1','d4_2_replays'),
      ('participant_summary_v1','d5_1_answered'),
      ('participant_summary_v1','d5_1_mean_latency_ms'),
      ('participant_summary_v1','d5_1_replays'),
      ('participant_summary_v1','d5_2_answered'),
      ('participant_summary_v1','d5_2_mean_latency_ms'),
      ('participant_summary_v1','d5_2_replays'),
      ('participant_summary_v1','sr_answered'),
      ('participant_summary_v1','sr_mean_latency_ms'),
      ('public_items','practice_correct_answer'),
      ('full_export_v1','audio_second_verdict'),
      ('ml_ready_export_v1','computed_correct'),
      ('ml_ready_export_v1','audio_capture_ok'),
      ('participant_roster_v1','session_status'),
      ('participant_roster_v1','response_count'),
      ('participant_roster_v1','recording_count'),
      ('participant_roster_v1','recordings_pending'),
      ('participant_roster_v1','recordings_empty'),
      ('rating_queue_v1','audio_id'),
      ('rating_overwrites_v1','replaced_by')
  )
  select c.view_name, c.out_col,
         (case when al.out_col is not null then 'ALLOWLISTED' else 'DRIFT' end)::text
  from vcols c
  left join allowlist al on al.view_name = c.view_name and al.out_col = c.out_col
  where not exists (select 1 from vdeps d where d.view_name = c.view_name and d.base_col = c.out_col)
  order by 3, 1, c.attnum;
$fn$;

do $$
declare v_caught int; v_actual text;
begin
  -- Reproduce the exact G1 shape: alias a renamed base column back to its old name.
  create view drift_selftest as
    select id, item_code, instruction_audio_path as instruction_audio_url from items;
  select count(*) into v_caught from verify.view_drift()
   where view_name='drift_selftest' and out_col='instruction_audio_url' and verdict='DRIFT';
  drop view drift_selftest;
  v_actual := v_caught||' drift row(s) reported for the deliberately broken view';
  perform verify.assert('view_drift_gate','SELF-TEST: gate catches a view aliasing a renamed column (the G1/F5 shape)',
    '1 DRIFT row', v_actual, v_caught = 1);
end $$;

do $$
declare v_n int; v_list text;
begin
  select count(*), coalesce(string_agg(view_name||'.'||out_col, ', '),'-')
  into v_n, v_list from verify.view_drift() where verdict='DRIFT';
  perform verify.assert('view_drift_gate','RELEASE GATE: no view in public has a drifted output column',
    '0 DRIFT rows', v_n||': '||v_list, v_n = 0);
end $$;

-- Every alias must be DECLARED, not merely tolerated. Counted rather than
-- string-matched: the list is 85 entries long and a diff of it is unreadable
-- in an assertion message, but a change in its SIZE is exactly what should
-- make someone look.
do $$
declare v_n int;
begin
  select count(*) into v_n from verify.view_drift() where verdict='ALLOWLISTED';
  perform verify.assert('view_drift_gate','every intentional view alias is declared and reviewed',
    '85 allowlisted aliases', v_n||' allowlisted', v_n = 85);
end $$;


-- ============================================================================
-- PART 13 — migration 0006: H1 (the PUBLIC-grant gap), save_item_version(),
-- and the consolidated sessions SELECT policy.
-- ============================================================================

-- H1 FIX: has_function_privilege for BOTH client roles must be false, and the
-- PUBLIC entry must be gone from the ACL entirely (that PUBLIC entry, not the
-- anon/authenticated grants, is what 0005's revoke missed).
do $$
declare v_anon boolean; v_auth boolean; v_acl text;
begin
  select has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE'),
         coalesce(array_to_string(p.proacl,' '),'(default = PUBLIC)')
  into v_anon, v_auth, v_acl
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname='propagate_audio_rating';
  perform verify.assert('h1_fix','H1 FIX: propagate_audio_rating() -- anon/authenticated EXECUTE and the PUBLIC grant',
    'anon=false, authenticated=false, no bare "=X/..." PUBLIC entry',
    'anon='||v_anon||', authenticated='||v_auth||' | acl: '||v_acl,
    not v_anon and not v_auth and v_acl not like '=X/%');
end $$;

do $$
declare v_anon boolean; v_auth boolean; v_acl text;
begin
  select has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE'),
         coalesce(array_to_string(p.proacl,' '),'(default = PUBLIC)')
  into v_anon, v_auth, v_acl
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname='link_researcher_on_signup';
  perform verify.assert('h1_fix','H1 FIX: link_researcher_on_signup() -- anon/authenticated EXECUTE and the PUBLIC grant',
    'anon=false, authenticated=false, no bare "=X/..." PUBLIC entry',
    'anon='||v_anon||', authenticated='||v_auth||' | acl: '||v_acl,
    not v_anon and not v_auth and v_acl not like '=X/%');
end $$;

-- save_item_version(): p_old_item_id = NULL creates version 1, inactive by default
do $$
declare v_id uuid; v_row items%rowtype; v_actual text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('R1'));
    select save_item_version(null,
      jsonb_build_object('item_code','VT.SIV1','domain','2','response_format','MCQ_TAP','scoring_mode','auto',
                          'is_instruction_replayable',true,'is_stimulus_replayable',true,'stimulus_text','নতুন আইটেম'),
      jsonb_build_array(
        jsonb_build_object('option_key','A','option_text','সঠিক','is_correct',true),
        jsonb_build_object('option_key','B','option_text','ভুল','is_correct',false)
      )) into v_id;
    perform verify.unbecome();
    select * into v_row from items where id = v_id;
    v_actual := 'version='||v_row.version||', active='||v_row.active;
    v_pass := v_row.version = 1 and v_row.active = false;
  exception when others then perform verify.unbecome(); v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('save_item_version','p_old_item_id=NULL creates version 1, inactive by default',
    'version=1, active=false', v_actual, v_pass);
end $$;

-- superseding produces exactly one active version; options fully replaced
do $$
declare v_v1 uuid; v_v2 uuid; v_actual text; v_pass boolean := false;
begin
  select id into v_v1 from items where item_code='VT.SIV1' and version=1;
  begin
    perform verify.become(verify.uid('R1'));
    select save_item_version(v_v1,
      jsonb_build_object('item_code','VT.SIV1','domain','2','response_format','MCQ_TAP','scoring_mode','auto',
                          'is_instruction_replayable',true,'is_stimulus_replayable',true,
                          'stimulus_text','সংশোধিত আইটেম','active',true),
      jsonb_build_array(
        jsonb_build_object('option_key','A','option_text','নতুন সঠিক','is_correct',true),
        jsonb_build_object('option_key','B','option_text','নতুন ভুল ১','is_correct',false),
        jsonb_build_object('option_key','C','option_text','নতুন ভুল ২','is_correct',false)
      )) into v_v2;
    perform verify.unbecome();
    v_actual := 'active count='||(select count(*) from items where item_code='VT.SIV1' and active)
      ||', v1.active='||(select active from items where id=v_v1)
      ||', v2.active='||(select active from items where id=v_v2)
      ||', v2 options='||(select count(*) from item_options where item_id=v_v2)
      ||', v1 options untouched='||(select count(*) from item_options where item_id=v_v1);
    v_pass := (select count(*) from items where item_code='VT.SIV1' and active) = 1
      and (select active from items where id=v_v1) = false
      and (select active from items where id=v_v2) = true
      and (select count(*) from item_options where item_id=v_v2) = 3
      and (select count(*) from item_options where item_id=v_v1) = 2;
  exception when others then perform verify.unbecome(); v_actual := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('save_item_version','superseding: exactly 1 active version, old options untouched, new options fully replaced',
    '1 active (v2), v1 keeps its 2 options, v2 has its own 3', v_actual, v_pass);
end $$;

-- CRASH SHAPE: a deliberately failing option insert (duplicate option_key) must
-- roll back the WHOLE call -- no orphan new version, superseded item untouched.
do $$
declare v_v2 uuid; v_err text; v_pass boolean := false;
begin
  select id into v_v2 from items where item_code='VT.SIV1' and version=2;
  begin
    perform verify.become(verify.uid('R1'));
    perform save_item_version(v_v2,
      jsonb_build_object('item_code','VT.SIV1','domain','2','response_format','MCQ_TAP','scoring_mode','auto',
                          'is_instruction_replayable',true,'is_stimulus_replayable',true),
      jsonb_build_array(
        jsonb_build_object('option_key','A','option_text','x','is_correct',true),
        jsonb_build_object('option_key','A','option_text','duplicate key -- forces unique_violation mid-loop','is_correct',false)
      ));
    v_err := 'ACCEPTED (unexpected)';
  exception when others then v_pass := true; v_err := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('save_item_version','CRASH SHAPE: duplicate option_key mid-insert raises unique_violation',
    '23505', v_err, v_pass and v_err like '23505%');
end $$;

do $$
declare v_v2 uuid; v_versions int; v_v2_active boolean; v_v3_exists boolean;
begin
  select id into v_v2 from items where item_code='VT.SIV1' and version=2;
  select count(*) into v_versions from items where item_code='VT.SIV1';
  select active into v_v2_active from items where id=v_v2;
  select exists(select 1 from items where item_code='VT.SIV1' and version=3) into v_v3_exists;
  perform verify.assert('save_item_version','CRASH SHAPE: no orphan v3, v2 (being superseded) still active -- not flipped',
    '2 versions total, no v3, v2.active=true',
    v_versions||' versions, v3 exists='||v_v3_exists||', v2.active='||v_v2_active,
    v_versions = 2 and not v_v3_exists and v_v2_active = true);
end $$;

-- save_item_version() rejects a caller without can_manage_items (UOUT is
-- authenticated but not on the researchers allowlist at all)
do $$
declare v_id uuid; v_err text; v_pass boolean := false;
begin
  begin
    perform verify.become(verify.uid('UOUT'));
    select save_item_version(null,
      jsonb_build_object('item_code','VT.FORBIDDEN','domain','2','response_format','MCQ_TAP','scoring_mode','auto'),
      '[]'::jsonb) into v_id;
    v_err := 'ACCEPTED (unexpected) -- returned '||v_id::text;
  exception when others then v_pass := true; v_err := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.unbecome();
  perform verify.assert('save_item_version','caller without can_manage_items is rejected',
    'rejected', v_err, v_pass);
end $$;

do $$
declare v_cnt int;
begin
  select count(*) into v_cnt from items where item_code='VT.FORBIDDEN';
  perform verify.assert('save_item_version','rejected call left no item row behind',
    '0 rows', v_cnt||' rows', v_cnt = 0);
end $$;

-- sessions now has exactly ONE SELECT policy, and owner/researcher/stranger
-- access all still resolve exactly as before the consolidation.
do $$
declare v_n int; v_list text;
begin
  select count(*), coalesce(string_agg(policyname||' ['||cmd||']', ', '),'-') into v_n, v_list
  from pg_policies where schemaname='public' and tablename='sessions' and cmd in ('SELECT','ALL');
  perform verify.assert('sessions_policy','sessions has exactly ONE SELECT policy (was 2 before 0006)',
    '1 policy: sessions_select', v_n||' policy(ies): '||v_list,
    v_n = 1 and v_list = 'sessions_select [SELECT]');
end $$;

do $$
declare v_sid uuid; v_own int; v_res int; v_stranger int;
begin
  perform verify.become(verify.uid('P1'));
  select out_session_id into v_sid from start_session();
  perform verify.unbecome();

  perform verify.become(verify.uid('P1'));
  select count(*) into v_own from sessions where id = v_sid;
  perform verify.unbecome();

  perform verify.become(verify.uid('R1'));
  select count(*) into v_res from sessions where id = v_sid;
  perform verify.unbecome();

  perform verify.become(verify.uid('UOUT'));
  select count(*) into v_stranger from sessions where id = v_sid;
  perform verify.unbecome();

  delete from sessions where id = v_sid;

  perform verify.assert('sessions_policy','consolidated policy: owner sees it, researcher sees it, stranger does not',
    'owner=1, researcher=1, stranger=0',
    'owner='||v_own||', researcher='||v_res||', stranger='||v_stranger,
    v_own = 1 and v_res = 1 and v_stranger = 0);
end $$;

-- Cleanup for this part's fixtures (items created via the RPC, not PART 1).
delete from item_options where item_id in (select id from items where item_code in ('VT.SIV1','VT.FORBIDDEN'));
delete from items where item_code in ('VT.SIV1','VT.FORBIDDEN');


-- ============================================================================
-- PART 14 — migration 0007: I1 fix structural checks, auth_rls_initplan fix,
-- selection_change_count. The functional I1 fix itself (INSERT...RETURNING
-- succeeding, cross-session read isolation) is PART 9, above, since that is
-- where the storage assertions already live.
-- ============================================================================
do $$
declare v_def text;
begin
  select pg_get_expr(polwithcheck, polrelid) into v_def
  from pg_policy where polname='audio_select_own_session' and polrelid = 'storage.objects'::regclass;
  perform verify.assert('i1_fix','audio_select_own_session policy exists on storage.objects',
    'a SELECT policy scoped to badsq-audio + own in_progress-session-owning auth_uid',
    coalesce((select pg_get_expr(polqual, polrelid) from pg_policy
      where polname='audio_select_own_session' and polrelid='storage.objects'::regclass), 'MISSING'),
    v_def is null and exists (select 1 from pg_policy
      where polname='audio_select_own_session' and polrelid='storage.objects'::regclass and polcmd='r'));
end $$;

do $$
declare v_sessions_def text; v_participants_def text;
begin
  select pg_get_expr(polqual, polrelid) into v_sessions_def
  from pg_policy where polname='sessions_select' and polrelid='sessions'::regclass;
  select pg_get_expr(polwithcheck, polrelid) into v_participants_def
  from pg_policy where polname='participants_insert_own' and polrelid='participants'::regclass;
  perform verify.assert('i1_fix','sessions_select wraps auth.uid() in a subquery (auth_rls_initplan fix)',
    'definition contains "( SELECT auth.uid() AS uid)" or equivalent, not a bare auth.uid() call',
    coalesce(v_sessions_def,'MISSING'),
    v_sessions_def ilike '%select auth.uid()%');
  perform verify.assert('i1_fix','participants_insert_own wraps auth.uid() in a subquery (auth_rls_initplan fix)',
    'definition contains "( SELECT auth.uid() AS uid)" or equivalent, not a bare auth.uid() call',
    coalesce(v_participants_def,'MISSING'),
    v_participants_def ilike '%select auth.uid()%');
end $$;

do $$
declare v_ok boolean;
begin
  select (data_type='integer' and is_nullable='NO' and column_default='0') into v_ok
  from information_schema.columns
  where table_schema='public' and table_name='responses' and column_name='selection_change_count';
  perform verify.assert('i1_fix','responses.selection_change_count exists: integer, not null, default 0',
    'true', coalesce(v_ok::text,'COLUMN MISSING'), coalesce(v_ok,false));
end $$;

-- sessions_select and participants_insert_own still enforce the exact same
-- boundaries after the rewrite for the initplan fix — a rewritten policy
-- expression is exactly the kind of change that could silently loosen or
-- break access while "still passing" a stale assertion, so re-run the
-- functional owner/researcher/stranger check from PART 13 against the
-- REWRITTEN policy, not just check its text shape above.
do $$
declare v_sid uuid; v_own int; v_res int; v_stranger int;
begin
  perform verify.become(verify.uid('P1'));
  select out_session_id into v_sid from start_session();
  perform verify.unbecome();

  perform verify.become(verify.uid('P1'));
  select count(*) into v_own from sessions where id = v_sid;
  perform verify.unbecome();

  perform verify.become(verify.uid('R1'));
  select count(*) into v_res from sessions where id = v_sid;
  perform verify.unbecome();

  perform verify.become(verify.uid('UOUT'));
  select count(*) into v_stranger from sessions where id = v_sid;
  perform verify.unbecome();

  delete from sessions where id = v_sid;

  perform verify.assert('i1_fix','post-rewrite sessions_select: owner sees it, researcher sees it, stranger does not',
    'owner=1, researcher=1, stranger=0',
    'owner='||v_own||', researcher='||v_res||', stranger='||v_stranger,
    v_own = 1 and v_res = 1 and v_stranger = 0);
end $$;


-- ============================================================================
-- PART 15 — migration 0008: reliability_subsample_rate() and automatic
-- random assignment. The manual-override UPDATE path (Phase 3's
-- setReliabilitySubsample()) is unaffected by 0008 and not re-tested here.
-- ============================================================================
do $$
declare v_rate double precision;
begin
  select reliability_subsample_rate() into v_rate;
  perform verify.assert('reliability_subsample','reliability_subsample_rate() returns 0.20',
    '0.2', coalesce(v_rate::text,'NULL'), v_rate = 0.2);
end $$;

-- Distribution sanity check: 40 real submit_session() calls, each with one
-- audio response, checking roughly 20% land true. Not a tight tolerance --
-- this is a random process (see PHASE_4_REPORT.md for the exact band chosen).
do $$
declare
  v_item uuid;
  v_sid uuid; v_i int; v_true_count int; v_total int := 40;
  v_sids uuid[] := '{}';
begin
  insert into items (item_code, version, domain, subdomain, response_format, stimulus_text,
                     is_instruction_replayable, is_stimulus_replayable, scoring_mode,
                     is_practice, is_scored, display_order, active)
  values ('VT.SUBSAMPLE',1,'5','5.2','AUDIO_RECORD','test', true, true, 'human_rated', false, true, 999, true)
  returning id into v_item;

  for v_i in 1..v_total loop
    perform verify.become(verify.uid('P1'));
    select out_session_id into v_sid from start_session();
    perform submit_session(v_sid, jsonb_build_object('class_grade','7'),
      jsonb_build_array(jsonb_build_object('item_id',v_item::text,'input_modality','touch',
        'audio_storage_path',v_sid::text||'/r'||v_i||'.webm','audio_mime_type','audio/webm')));
    perform verify.unbecome();
    v_sids := array_append(v_sids, v_sid);
  end loop;

  select count(*) into v_true_count from audio_recordings ar
    join responses r on r.id = ar.response_id
    where r.session_id = any(v_sids) and ar.is_reliability_subsample = true;

  -- cleanup (children first)
  delete from audio_recordings where response_id in (select id from responses where session_id = any(v_sids));
  delete from responses where session_id = any(v_sids);
  update sessions set participant_id = null where id = any(v_sids);
  delete from participants where anonymized_code in (select assigned_code from sessions where id = any(v_sids));
  delete from sessions where id = any(v_sids);
  delete from items where id = v_item;

  perform verify.assert('reliability_subsample',
    'automatic assignment over '||v_total||' real submit_session() calls lands roughly 20%',
    'sane range for p=0.2, n='||v_total||' (e.g. 2-20)',
    v_true_count||' / '||v_total,
    v_true_count between 2 and 20);
end $$;


-- ============================================================================
-- PART 16 — migrations 0021-0027: exports, constraints, second rating,
--           retention. None of this had coverage before v7.
-- ============================================================================

-- ---- 16.1 the export must not run as its creator -------------------------
-- full_export_v1 and participant_summary_v1 carry security_invoker = true.
-- Without it a view runs with its CREATOR's permissions, and every
-- authenticated session -- including a participant's own anonymous one --
-- could read every participant's data through it. This is the single most
-- consequential property in the export layer and it is one `alter view` away
-- from being lost.
do $$
declare v_full text; v_summ text;
begin
  select coalesce((select option from unnest(reloptions) option
                   where option like 'security_invoker=%'), 'NOT SET')
    into v_full from pg_class where relname='full_export_v1' and relkind='v';
  select coalesce((select option from unnest(reloptions) option
                   where option like 'security_invoker=%'), 'NOT SET')
    into v_summ from pg_class where relname='participant_summary_v1' and relkind='v';

  perform verify.assert('export_security','full_export_v1 runs as the INVOKER, not its creator',
    'security_invoker=true', coalesce(v_full,'NOT SET'), v_full = 'security_invoker=true');
  perform verify.assert('export_security','participant_summary_v1 runs as the INVOKER, not its creator',
    'security_invoker=true', coalesce(v_summ,'NOT SET'), v_summ = 'security_invoker=true');
end $$;

-- The behavioural half of the same property: a participant reading the export
-- must get nothing, and a researcher must get the rows.
do $$
declare v_as_p int; v_as_r int; v_err text := '';
begin
  begin
    perform verify.become(verify.uid('P1'));
    select count(*) into v_as_p from full_export_v1;
  exception when others then v_as_p := -1; v_err := SQLSTATE;
  end;
  perform verify.unbecome();

  perform verify.become(verify.uid('R1'));
  select count(*) into v_as_r from full_export_v1 where session_id = verify.sid('S1');
  perform verify.unbecome();

  perform verify.assert('export_security','a PARTICIPANT reading full_export_v1 sees nothing',
    '0 rows (or denied)', v_as_p||' row(s) '||v_err, v_as_p <= 0);
  perform verify.assert('export_security','a RESEARCHER reading full_export_v1 sees the session',
    '>0 rows', v_as_r||' row(s)', v_as_r > 0);
end $$;

-- ---- 16.2 the export carries what analysis needs -------------------------
do $$
declare v_missing text;
begin
  select string_agg(c, ', ') into v_missing from unnest(array[
    'correct_answer','correct_option_key','correct_option_text','selected_option_text',
    'is_scored','client_time_origin_ms','selection_change_count',
    'audio_review_verdict','audio_second_verdict'
  ]) c
  where not exists (select 1 from information_schema.columns
                    where table_name='full_export_v1' and column_name=c);
  perform verify.assert('export_shape','full_export_v1 exposes the answer key, option text and both verdicts',
    'all present', coalesce('missing: '||v_missing,'all present'), v_missing is null);
end $$;

-- The answer key must actually RESOLVE, not merely be a column of NULLs.
-- VT.MCQ1 has option A flagged correct and the participant chose A.
do $$
declare v_sel text; v_seltext text; v_key text; v_keytext text;
begin
  select selected_option_key, selected_option_text, correct_option_key, correct_option_text
  into v_sel, v_seltext, v_key, v_keytext
  from full_export_v1 where session_id = verify.sid('S1') and item_code = 'VT.MCQ1';

  perform verify.assert('export_shape','the answer key resolves through the view for a choice item',
    'correct_option_key=A with its option text',
    'key='||coalesce(v_key,'NULL')||', text='||coalesce(v_keytext,'NULL'),
    v_key = 'A' and v_keytext is not null);

  perform verify.assert('export_shape','the option the participant SAW resolves, not just its key',
    'selected_option_key=A with its option text',
    'key='||coalesce(v_sel,'NULL')||', text='||coalesce(v_seltext,'NULL'),
    v_sel = 'A' and v_seltext is not null);
end $$;

-- Adding the answer-key join must not multiply rows.
do $$
declare v_view int; v_base int;
begin
  select count(*) into v_view from full_export_v1 where session_id = verify.sid('S1');
  select count(*) into v_base from responses where session_id = verify.sid('S1') and not is_superseded;
  perform verify.assert('export_shape','the export does not fan out rows (answer-key and consent joins)',
    'view row count = base response count',
    'view='||v_view||', base='||v_base, v_view = v_base);
end $$;

-- ---- 16.3 the two silent row-doubling hazards ---------------------------
do $$
declare v_pid uuid; v_err text; v_pass boolean := false;
begin
  select participant_id into v_pid from sessions where id = verify.sid('S1');
  delete from consent_records where participant_id = v_pid;
  insert into consent_records (participant_id, consent_given, consent_date) values (v_pid, true, current_date);
  begin
    insert into consent_records (participant_id, consent_given, consent_date) values (v_pid, true, current_date);
    v_err := 'ACCEPTED (unexpected) -- a second row would DOUBLE every response row in both exports';
  exception when others then v_pass := true; v_err := SQLSTATE||': '||SQLERRM;
  end;
  delete from consent_records where participant_id = v_pid;
  perform verify.assert('row_doubling','a participant cannot have two consent_records rows (0025)',
    'second insert rejected', v_err, v_pass);
end $$;

do $$
declare v_err text; v_pass boolean := false;
begin
  -- VT.MCQ1 already has exactly one option flagged correct.
  begin
    insert into item_options (item_id, option_key, option_text, is_correct)
    values (verify.uid('IMCQ1'), 'Z', 'second correct', true);
    v_err := 'ACCEPTED (unexpected) -- two correct options would DOUBLE every response row for this item';
  exception when others then v_pass := true; v_err := SQLSTATE||': '||SQLERRM;
  end;
  delete from item_options where item_id = verify.uid('IMCQ1') and option_key = 'Z';
  perform verify.assert('row_doubling','an item cannot have two options flagged correct (0025)',
    'second correct option rejected', v_err, v_pass);
end $$;

-- ---- 16.4 second rating: tri-state, distinct raters, no `agreement` ------
do $$
declare v_aid uuid; v_r1 uuid; v_r2 uuid; v_err text; v_pass boolean := false; v_ok boolean := false;
begin
  select a.id into v_aid from audio_recordings a join responses r on r.id=a.response_id
   where r.session_id = verify.sid('S1');
  select id into v_r1 from researchers where email='rater1@badsq-verify.test';
  select id into v_r2 from researchers where email='rater2@badsq-verify.test';

  -- the primary rater may not also be the secondary rater
  begin
    update audio_recordings set secondary_verdict='correct', secondary_rater_id=v_r1 where id=v_aid;
    v_err := 'ACCEPTED (unexpected) -- agreement with oneself is not agreement';
  exception when others then v_pass := true; v_err := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('second_rating','the same researcher cannot be both raters (0026)',
    'rejected', v_err, v_pass);

  -- a different rater may
  begin
    update audio_recordings set secondary_verdict='incorrect', secondary_rating=false,
           secondary_rater_id=v_r2, secondary_rated_at=now() where id=v_aid;
    v_ok := true;
  exception when others then v_ok := false; v_err := SQLSTATE||': '||SQLERRM;
  end;
  perform verify.assert('second_rating','a DIFFERENT researcher can record the second verdict',
    'accepted', case when v_ok then 'accepted' else v_err end, v_ok);
end $$;

do $$
declare v_p text; v_s text;
begin
  select audio_review_verdict, audio_second_verdict into v_p, v_s
  from full_export_v1 where session_id = verify.sid('S1') and item_code = 'VT.AUD1';
  perform verify.assert('second_rating','BOTH verdicts reach the export, over the same three categories',
    'primary=correct, second=incorrect',
    'primary='||coalesce(v_p,'NULL')||', second='||coalesce(v_s,'NULL'),
    v_p = 'correct' and v_s = 'incorrect');
end $$;

do $$
declare v_exists boolean;
begin
  select exists (select 1 from information_schema.columns
                 where table_name='audio_recordings' and column_name='agreement') into v_exists;
  perform verify.assert('second_rating','the misleading generated `agreement` column is gone (0026)',
    'absent -- it read true for a pair that was merely UNRATED',
    case when v_exists then 'still present' else 'absent' end, not v_exists);
end $$;

-- ---- 16.5 retention ------------------------------------------------------
do $$
declare v_dated int; v_n int;
begin
  select count(*), count(a.scheduled_deletion_at) into v_n, v_dated
  from audio_recordings a join responses r on r.id=a.response_id
  where r.session_id = verify.sid('S1');
  perform verify.assert('retention','a new recording gets no deletion date (0033)',
    'at least 1 recording, 0 with a date', v_n||' recording(s), '||v_dated||' with a date',
    v_n > 0 and v_dated = 0);
end $$;

do $$
declare v_dropped int;
begin
  select count(*) into v_dropped from pg_class
   where relname in ('ml_export_v1','ml_snapshots') and relnamespace = 'public'::regnamespace;
  perform verify.assert('schema_hygiene','the superseded ml_export_v1 / ml_snapshots are gone (0025)',
    '0 objects -- a second, staler export view invites analysing the wrong one',
    v_dropped||' still present', v_dropped = 0);
end $$;

-- ---- 16.6 the answer key still never reaches a participant ---------------
-- The whole point of public_items: a participant may read the item bank, but
-- correct_answer is exposed ONLY for demo items, renamed so it cannot be
-- mistaken for the real key.
do $$
declare v_leak int; v_cols text;
begin
  select string_agg(column_name, ', ') into v_cols from information_schema.columns
   where table_name='public_items' and column_name in ('correct_answer','is_correct');
  perform verify.assert('answer_key','public_items exposes no raw correct_answer column',
    'absent', coalesce(v_cols,'absent'), v_cols is null);

  select count(*) into v_leak from information_schema.columns
   where table_name='public_item_options' and column_name='is_correct';
  perform verify.assert('answer_key','public_item_options exposes no is_correct flag',
    'absent', v_leak||' column(s)', v_leak = 0);
end $$;


-- ---- 16.7 the participant-facing views are read-only (0032) --------------
-- Attempts the real write as each client role; a grant check alone would miss
-- another route to the same hole. The savepoint-like inner block undoes a
-- write that wrongly succeeds, so a failure here never alters the item bank.
do $$
declare v_role text; v_op text; v_n int; v_actual text; v_pass boolean;
begin
  foreach v_role in array array['anon','authenticated'] loop
    foreach v_op in array array['update','delete','insert'] loop
      begin
        if v_role = 'anon' then perform verify.become_anon();
        else perform verify.become(verify.uid('P1')); end if;
        if v_op = 'update' then
          update public_items set stimulus_text = 'x' where item_code = 'VT.MCQ1';
        elsif v_op = 'delete' then
          delete from public_items where item_code = 'VT.MCQ2';
        else
          insert into public_items (id, item_code, domain, response_format)
          values (gen_random_uuid(), 'VT.INJECT', '1', 'MCQ_TAP');
        end if;
        get diagnostics v_n = row_count;
        raise exception using errcode = 'P0001', message = 'WRITE ACCEPTED: '||v_n||' row(s)';
      exception when others then
        v_actual := SQLSTATE||': '||SQLERRM; v_pass := SQLSTATE = '42501';
      end;
      perform verify.unbecome();
      perform verify.assert('view_write', v_role||' cannot '||v_op||' items through public_items (0032)',
        'refused with 42501', v_actual, v_pass);
    end loop;
  end loop;
end $$;

-- ============================================================================
-- PART 17 — TEARDOWN
-- ============================================================================
-- NEW IN v7, and not cosmetic. Every earlier version cleaned up at the START
-- of a run and left its fixtures in place at the END, so a database that had
-- ever run this suite permanently contained fixture participants, sessions,
-- responses, audio_recordings, items (VT.*) and researchers
-- (%@badsq-verify.test). Those rows are indistinguishable from real data in
-- both CSV exports -- a fixture participant would appear in an analysis file
-- as a 12-year-old who answered seven items.
--
-- README.md claimed the suite "tears down cleanly". It did not. It does now.
--
-- verify.results is deliberately NOT dropped: the RESULTS query below reads it,
-- and it is the record of the run. Drop the schema by hand when finished:
--     drop schema verify cascade;
do $$
declare v_fixture_sessions uuid[];
begin
  select coalesce(array_agg(id), '{}') into v_fixture_sessions
  from sessions where auth_uid in (select v from verify.ids where k in ('P1','P2'));

  delete from audio_recordings where response_id in (
    select id from responses where session_id = any(v_fixture_sessions));
  delete from responses where session_id = any(v_fixture_sessions);
  delete from consent_records where participant_id in (
    select participant_id from sessions where id = any(v_fixture_sessions) and participant_id is not null);
  -- PART 10 also creates consent rows keyed by assigned_code alone. Missing
  -- these made the sessions delete below fail its FK and abort the teardown.
  delete from consent_records where assigned_code in (
    select assigned_code from sessions where id = any(v_fixture_sessions));
  update sessions set participant_id = null where id = any(v_fixture_sessions);
  delete from participants where created_by_auth_uid in (select v from verify.ids where k in ('P1','P2'));
  delete from sessions where id = any(v_fixture_sessions);

  delete from item_options where item_id in (select v from verify.ids where k like 'I%');
  delete from items where id in (select v from verify.ids where k like 'I%');
  delete from researchers where email like '%@badsq-verify.test';
  delete from auth.users where id in (select v from verify.ids where k in ('P1','P2','UOUT','R1','R2','RGONE'));
end $$;

-- Prove the teardown actually worked, rather than trusting it.
do $$
declare v_left int;
begin
  select
    (select count(*) from items where item_code like 'VT.%')
  + (select count(*) from researchers where email like '%@badsq-verify.test')
  + (select count(*) from sessions where auth_uid in (select v from verify.ids where k in ('P1','P2')))
  + (select count(*) from participants where created_by_auth_uid in (select v from verify.ids where k in ('P1','P2')))
  into v_left;
  perform verify.assert('teardown','no fixture rows are left behind in the real tables',
    '0 fixture rows -- they would otherwise appear in the CSV exports as real participants',
    v_left||' fixture row(s) remaining', v_left = 0);
end $$;


-- ============================================================================
-- RESULTS
-- ============================================================================
select id, section, assertion, expected, actual, pass from verify.results order by id;

select section, count(*) as total,
       count(*) filter (where pass) as passed,
       count(*) filter (where not pass) as failed
from verify.results group by section
union all
select 'TOTAL', count(*), count(*) filter (where pass), count(*) filter (where not pass) from verify.results
order by 1;
