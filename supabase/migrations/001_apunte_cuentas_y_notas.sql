-- Apunte: cuentas con invitación y notas privadas por cuenta.
-- Todo con prefijo apunte_ para no mezclarse con las demás tablas del proyecto.

create sequence if not exists public.apunte_rev;

-- ───────── Notas (una fila por nota; borrar = marcar deleted y vaciar el contenido) ─────────
create table public.apunte_notes (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null check (id ~ '^[a-z0-9]{10}$'),
  title text not null default '' check (length(title) <= 500),
  body text not null default '' check (length(body) <= 1000000),
  folder text check (length(folder) <= 300),
  tags text[] not null default '{}' check (cardinality(tags) <= 50),
  color text check (color in ('terracota','naranja','amarillo','verde','turquesa','azul','violeta','rosa')),
  pinned boolean not null default false,
  trashed boolean not null default false,
  deleted boolean not null default false,
  created_at bigint not null,
  updated_at bigint not null,
  rev bigint not null default nextval('public.apunte_rev'),
  primary key (user_id, id)
);
create index apunte_notes_rev_idx on public.apunte_notes (user_id, rev);
alter table public.apunte_notes enable row level security;

create policy "apunte notas: leer las propias" on public.apunte_notes for select to authenticated using (user_id = (select auth.uid()));
create policy "apunte notas: crear las propias" on public.apunte_notes for insert to authenticated with check (user_id = (select auth.uid()));
create policy "apunte notas: editar las propias" on public.apunte_notes for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
-- sin policy de delete: borrar = marcar deleted

-- La versión (rev) la pone siempre el servidor y no se puede mover una nota de cuenta
create function public.apunte_touch() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and (new.user_id <> old.user_id or new.id <> old.id) then
    raise exception 'No se puede cambiar el dueño de una nota';
  end if;
  new.rev := nextval('public.apunte_rev');
  return new;
end $$;
create trigger apunte_touch before insert or update on public.apunte_notes for each row execute function public.apunte_touch();

-- Subir varias notas de una vez, con control de versiones: si otro dispositivo la cambió mientras tanto, se devuelve como conflicto
create function public.apunte_push(p_rows jsonb) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare r jsonb; base bigint; new_rev bigint; ok jsonb := '[]'::jsonb; conflicts jsonb := '[]'::jsonb;
begin
  if auth.uid() is null then raise exception 'Hace falta iniciar sesión'; end if;
  if jsonb_array_length(p_rows) > 200 then raise exception 'Demasiadas notas en un solo pedido'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    base := nullif(r->>'base_rev','')::bigint;
    new_rev := null;
    if base is null then
      insert into public.apunte_notes (id, title, body, folder, tags, color, pinned, trashed, deleted, created_at, updated_at)
      values (r->>'id', coalesce(r->>'title',''), coalesce(r->>'body',''), nullif(r->>'folder',''),
              coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(r->'tags','[]'::jsonb)) x), '{}'),
              nullif(r->>'color',''), coalesce((r->>'pinned')::boolean,false), coalesce((r->>'trashed')::boolean,false),
              coalesce((r->>'deleted')::boolean,false), (r->>'created_at')::bigint, (r->>'updated_at')::bigint)
      on conflict (user_id, id) do nothing
      returning rev into new_rev;
    else
      update public.apunte_notes set title = coalesce(r->>'title',''), body = coalesce(r->>'body',''), folder = nullif(r->>'folder',''),
             tags = coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(r->'tags','[]'::jsonb)) x), '{}'),
             color = nullif(r->>'color',''), pinned = coalesce((r->>'pinned')::boolean,false), trashed = coalesce((r->>'trashed')::boolean,false),
             deleted = coalesce((r->>'deleted')::boolean,false), updated_at = (r->>'updated_at')::bigint
       where user_id = auth.uid() and id = r->>'id' and rev = base
      returning rev into new_rev;
    end if;
    if new_rev is null then conflicts := conflicts || to_jsonb(r->>'id');
    else ok := ok || jsonb_build_object('id', r->>'id', 'rev', new_rev); end if;
  end loop;
  return jsonb_build_object('ok', ok, 'conflicts', conflicts);
end $$;

-- ───────── Invitaciones, perfiles y administradores (solo accesibles por funciones) ─────────
create table public.apunte_admins (user_id uuid primary key references auth.users(id) on delete cascade);
create table public.apunte_invites (
  code text primary key,
  label text not null default '',
  max_uses int not null default 1 check (max_uses between 1 and 1000),
  uses int not null default 0,
  expires_at timestamptz,
  revoked boolean not null default false,
  makes_admin boolean not null default false,
  created_at timestamptz not null default now()
);
create table public.apunte_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  invite_code text,
  recovery_hash text,
  created_at timestamptz not null default now()
);
create unique index apunte_profiles_email_idx on public.apunte_profiles (lower(email));
create table public.apunte_attempts (id bigint generated always as identity primary key, key text not null, at timestamptz not null default now());
create index apunte_attempts_key_idx on public.apunte_attempts (key, at);
alter table public.apunte_admins enable row level security;
alter table public.apunte_invites enable row level security;
alter table public.apunte_profiles enable row level security;
alter table public.apunte_attempts enable row level security;
revoke all on public.apunte_admins, public.apunte_invites, public.apunte_profiles, public.apunte_attempts from anon, authenticated;

-- ¿Es válido este código? (para avisar antes de intentar crear la cuenta)
create function public.apunte_check_invite(p_code text) returns boolean language sql security definer set search_path = '' as $$
  select exists (select 1 from public.apunte_invites i where i.code = upper(trim(p_code)) and not i.revoked and i.uses < i.max_uses and (i.expires_at is null or i.expires_at > now()));
$$;

create function public.apunte_is_admin() returns boolean language sql security definer set search_path = '' as $$
  select exists (select 1 from public.apunte_admins a where a.user_id = auth.uid());
$$;

create function public.apunte_admin_list_invites() returns table (code text, label text, max_uses int, uses int, expires_at timestamptz, revoked boolean, created_at timestamptz)
language plpgsql security definer set search_path = '' as $$
begin
  if not public.apunte_is_admin() then raise exception 'Solo para administradores'; end if;
  return query select i.code, i.label, i.max_uses, i.uses, i.expires_at, i.revoked, i.created_at from public.apunte_invites i order by i.created_at desc limit 200;
end $$;

create function public.apunte_admin_create_invite(p_label text, p_max_uses int, p_days int) returns text
language plpgsql security definer set search_path = '' as $$
declare raw text; c text;
begin
  if not public.apunte_is_admin() then raise exception 'Solo para administradores'; end if;
  raw := upper(substr(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 1, 16));
  c := substr(raw,1,4) || '-' || substr(raw,5,4) || '-' || substr(raw,9,4) || '-' || substr(raw,13,4);
  insert into public.apunte_invites (code, label, max_uses, expires_at)
  values (c, left(coalesce(p_label,''), 80), greatest(1, least(coalesce(p_max_uses,1), 100)), case when coalesce(p_days,0) > 0 then now() + make_interval(days => p_days) end);
  return c;
end $$;

create function public.apunte_admin_revoke_invite(p_code text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.apunte_is_admin() then raise exception 'Solo para administradores'; end if;
  update public.apunte_invites set revoked = true where code = upper(trim(p_code));
end $$;

create function public.apunte_admin_stats() returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not public.apunte_is_admin() then raise exception 'Solo para administradores'; end if;
  return jsonb_build_object('users', (select count(*) from public.apunte_profiles), 'notes', (select count(*) from public.apunte_notes where not deleted),
                            'open_invites', (select count(*) from public.apunte_invites where not revoked and uses < max_uses and (expires_at is null or expires_at > now())));
end $$;

grant execute on function public.apunte_check_invite(text) to anon, authenticated;
grant execute on function public.apunte_is_admin(), public.apunte_push(jsonb), public.apunte_admin_list_invites(),
  public.apunte_admin_create_invite(text,int,int), public.apunte_admin_revoke_invite(text), public.apunte_admin_stats() to authenticated;
revoke execute on function public.apunte_is_admin(), public.apunte_push(jsonb), public.apunte_admin_list_invites(),
  public.apunte_admin_create_invite(text,int,int), public.apunte_admin_revoke_invite(text), public.apunte_admin_stats(), public.apunte_touch() from anon, public;

-- ───────── Fotos: una carpeta privada por cuenta ─────────
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('apunte-images', 'apunte-images', false, 5242880, array['image/jpeg','image/png','image/webp','image/gif'])
on conflict (id) do nothing;
create policy "apunte fotos: ver las propias" on storage.objects for select to authenticated using (bucket_id = 'apunte-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "apunte fotos: subir las propias" on storage.objects for insert to authenticated with check (bucket_id = 'apunte-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "apunte fotos: cambiar las propias" on storage.objects for update to authenticated using (bucket_id = 'apunte-images' and (storage.foldername(name))[1] = (select auth.uid())::text) with check (bucket_id = 'apunte-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "apunte fotos: borrar las propias" on storage.objects for delete to authenticated using (bucket_id = 'apunte-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
