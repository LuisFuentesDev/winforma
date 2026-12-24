-- Bot de WhatsApp: borradores, control de mensajes repetidos y candados.
-- Todo es solo para el service role: RLS activo y sin políticas.

create table public.bot_drafts (
  id uuid primary key default gen_random_uuid(),
  wa_from text not null,
  status text not null default 'open'
    check (status in ('open', 'publishing', 'published', 'cancelled', 'error')),
  etiqueta text not null,
  category text,
  titular text not null,
  cuerpo text,
  canva_asset_id text,
  image_path text,
  -- version cambia con cualquier edición: un botón antiguo no puede publicar.
  version integer not null default 1,
  -- render_rev cambia solo cuando hay que rehacer la gráfica.
  render_rev integer not null default 1,
  ig_media_id text,
  permalink text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index bot_drafts_from_idx on public.bot_drafts (wa_from, created_at desc);
create unique index bot_drafts_ig_media_idx on public.bot_drafts (ig_media_id)
  where ig_media_id is not null;
alter table public.bot_drafts enable row level security;

create table public.bot_messages (
  id text primary key,
  created_at timestamptz not null default now()
);
alter table public.bot_messages enable row level security;

create table public.bot_locks (
  name text primary key,
  expires_at timestamptz not null
);
alter table public.bot_locks enable row level security;

-- Devuelve true si se obtuvo el candado. Vence solo, por si la función se cae.
create or replace function public.bot_take_lock(lock_name text, seconds integer)
returns boolean
language sql
set search_path = ''
as $$
  with taken as (
    insert into public.bot_locks as l (name, expires_at)
    values (lock_name, now() + make_interval(secs => seconds))
    on conflict (name) do update set expires_at = excluded.expires_at
      where l.expires_at < now()
    returning 1
  )
  select exists (select 1 from taken);
$$;

revoke all on function public.bot_take_lock(text, integer) from public, anon, authenticated;
grant execute on function public.bot_take_lock(text, integer) to service_role;

-- Privado: las gráficas sin publicar no deben poder verse desde afuera.
insert into storage.buckets (id, name, public)
values ('bot-drafts', 'bot-drafts', false)
on conflict (id) do nothing;
