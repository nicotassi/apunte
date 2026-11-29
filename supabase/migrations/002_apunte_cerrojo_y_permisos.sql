-- Clave secreta que solo conoce la función del servidor (nadie más puede leer esta tabla)
create table public.apunte_secrets (name text primary key, value text not null);
alter table public.apunte_secrets enable row level security;
revoke all on public.apunte_secrets from anon, authenticated;
insert into public.apunte_secrets (name, value) values ('signup_gate', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));

-- El registro solo pasa si trae esa clave (la pone la función del servidor al crear la cuenta).
-- Así nadie puede crear cuentas llamando directo a /auth/v1/signup.
create function public.apunte_gate_signup() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(new.raw_user_meta_data->>'apunte_gate', '') <> (select value from public.apunte_secrets where name = 'signup_gate') then
    raise exception 'El registro es solo por invitación' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger apunte_gate_signup before insert on auth.users for each row execute function public.apunte_gate_signup();
revoke execute on function public.apunte_gate_signup() from anon, authenticated, public;

-- Devolver un uso de invitación si la cuenta no llegó a crearse (solo la función del servidor)
create function public.apunte_release_invite(p_code text) returns void language sql security definer set search_path = '' as $$
  update public.apunte_invites set uses = greatest(uses - 1, 0) where code = p_code;
$$;
revoke execute on function public.apunte_release_invite(text) from anon, authenticated, public;
grant execute on function public.apunte_release_invite(text) to service_role;
