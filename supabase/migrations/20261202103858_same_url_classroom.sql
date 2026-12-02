alter table iwb_score_private.rooms
  add column join_id uuid unique,
  add column join_until timestamptz,
  add column board_a uuid,
  add column board_b uuid;
create index iwb_rooms_join_until on iwb_score_private.rooms(join_until) where join_id is not null;

create function iwb_score_private.open_walkin()
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare review uuid;
begin
  perform pg_advisory_xact_lock(64129612816712934);
  if exists (select 1 from iwb_score_private.rooms where join_id is not null and join_until > now()) then
    return null;
  end if;
  review := (iwb_score_private.create_room()->>'review')::uuid;
  update iwb_score_private.rooms
    set join_id = gen_random_uuid(), join_until = now() + interval '2 hours'
    where review_token = review;
  return jsonb_build_object('review', review, 'walkin', true);
end;
$$;

create function iwb_score_private.join_walkin(p_side text, p_board uuid)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  room iwb_score_private.rooms;
  team_token uuid;
begin
  if p_side is null or p_side not in ('a','b') or p_board is null then return null; end if;
  select * into room from iwb_score_private.rooms
    where join_id is not null and join_until > now() order by join_until desc limit 1 for update;
  if not found then return jsonb_build_object('status', 'local'); end if;

  if p_side = 'a' then
    if room.board_a is not null and room.board_a <> p_board then return jsonb_build_object('status', 'taken'); end if;
    team_token := room.team_a_token;
    update iwb_score_private.rooms set board_a = p_board,
      board_b = case when board_b = p_board then null else board_b end,
      team_b_token = case when board_b = p_board then gen_random_uuid() else team_b_token end
      where review_token = room.review_token;
  else
    if room.board_b is not null and room.board_b <> p_board then return jsonb_build_object('status', 'taken'); end if;
    team_token := room.team_b_token;
    update iwb_score_private.rooms set board_b = p_board,
      board_a = case when board_a = p_board then null else board_a end,
      team_a_token = case when board_a = p_board then gen_random_uuid() else team_a_token end
      where review_token = room.review_token;
  end if;
  return jsonb_build_object('status', 'joined', 'id', room.join_id, 'token', team_token);
end;
$$;

create function iwb_score_private.release_walkin(p_team uuid)
returns boolean language plpgsql security definer set search_path = ''
as $$
begin
  update iwb_score_private.rooms
    set board_a = case when team_a_token = p_team then null else board_a end,
        board_b = case when team_b_token = p_team then null else board_b end,
        team_a_token = case when team_a_token = p_team then gen_random_uuid() else team_a_token end,
        team_b_token = case when team_b_token = p_team then gen_random_uuid() else team_b_token end
  where join_id is not null and join_until > now() and (team_a_token = p_team or team_b_token = p_team);
  return found;
end;
$$;

create function iwb_score_private.end_walkin(p_review uuid)
returns boolean language plpgsql security definer set search_path = ''
as $$
begin
  update iwb_score_private.rooms set join_until = now()
    where review_token = p_review and join_id is not null and join_until > now();
  return found;
end;
$$;

create or replace function iwb_score_private.read_room(p_review uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('a', team_a, 'b', team_b, 'open', join_until > now())
  from iwb_score_private.rooms
  where review_token = p_review and created_at > now() - interval '30 days';
$$;

create or replace function iwb_score_private.save_score(p_team uuid, p_points int[], p_progress int[], p_completed int)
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
  where (team_a_token = p_team or team_b_token = p_team) and created_at > now() - interval '30 days'
    and (join_id is null or join_until > now());
  return found;
end;
$$;

create function public.iwb_open_walkin()
returns jsonb language sql set search_path = ''
as $$ select iwb_score_private.open_walkin() $$;
revoke all on function iwb_score_private.open_walkin() from public, anon, authenticated;
revoke all on function public.iwb_open_walkin() from public, anon, authenticated;
grant execute on function iwb_score_private.open_walkin() to anon;
grant execute on function public.iwb_open_walkin() to anon;

create function public.iwb_join_walkin(p_side text, p_board uuid)
returns jsonb language sql set search_path = ''
as $$ select iwb_score_private.join_walkin(p_side, p_board) $$;
revoke all on function iwb_score_private.join_walkin(text,uuid) from public, anon, authenticated;
revoke all on function public.iwb_join_walkin(text,uuid) from public, anon, authenticated;
grant execute on function iwb_score_private.join_walkin(text,uuid) to anon;
grant execute on function public.iwb_join_walkin(text,uuid) to anon;

create function public.iwb_release_walkin(p_team uuid)
returns boolean language sql set search_path = ''
as $$ select iwb_score_private.release_walkin(p_team) $$;
revoke all on function iwb_score_private.release_walkin(uuid) from public, anon, authenticated;
revoke all on function public.iwb_release_walkin(uuid) from public, anon, authenticated;
grant execute on function iwb_score_private.release_walkin(uuid) to anon;
grant execute on function public.iwb_release_walkin(uuid) to anon;

create function public.iwb_end_walkin(p_review uuid)
returns boolean language sql set search_path = ''
as $$ select iwb_score_private.end_walkin(p_review) $$;
revoke all on function iwb_score_private.end_walkin(uuid) from public, anon, authenticated;
revoke all on function public.iwb_end_walkin(uuid) from public, anon, authenticated;
grant execute on function iwb_score_private.end_walkin(uuid) to anon;
grant execute on function public.iwb_end_walkin(uuid) to anon;

