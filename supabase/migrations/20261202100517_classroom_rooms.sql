create table studio_private.room_hosts (
  session_id uuid primary key references public.studio_sessions(id) on delete cascade,
  owner_id uuid not null,
  shared_board boolean not null,
  expires_at timestamptz not null
);
create index studio_room_hosts_owner_idx on studio_private.room_hosts(owner_id, shared_board, expires_at desc);
alter table studio_private.room_hosts enable row level security;
revoke all on studio_private.room_hosts from public, anon, authenticated;

create function studio_private.owns_room(p_session uuid, p_shared_only boolean default false)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from studio_private.room_hosts
    where session_id = p_session and owner_id = (select auth.uid())
      and (not p_shared_only or shared_board)
  );
$$;
revoke all on function studio_private.owns_room(uuid, boolean) from public, anon;
grant execute on function studio_private.owns_room(uuid, boolean) to authenticated;

create function studio_private.room_unexpired(p_session uuid)
returns boolean language sql stable set search_path = ''
as $$
  select not exists (
    select 1 from studio_private.room_hosts
    where session_id = p_session and expires_at <= now()
  );
$$;
revoke all on function studio_private.room_unexpired(uuid) from public, anon, authenticated;

create function studio_private.start_room(p_shared boolean)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  host_id uuid := auth.uid();
  room_id uuid;
  room_expiry timestamptz := now() + interval '6 hours';
begin
  if host_id is null or not coalesce((auth.jwt()->>'is_anonymous')::boolean, false) then
    raise exception 'Open this activity in a classroom browser';
  end if;
  if p_shared is null then raise exception 'Choose a classroom setup'; end if;

  perform pg_advisory_xact_lock(hashtextextended(host_id::text, 0));
  select h.session_id, h.expires_at into room_id, room_expiry
  from studio_private.room_hosts h
  join public.studio_sessions s on s.id = h.session_id
  where h.owner_id = host_id and h.shared_board = p_shared and h.expires_at > now() and not s.closed
  order by h.expires_at desc limit 1;

  if room_id is null then
    if (select count(*) from studio_private.room_hosts
        where owner_id = host_id and expires_at > now() - interval '18 hours') >= 12 then
      raise exception 'Too many rooms have been started on this browser today';
    end if;
    room_expiry := now() + interval '6 hours';
    insert into public.studio_sessions(label) values ('Creative Media Teamwork') returning id into room_id;
    insert into studio_private.room_hosts values (room_id, host_id, p_shared, room_expiry);
    insert into public.studio_scores(session_id, team, joined)
      values (room_id, 'A', p_shared), (room_id, 'B', p_shared);

    if not p_shared then
      insert into studio_private.invites(session_id, team, code)
      values (room_id, 'A', upper(substr(replace(gen_random_uuid()::text,'-',''),1,12))),
             (room_id, 'B', upper(substr(replace(gen_random_uuid()::text,'-',''),1,12)));
    end if;
  end if;
  return jsonb_build_object('session_id', room_id, 'expires_at', room_expiry);
end;
$$;
revoke all on function studio_private.start_room(boolean) from public, anon;
grant execute on function studio_private.start_room(boolean) to authenticated;

create function public.studio_start_room(p_shared boolean)
returns jsonb language sql set search_path = ''
as $$ select studio_private.start_room(p_shared) $$;
revoke all on function public.studio_start_room(boolean) from public, anon;
grant execute on function public.studio_start_room(boolean) to authenticated;

CREATE OR REPLACE FUNCTION studio_private.close_session(p_session uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin if not (studio_private.is_teacher() or studio_private.owns_room(p_session)) then raise exception 'Teacher access required'; end if; update public.studio_sessions set closed=true where id=p_session; return found; end $function$
;
CREATE OR REPLACE FUNCTION studio_private.get_codes(p_session uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
 if not (studio_private.is_teacher() or studio_private.owns_room(p_session)) then raise exception 'Teacher access required'; end if;
 return (select jsonb_object_agg(team,code) from studio_private.invites where session_id=p_session);
end $function$
;
CREATE OR REPLACE FUNCTION studio_private.join_team(p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare inv studio_private.invites%rowtype; is_closed boolean;
begin
 if auth.uid() is null or studio_private.is_teacher() or coalesce((auth.jwt()->>'is_anonymous')::boolean,false)=false then raise exception 'Use the team entry screen'; end if;
 select * into inv from studio_private.invites where code=upper(trim(p_code)) for update;
 if not found then raise exception 'Invalid team code'; end if;
 select closed or not studio_private.room_unexpired(id) into is_closed
 from public.studio_sessions where id=inv.session_id for share; 
 if studio_private.owns_room(inv.session_id) then raise exception 'Open this link on a different screen or in a separate browser profile'; end if;
 if is_closed then raise exception 'Session closed'; end if;
 if inv.user_id is not null and inv.user_id<>auth.uid() then raise exception 'This team is already joined on another browser'; end if;
 if exists(select 1 from studio_private.invites where session_id=inv.session_id and user_id=auth.uid() and team<>inv.team) then raise exception 'Use a separate board or browser profile for the other team'; end if;
 update studio_private.invites set user_id=auth.uid() where session_id=inv.session_id and team=inv.team;
 update public.studio_scores set joined=true,updated_at=now() where session_id=inv.session_id and team=inv.team;
 return jsonb_build_object('session_id',inv.session_id,'team',inv.team,'expires_at',(select expires_at from studio_private.room_hosts where session_id=inv.session_id));
end $function$
;

CREATE OR REPLACE FUNCTION studio_private.record_answer(p_session uuid, p_question integer, p_choice integer, p_board_team text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare t text; q public.studio_questions%rowtype; k studio_private.keys%rowtype; previous public.studio_answers%rowtype; next_id int; success boolean;
begin
 t := studio_private.my_team(p_session);
 if p_board_team in ('A','B') and studio_private.owns_room(p_session, true) then
   t := p_board_team;
 elsif p_board_team is not null then
   raise exception 'Shared whiteboard access required';
 end if;
 if auth.uid() is null or t is null then raise exception 'Team access required'; end if;
 perform 1 from public.studio_sessions where id=p_session and not closed and studio_private.room_unexpired(id) for share;
 if not found then raise exception 'Session closed'; end if;
 perform 1 from public.studio_scores where session_id=p_session and team=t for update;
 select * into q from public.studio_questions where id=p_question;
 if not found or p_choice is null or p_choice<0 or p_choice>=jsonb_array_length(q.options) then raise exception 'Invalid answer'; end if;
 select * into k from studio_private.keys where id=p_question;
 select * into previous from public.studio_answers where session_id=p_session and team=t and question_id=p_question;
 if found then return jsonb_build_object('correct',previous.correct,'choice',previous.choice,'answer',k.answer,'explanation',k.explanation); end if;
 select min(id) into next_id from public.studio_questions where not exists(select 1 from public.studio_answers x where x.session_id=p_session and x.team=t and x.question_id=studio_questions.id);
 if p_question is distinct from next_id then raise exception 'Complete activities in order'; end if;
 success:=p_choice=k.answer;
 insert into public.studio_answers(session_id,team,question_id,choice,correct) values(p_session,t,p_question,p_choice,success);
 update public.studio_scores set answered=answered+1,correct=correct+case when success then 1 else 0 end,
 score=(select round(sum(case when a.correct then 150.0/(select count(*) from public.studio_questions qq where qq.mission=z.mission) else 0 end),2) from public.studio_answers a join public.studio_questions z on a.question_id=z.id where a.session_id=p_session and a.team=t),updated_at=now() where session_id=p_session and team=t;
 return jsonb_build_object('correct',success,'choice',p_choice,'answer',k.answer,'explanation',k.explanation);
end $function$
;
revoke all on function studio_private.record_answer(uuid, integer, integer, text) from public, anon, authenticated;
CREATE OR REPLACE FUNCTION studio_private.record_observation(p_session uuid, p_scenario text, p_ratings jsonb, p_board_team text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare t text; v jsonb;
begin
 t := studio_private.my_team(p_session);
 if p_board_team in ('A','B') and studio_private.owns_room(p_session, true) then
   t := p_board_team;
 elsif p_board_team is not null then
   raise exception 'Shared whiteboard access required';
 end if;
 if auth.uid() is null or t is null then raise exception 'Team access required'; end if;
 perform 1 from public.studio_sessions where id=p_session and not closed and studio_private.room_unexpired(id) for share;
 if not found then raise exception 'Session closed'; end if;
 if p_scenario is null or p_scenario not in ('The missing script','The humiliating director','The overworked teammate') or p_ratings is null or jsonb_typeof(p_ratings)<>'array' or jsonb_array_length(p_ratings)<>6 then raise exception 'Invalid observation'; end if;
 for v in select value from jsonb_array_elements(p_ratings) loop if v not in ('1'::jsonb,'2'::jsonb,'3'::jsonb,'4'::jsonb,'5'::jsonb) then raise exception 'Invalid rating'; end if; end loop;
 insert into public.studio_observations(session_id,team,scenario,ratings) values(p_session,t,p_scenario,p_ratings) on conflict(session_id,team,scenario) do update set ratings=excluded.ratings,submitted_at=now();
 return true;
end $function$
;
revoke all on function studio_private.record_observation(uuid, text, jsonb, text) from public, anon, authenticated;

create or replace function studio_private.submit_answer(p_session uuid, p_question integer, p_choice integer)
returns jsonb language sql security definer set search_path = ''
as $$ select studio_private.record_answer(p_session, p_question, p_choice, null) $$;

create or replace function studio_private.save_observation(p_session uuid, p_scenario text, p_ratings jsonb)
returns boolean language sql security definer set search_path = ''
as $$ select studio_private.record_observation(p_session, p_scenario, p_ratings, null) $$;

create function studio_private.board_answer(p_session uuid, p_team text, p_question integer, p_choice integer)
returns jsonb language sql security definer set search_path = ''
as $$ select studio_private.record_answer(p_session, p_question, p_choice, p_team) $$;
revoke all on function studio_private.board_answer(uuid, text, integer, integer) from public, anon;
grant execute on function studio_private.board_answer(uuid, text, integer, integer) to authenticated;

create function studio_private.board_observation(p_session uuid, p_team text, p_scenario text, p_ratings jsonb)
returns boolean language sql security definer set search_path = ''
as $$ select studio_private.record_observation(p_session, p_scenario, p_ratings, p_team) $$;
revoke all on function studio_private.board_observation(uuid, text, text, jsonb) from public, anon;
grant execute on function studio_private.board_observation(uuid, text, text, jsonb) to authenticated;

create function public.studio_board_answer(p_session uuid, p_team text, p_question integer, p_choice integer)
returns jsonb language sql set search_path = ''
as $$ select studio_private.board_answer(p_session, p_team, p_question, p_choice) $$;
revoke all on function public.studio_board_answer(uuid, text, integer, integer) from public, anon;
grant execute on function public.studio_board_answer(uuid, text, integer, integer) to authenticated;

create function public.studio_board_observation(p_session uuid, p_team text, p_scenario text, p_ratings jsonb)
returns boolean language sql set search_path = ''
as $$ select studio_private.board_observation(p_session, p_team, p_scenario, p_ratings) $$;
revoke all on function public.studio_board_observation(uuid, text, text, jsonb) from public, anon;
grant execute on function public.studio_board_observation(uuid, text, text, jsonb) to authenticated;

alter policy studio_session_read on public.studio_sessions
  using (studio_private.is_teacher() or studio_private.owns_room(id) or studio_private.my_team(id) is not null);
alter policy studio_score_read on public.studio_scores
  using (studio_private.is_teacher() or studio_private.owns_room(session_id) or studio_private.my_team(session_id) is not null);
alter policy studio_answers_read on public.studio_answers
  using (studio_private.is_teacher() or studio_private.owns_room(session_id) or studio_private.my_team(session_id) = team);
alter policy studio_observations_read on public.studio_observations
  using (studio_private.is_teacher() or studio_private.owns_room(session_id) or studio_private.my_team(session_id) = team);

