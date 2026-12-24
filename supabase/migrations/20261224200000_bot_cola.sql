-- Cola del bot de WhatsApp: una publicación cada 30 minutos.
-- Para cambiar el intervalo: config.key = 'bot_cola_minutos'.

alter table public.bot_drafts drop constraint bot_drafts_status_check;
alter table public.bot_drafts add constraint bot_drafts_status_check
  check (status in ('open', 'queued', 'publishing', 'published', 'cancelled', 'error'));

alter table public.bot_drafts
  add column if not exists queued_at timestamptz,
  -- Momento en que empezó a publicarse. Desde ahí se cuenta la espera de la siguiente.
  add column if not exists publicado_en timestamptz;

update public.bot_drafts set publicado_en = updated_at
  where status = 'published' and publicado_en is null;

create or replace function public.bot_cola_intervalo()
returns interval
language sql stable
set search_path = ''
as $$
  select make_interval(mins => coalesce(
    (select value::integer from public.config where key = 'bot_cola_minutos'), 30));
$$;

-- Hora desde la que puede salir otra publicación. Null si nunca ha salido ninguna.
-- "error" cuenta: Instagram no confirmó, pero pudo haberse publicado.
create or replace function public.bot_cola_libre()
returns timestamptz
language sql stable
set search_path = ''
as $$
  select max(publicado_en) + public.bot_cola_intervalo()
  from public.bot_drafts
  where status in ('publishing', 'published', 'error');
$$;

-- Aprueba un borrador: sale altiro si hay espacio (o si es "ahora") y si no, queda en cola.
-- El candado evita que dos publicaciones simultáneas ocupen el mismo turno.
create or replace function public.bot_publicar(p_id uuid, p_version integer, p_de text, p_ahora boolean)
returns setof public.bot_drafts
language plpgsql
set search_path = ''
as $$
declare
  espera boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(724001);
  espera := not p_ahora and (
    coalesce(public.bot_cola_libre() > now(), false)
    or exists (select 1 from public.bot_drafts where status = 'queued')
  );
  return query
    update public.bot_drafts d
    set status = case when espera then 'queued' else 'publishing' end,
        queued_at = case when espera then now() end,
        publicado_en = case when espera then null else now() end
    where d.id = p_id and d.version = p_version
      and d.image_path is not null and d.cuerpo is not null
      and ((d.status = 'open' and d.wa_from = p_de) or (p_ahora and d.status = 'queued'))
    returning d.*;
end;
$$;

-- Toma la siguiente de la cola, solo si ya le toca.
create or replace function public.bot_siguiente()
returns setof public.bot_drafts
language plpgsql
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(724001);
  if public.bot_cola_libre() > now() then return; end if;
  return query
    update public.bot_drafts d
    set status = 'publishing', publicado_en = now()
    where d.id = (select q.id from public.bot_drafts q where q.status = 'queued' order by q.queued_at limit 1)
    returning d.*;
end;
$$;

-- La cola en orden, con la hora estimada de salida.
create or replace function public.bot_cola()
returns table (id uuid, version integer, wa_from text, titular text, sale_en timestamptz)
language sql stable
set search_path = ''
as $$
  select d.id, d.version, d.wa_from, d.titular,
    greatest(now(), public.bot_cola_libre())
      + public.bot_cola_intervalo() * (row_number() over (order by d.queued_at) - 1)
  from public.bot_drafts d
  where d.status = 'queued'
  order by d.queued_at;
$$;

revoke all on function public.bot_cola_intervalo(), public.bot_cola_libre(), public.bot_siguiente(),
  public.bot_cola(), public.bot_publicar(uuid, integer, text, boolean) from public, anon, authenticated;
grant execute on function public.bot_cola_intervalo(), public.bot_cola_libre(), public.bot_siguiente(),
  public.bot_cola(), public.bot_publicar(uuid, integer, text, boolean) to service_role;

-- Revisa cada minuto, pero solo llama al bot cuando a alguna ya le toca.
-- La llamada va sin clave a propósito: solo puede sacar lo que ya está aprobado y en hora.
select cron.schedule(
  'bot-cola-winforma',
  '* * * * *',
  $$
  select net.http_post(
    url := 'https://rogafinwshzgornhrxap.supabase.co/functions/v1/whatsapp-bot?cola=1',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb
  )
  where exists (select 1 from public.bot_drafts where status = 'queued')
    and coalesce(public.bot_cola_libre() <= now(), true);
  $$
);
