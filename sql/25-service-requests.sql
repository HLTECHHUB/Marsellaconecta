-- Service requests: a neighbor can message any listing without products. It creates an order
-- (no items, total 0) plus a first chat message. Orders of businesses with no owner yet are
-- handled by the admins, so the request is never lost while the business is unclaimed.
create or replace function public.my_business_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select b.id from public.businesses b join public.profiles p on p.id = b.owner_profile_id
   where p.auth_user_id = auth.uid() and not exists (select 1 from public.business_notify n where n.business_id = b.id)
  union
  select n.business_id from public.business_notify n join public.profiles p on p.id = n.profile_id where p.auth_user_id = auth.uid()
  union
  select b.id from public.businesses b where b.owner_profile_id is null and public.is_admin()
$$;
grant execute on function public.my_business_ids() to authenticated;

create or replace function public.request_service(p_business_id uuid, p_message text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_profile uuid; v_name text; v_min int; v_id uuid; v_msg text := trim(coalesce(p_message, ''));
begin
  select id, nullif(trim(coalesce(nombre,'') || ' ' || coalesce(apellido,'')), '') into v_profile, v_name from public.profiles where auth_user_id = auth.uid();
  if v_profile is null then raise exception 'Debes iniciar sesión'; end if;
  if v_msg = '' then raise exception 'Escribe qué necesitas'; end if;
  if public.chat_text_blocked(v_msg) then raise exception 'No se permiten números de teléfono ni enlaces'; end if;
  select response_minutes into v_min from public.businesses where id = p_business_id and estado <> 'Rechazado';
  if v_min is null then raise exception 'Negocio no encontrado'; end if;
  insert into public.orders (business_id, customer_profile_id, items, total, customer_name, due_at)
  values (p_business_id, v_profile, jsonb_build_array(jsonb_build_object('name','Solicitud de servicio','qty',1,'price',0,'service',true)),
          0, v_name, now() + make_interval(mins => v_min)) returning id into v_id;
  insert into public.order_messages (order_id, sender_auth_id, sender_role, body) values (v_id, auth.uid(), 'cliente', left(v_msg, 500));
  return v_id;
end $$;
revoke execute on function public.request_service(uuid, text) from public, anon;
grant execute on function public.request_service(uuid, text) to authenticated;
