-- Videos en el bot de WhatsApp. "video" = recibido, aún sin saber si es vertical u horizontal.
-- En los videos, image_path guarda la URL de Canva (dura 24 horas) en vez de un archivo del bucket.
alter table public.bot_drafts
  add column if not exists formato text not null default 'imagen'
    check (formato in ('imagen', 'video', 'vertical', 'horizontal'));
