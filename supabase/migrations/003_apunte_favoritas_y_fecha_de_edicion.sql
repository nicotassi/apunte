-- Notas favoritas y fecha de edición.
-- favorite:  la nota está marcada como favorita (se ve en "Favoritas" sin importar su carpeta).
-- edited_at: última vez que se editó el título o el texto. Es la "fecha de modificación" que se ve y se ordena;
--            updated_at, en cambio, cambia con cualquier modificación (favorita, fijar, mover, color...) y sirve para sincronizar.
-- Si una versión vieja de la app no manda favorite / edited_at, apunte_push conserva el valor que ya tenían.

alter table public.apunte_notes add column favorite boolean not null default false;
alter table public.apunte_notes add column edited_at bigint;
update public.apunte_notes set edited_at = updated_at where edited_at is null;

create or replace function public.apunte_push(p_rows jsonb) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare r jsonb; base bigint; new_rev bigint; ok jsonb := '[]'::jsonb; conflicts jsonb := '[]'::jsonb;
begin
  if auth.uid() is null then raise exception 'Hace falta iniciar sesión'; end if;
  if jsonb_array_length(p_rows) > 200 then raise exception 'Demasiadas notas en un solo pedido'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    base := nullif(r->>'base_rev','')::bigint;
    new_rev := null;
    if base is null then
      insert into public.apunte_notes (id, title, body, folder, tags, color, pinned, favorite, trashed, deleted, created_at, updated_at, edited_at)
      values (r->>'id', coalesce(r->>'title',''), coalesce(r->>'body',''), nullif(r->>'folder',''),
              coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(r->'tags','[]'::jsonb)) x), '{}'),
              nullif(r->>'color',''), coalesce((r->>'pinned')::boolean,false), coalesce((r->>'favorite')::boolean,false),
              coalesce((r->>'trashed')::boolean,false), coalesce((r->>'deleted')::boolean,false), (r->>'created_at')::bigint, (r->>'updated_at')::bigint,
              coalesce(nullif(r->>'edited_at','')::bigint, (r->>'updated_at')::bigint))
      on conflict (user_id, id) do nothing
      returning rev into new_rev;
    else
      update public.apunte_notes set title = coalesce(r->>'title',''), body = coalesce(r->>'body',''), folder = nullif(r->>'folder',''),
             tags = coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(r->'tags','[]'::jsonb)) x), '{}'),
             color = nullif(r->>'color',''), pinned = coalesce((r->>'pinned')::boolean,false),
             favorite = case when r ? 'favorite' then coalesce((r->>'favorite')::boolean,false) else favorite end,
             trashed = coalesce((r->>'trashed')::boolean,false),
             deleted = coalesce((r->>'deleted')::boolean,false), updated_at = (r->>'updated_at')::bigint,
             edited_at = case when r ? 'edited_at' then nullif(r->>'edited_at','')::bigint else edited_at end
       where user_id = auth.uid() and id = r->>'id' and rev = base
      returning rev into new_rev;
    end if;
    if new_rev is null then conflicts := conflicts || to_jsonb(r->>'id');
    else ok := ok || jsonb_build_object('id', r->>'id', 'rev', new_rev); end if;
  end loop;
  return jsonb_build_object('ok', ok, 'conflicts', conflicts);
end $$;
