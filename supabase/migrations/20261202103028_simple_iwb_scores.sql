create schema iwb_score_private;
revoke all on schema iwb_score_private from public;
grant usage on schema iwb_score_private to anon;

create table iwb_score_private.rooms (
  review_token uuid primary key default gen_random_uuid(),
  team_a_token uuid not null unique default gen_random_uuid(),
  team_b_token uuid not null unique default gen_random_uuid(),
  created_at timestamptz not null default now(),
  team_a jsonb,
  team_b jsonb
);
create index iwb_rooms_created_at on iwb_score_private.rooms(created_at);
alter table iwb_score_private.rooms enable row level security;
revoke all on iwb_score_private.rooms from public, anon, authenticated;

create function iwb_score_private.create_room()
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  room iwb_score_private.rooms;
begin
  perform pg_advisory_xact_lock(64129612816712933);
  if (select count(*) from iwb_score_private.rooms where created_at > now() - interval '1 hour') >= 120 then
    raise exception 'Please wait before creating another session.';
  end if;
  delete from iwb_score_private.rooms where created_at < now() - interval '30 days';
  insert into iwb_score_private.rooms default values returning * into room;
  return jsonb_build_object('review', room.review_token, 'a', room.team_a_token, 'b', room.team_b_token);
end;
$$;

create function iwb_score_private.read_room(p_review uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('a', team_a, 'b', team_b)
  from iwb_score_private.rooms
  where review_token = p_review and created_at > now() - interval '30 days';
$$;

create function iwb_score_private.save_score(p_team uuid, p_points int[], p_progress int[], p_completed int)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  limits int[] := array[12,6,9,6];
  snapshot jsonb;
begin
  if p_team is null or p_completed is null or p_completed not between 0 and 4
    or array_dims(p_points) is distinct from '[1:4]'
    or array_dims(p_progress) is distinct from '[1:4]' then
    return false;
  end if;
  for i in 1..4 loop
    if p_points[i] is null or p_points[i] not between 0 and 150
      or p_progress[i] is null or p_progress[i] not between 0 and limits[i]
      or (i <= p_completed and p_progress[i] <> limits[i]) then
      return false;
    end if;
  end loop;
  snapshot := jsonb_build_object('points', p_points, 'progress', p_progress, 'completed', p_completed, 'updated_at', now());
  update iwb_score_private.rooms
    set team_a = case when team_a_token = p_team then snapshot else team_a end,
        team_b = case when team_b_token = p_team then snapshot else team_b end
  where (team_a_token = p_team or team_b_token = p_team) and created_at > now() - interval '30 days';
  return found;
end;
$$;

revoke all on function iwb_score_private.create_room() from public, anon, authenticated;
revoke all on function iwb_score_private.read_room(uuid) from public, anon, authenticated;
revoke all on function iwb_score_private.save_score(uuid,int[],int[],int) from public, anon, authenticated;
grant execute on function iwb_score_private.create_room() to anon;
grant execute on function iwb_score_private.read_room(uuid) to anon;
grant execute on function iwb_score_private.save_score(uuid,int[],int[],int) to anon;

create function public.iwb_create_score_room()
returns jsonb language sql set search_path = ''
as $$ select iwb_score_private.create_room() $$;

create function public.iwb_read_score_room(p_review uuid)
returns jsonb language sql stable set search_path = ''
as $$ select iwb_score_private.read_room(p_review) $$;

create function public.iwb_save_score(p_team uuid, p_points int[], p_progress int[], p_completed int)
returns boolean language sql set search_path = ''
as $$ select iwb_score_private.save_score(p_team, p_points, p_progress, p_completed) $$;

revoke all on function public.iwb_create_score_room() from public, anon, authenticated;
revoke all on function public.iwb_read_score_room(uuid) from public, anon, authenticated;
revoke all on function public.iwb_save_score(uuid,int[],int[],int) from public, anon, authenticated;
grant execute on function public.iwb_create_score_room() to anon;
grant execute on function public.iwb_read_score_room(uuid) to anon;
grant execute on function public.iwb_save_score(uuid,int[],int[],int) to anon;

