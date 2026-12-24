-- Cola del bot: 1 hora entre publicaciones, y la persona elige si esperar o publicar ahora.

create or replace function public.bot_cola_intervalo()
returns interval
language sql stable
set search_path = ''
as $$
  select make_interval(mins => coalesce(
    (select value::integer from public.config where key = 'bot_cola_minutos'), 60));
$$;

-- Hora en que saldría una noticia que entrara ahora a la cola.
create or replace function public.bot_cola_turno()
returns timestamptz
language sql stable
set search_path = ''
as $$
  select greatest(now(), public.bot_cola_libre())
    + public.bot_cola_intervalo() * (select count(*) from public.bot_drafts where status = 'queued');
$$;

drop function if exists public.bot_publicar(uuid, integer, text, boolean);

-- p_modo: 'normal' publica solo si no hay que esperar (si no, no hace nada y el bot pregunta),
-- 'cola' espera su turno y 'ahora' se salta la fila.
create or replace function public.bot_publicar(p_id uuid, p_version integer, p_de text, p_modo text)
returns setof public.bot_drafts
language plpgsql
set search_path = ''
as $$
declare
  espera boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(724001);
  espera := p_modo <> 'ahora' and (
    coalesce(public.bot_cola_libre() > now(), false)
    or exists (select 1 from public.bot_drafts where status = 'queued')
  );
  if espera and p_modo = 'normal' then return; end if;
  return query
    update public.bot_drafts d
    set status = case when espera then 'queued' else 'publishing' end,
        queued_at = case when espera then now() end,
        publicado_en = case when espera then null else now() end
    where d.id = p_id and d.version = p_version
      and d.image_path is not null and d.cuerpo is not null
      and ((d.status = 'open' and d.wa_from = p_de) or (p_modo = 'ahora' and d.status = 'queued'))
    returning d.*;
end;
$$;

revoke all on function public.bot_cola_turno(), public.bot_publicar(uuid, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.bot_cola_turno(), public.bot_publicar(uuid, integer, text, text)
  to service_role;
