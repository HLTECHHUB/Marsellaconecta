-- Business claims: a signed-in neighbor asks to become the owner of an existing
-- listing (e.g. the ones imported without an owner). An admin approves or rejects.
create table if not exists public.business_claims (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  note text,
  status text not null default 'pendiente' check (status in ('pendiente','aprobado','rechazado')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index if not exists business_claims_one_pending
  on public.business_claims (business_id, profile_id) where status = 'pendiente';

alter table public.business_claims enable row level security;
create policy "claims_select_own_or_admin" on public.business_claims for select to authenticated
  using (public.is_admin() or profile_id in (select id from public.profiles where auth_user_id = auth.uid()));
-- No direct insert/update/delete: everything goes through the functions below.

create or replace function public.request_business_claim(p_business_id uuid, p_note text)
returns text language plpgsql security definer set search_path = public as $$
declare v_profile uuid;
begin
  select id into v_profile from public.profiles where auth_user_id = auth.uid();
  if v_profile is null then raise exception 'Crea tu cuenta primero.'; end if;
  if not exists (select 1 from public.businesses where id = p_business_id and owner_profile_id is null and estado <> 'Rechazado') then
    return 'no_disponible';
  end if;
  insert into public.business_claims (business_id, profile_id, note)
    values (p_business_id, v_profile, left(trim(coalesce(p_note,'')), 500))
    on conflict do nothing;
  return 'enviado';
end $$;

create or replace function public.resolve_business_claim(p_claim_id uuid, p_approve boolean)
returns boolean language plpgsql security definer set search_path = public as $$
declare c public.business_claims;
begin
  if not public.is_admin() then raise exception 'Solo administradores.'; end if;
  select * into c from public.business_claims where id = p_claim_id and status = 'pendiente';
  if c.id is null then return false; end if;
  if p_approve then
    update public.businesses set owner_profile_id = c.profile_id where id = c.business_id and owner_profile_id is null;
    if not found then return false; end if;
    update public.business_claims set status = 'aprobado', resolved_at = now() where id = c.id;
    update public.business_claims set status = 'rechazado', resolved_at = now() where business_id = c.business_id and status = 'pendiente';
  else
    update public.business_claims set status = 'rechazado', resolved_at = now() where id = c.id;
  end if;
  return true;
end $$;

revoke execute on function public.request_business_claim(uuid, text) from public, anon;
revoke execute on function public.resolve_business_claim(uuid, boolean) from public, anon;
grant execute on function public.request_business_claim(uuid, text) to authenticated;
grant execute on function public.resolve_business_claim(uuid, boolean) to authenticated;
