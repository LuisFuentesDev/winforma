import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  buildCaption,
  CAPTION_MAX,
  categoryFor,
  HELP,
  parseCommand,
  parsePost,
  santiagoTime,
  videoFormat,
  validSignature,
  WEB_MIN,
  webLength,
} from "./logic.ts";

const env = (name: string, fallback = "") => Deno.env.get(name) ?? fallback;

const BASE_URL = env("BASE_URL").replace(/\/$/, "");
const SERVICE_KEY = env("BASE_SERVICE_ROLE_KEY");
const WA_TOKEN = env("WHATSAPP_TOKEN");
const WA_PHONE_ID = env("WHATSAPP_PHONE_NUMBER_ID");
const WA_VERIFY_TOKEN = env("WHATSAPP_VERIFY_TOKEN");
const WA_APP_SECRET = env("WHATSAPP_APP_SECRET");
// Números autorizados, con código de país. WHATSAPP_ALLOWED lleva varios separados por coma;
// para sumar a una persona sin reescribir la lista: WHATSAPP_ALLOWED_NOMBRE=569...
const WA_ALLOWED = Object.entries(Deno.env.toObject())
  .filter(([name]) => name === "WHATSAPP_ALLOWED" || name.startsWith("WHATSAPP_ALLOWED_"))
  .flatMap(([, value]) => value.split(","))
  .map((n) => n.replace(/\D/g, "")).filter(Boolean);
const CANVA_ID = env("CANVA_CLIENT_ID");
const CANVA_SECRET = env("CANVA_CLIENT_SECRET");
const CANVA_TEMPLATE = env("CANVA_TEMPLATE_ID", "EAHefZasyig");
const CANVA_VIDEO_TEMPLATES = {
  vertical: env("CANVA_TEMPLATE_VERTICAL", "EAHeqQKBDA4"),
  horizontal: env("CANVA_TEMPLATE_HORIZONTAL", "EAHeqSb6eNg"),
};
const SITE_URL = env("SITE_URL", "https://winforma.cl").replace(/\/$/, "");

const WA_API = "https://graph.facebook.com/v25.0";
const IG_API = "https://graph.instagram.com";
const CANVA_API = "https://api.canva.com/rest/v1";
const BUCKET = "bot-drafts";
const SITE = "winforma";
const BOT_URL = `${BASE_URL}/functions/v1/whatsapp-bot`;

// La función tiene 256 MB de memoria y vive máximo 150 s.
const VIDEO_MAX = 60 * 1024 * 1024;
const WA_VIDEO_MAX = 16 * 1024 * 1024; // límite de WhatsApp para enviar videos
const STEP_MS = 50_000;
const WAIT_MAX_MS = 12 * 60_000;

const db = createClient(BASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

type Draft = {
  id: string;
  wa_from: string;
  status: string;
  etiqueta: string;
  category: string | null;
  formato: "imagen" | "video" | "vertical" | "horizontal";
  titular: string;
  cuerpo: string | null;
  canva_asset_id: string | null;
  image_path: string | null;
  version: number;
  render_rev: number;
};

type Media = { id: string; caption?: string; mime_type?: string };

type Message = {
  id: string;
  from: string;
  type: string;
  text?: { body: string };
  image?: Media;
  video?: Media;
  document?: Media;
  interactive?: { button_reply?: { id: string }; list_reply?: { id: string } };
};

type Queued = Pick<Draft, "id" | "version" | "wa_from" | "titular"> & { sale_en: string };

/** Trabajo externo en espera. Viaja completo entre una ejecución y la siguiente. */
type Step = {
  stage: "asset-uploads" | "autofills" | "exports" | "instagram";
  id: string;
  draftId: string;
  rev: number;
  since: number;
};

/** Error cuyo texto se le puede mostrar a la persona. */
class UserError extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function must<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(`Base de datos: ${result.error.message}`);
  return result.data;
}

// deno-lint-ignore no-explicit-any
async function request(label: string, url: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.timeout(45_000), ...init });
  const text = await response.text();
  if (!response.ok) {
    console.error(`${label} ${response.status}: ${text.slice(0, 500)}`);
    throw new UserError(`${label} respondió con error ${response.status}.`);
  }
  return text ? JSON.parse(text) : {};
}

async function download(label: string, url: string, headers: HeadersInit = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new UserError(`${label}: no pude descargar el archivo.`);
  return new Uint8Array(await response.arrayBuffer());
}

// ---------- WhatsApp ----------

function send(to: string, message: Record<string, unknown>) {
  return request("WhatsApp", `${WA_API}/${WA_PHONE_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, ...message }),
  });
}

const buttons = (draft: { id: string; version: number }, options: [string, string][]) => ({
  buttons: options.map(([action, title]) => ({
    type: "reply",
    reply: { id: `${action}:${draft.id}:${draft.version}`, title },
  })),
});

const say = (to: string, body: string) => send(to, { type: "text", text: { body } });

async function whatsappMedia(id: string) {
  const auth = { Authorization: `Bearer ${WA_TOKEN}` };
  const { url, file_size } = await request("WhatsApp", `${WA_API}/${id}`, { headers: auth });
  if (file_size > VIDEO_MAX) {
    throw new UserError(`El archivo pesa ${Math.round(file_size / 1048576)} MB y el máximo es 60 MB.`);
  }
  return download("WhatsApp", url, auth);
}

// ---------- Canva ----------

async function config(key: string): Promise<string> {
  const row = must(await db.from("config").select("value").eq("key", key).maybeSingle());
  return row?.value ?? "";
}

async function saveConfig(values: Record<string, string>) {
  const updated_at = new Date().toISOString();
  must(await db.from("config").upsert(
    Object.entries(values).map(([key, value]) => ({ key, value, updated_at })),
  ));
}

async function canvaToken(): Promise<string> {
  // El refresh token de Canva sirve una sola vez: solo una ejecución puede renovarlo.
  for (let attempt = 0; attempt < 30; attempt++) {
    const saved = await config("canva_access_token");
    if (saved) {
      const { token, expires } = JSON.parse(saved);
      if (expires > Date.now() + 120_000) return token;
    }
    if (!must(await db.rpc("bot_take_lock", { lock_name: "canva_token", seconds: 60 }))) {
      await sleep(1000);
      continue;
    }
    try {
      // El secreto solo sirve la primera vez; después manda el que se guarda en config.
      const refresh = await config("canva_refresh_token") || env("CANVA_REFRESH_TOKEN");
      if (!refresh) throw new UserError("Falta conectar Canva con el bot.");
      const data = await request("Canva", `${CANVA_API}/oauth/token`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa(`${CANVA_ID}:${CANVA_SECRET}`)}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
      });
      await saveConfig({
        canva_refresh_token: data.refresh_token,
        canva_access_token: JSON.stringify({
          token: data.access_token,
          expires: Date.now() + data.expires_in * 1000,
        }),
      });
      return data.access_token;
    } finally {
      await db.from("bot_locks").delete().eq("name", "canva_token");
    }
  }
  throw new UserError("Canva está ocupado. Intenta de nuevo en un minuto.");
}

// deno-lint-ignore no-explicit-any
async function canva(path: string, init: RequestInit = {}): Promise<any> {
  const { job } = await request("Canva", `${CANVA_API}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${await canvaToken()}`, ...init.headers },
  });
  if (job.status === "failed") {
    console.error(`Canva ${path}: ${JSON.stringify(job.error)}`);
    throw new UserError("Canva no pudo terminar la pieza.");
  }
  return job;
}

const canvaJson = (path: string, body: unknown): RequestInit & { path: string } => ({
  path,
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function canvaWait({ path, ...init }: RequestInit & { path: string }) {
  let job = await canva(path, init);
  for (let attempt = 0; job.status === "in_progress" && attempt < 25; attempt++) {
    await sleep(1500);
    job = await canva(`${path}/${job.id}`);
  }
  if (job.status !== "success") throw new UserError("Canva se demoró demasiado. Intenta de nuevo.");
  return job;
}

const canvaUpload = (draftId: string, body: Uint8Array<ArrayBuffer>) => ({
  path: "asset-uploads",
  method: "POST",
  headers: {
    "Content-Type": "application/octet-stream",
    "Asset-Upload-Metadata": JSON.stringify({ name_base64: btoa(`bot-${draftId}`) }),
  },
  body,
  signal: AbortSignal.timeout(60_000),
});

// deno-lint-ignore no-explicit-any
function designId(job: any): string {
  const { id, url } = job.result.design;
  const found = id ?? url?.match(/\/design\/([^/?]+)/)?.[1];
  if (!found) throw new UserError("Canva no entregó la pieza.");
  return found;
}

// ---------- Borradores ----------

async function openDraft(from: string): Promise<Draft | null> {
  return must(await db.from("bot_drafts").select("*").eq("wa_from", from).eq("status", "open")
    .order("created_at", { ascending: false }).limit(1).maybeSingle());
}

/** Edita solo si nadie cambió el borrador entremedio. */
async function edit(draft: Draft, changes: Partial<Draft>): Promise<Draft> {
  const updated = must(await db.from("bot_drafts")
    .update({ ...changes, version: draft.version + 1, updated_at: new Date().toISOString() })
    .eq("id", draft.id).eq("version", draft.version).eq("status", "open")
    .select("*").maybeSingle());
  if (!updated) throw new UserError("El borrador cambió recién. Manda el cambio otra vez.");
  return updated;
}

/** Borra solo los borradores cancelados hace más de un día. Las noticias publicadas no se tocan. */
async function cleanUp() {
  const old: Draft[] = must(await db.from("bot_drafts").select("*").eq("status", "cancelled")
    .lt("updated_at", new Date(Date.now() - 86_400_000).toISOString()).limit(10))!;
  for (const draft of old) {
    if (draft.formato === "imagen") {
      const files = Array.from({ length: draft.render_rev }, (_, i) => `${draft.id}/${i + 1}.jpg`);
      must(await db.storage.from(BUCKET).remove(files));
    }
    if (draft.canva_asset_id) {
      await request("Canva", `${CANVA_API}/assets/${draft.canva_asset_id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${await canvaToken()}` },
      }).catch(console.error); // Si ya no está en Canva, igual se borra el borrador.
    }
    must(await db.from("bot_drafts").delete().eq("id", draft.id).eq("status", "cancelled"));
  }
}

async function signedUrl(path: string) {
  return must(await db.storage.from(BUCKET).createSignedUrl(path, 3600))!.signedUrl;
}

/** WhatsApp solo muestra videos MP4 livianos; los demás van con un enlace. */
async function fitsWhatsapp(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  await response.body?.cancel();
  const size = Number(response.headers.get("content-length"));
  return response.ok && size > 0 && size <= WA_VIDEO_MAX &&
    !!response.headers.get("content-type")?.startsWith("video/mp4");
}

async function preview(id: string) {
  const draft: Draft | null = must(await db.from("bot_drafts").select("*").eq("id", id).maybeSingle());
  if (!draft || draft.status !== "open" || !draft.image_path || !draft.cuerpo) return;

  const caption = buildCaption(draft.titular, draft.cuerpo);
  const notes = [`Web: ${draft.category ?? "sección automática"}`];
  if (caption.length > CAPTION_MAX) {
    notes.push(`⚠️ Tiene ${caption.length} caracteres e Instagram permite ${CAPTION_MAX}. Acórtalo con /cuerpo.`);
  }
  if (webLength(caption) < WEB_MIN) notes.push("⚠️ El texto es muy corto y no llegará a la web.");

  // deno-lint-ignore no-explicit-any
  let header: any;
  if (draft.formato === "imagen") {
    header = { type: "image", image: { link: await signedUrl(draft.image_path) } };
  } else if (await fitsWhatsapp(draft.image_path)) {
    header = { type: "video", video: { link: draft.image_path } };
  } else {
    notes.unshift(`Ver video: ${BOT_URL}?video=${draft.id}`);
  }
  const shown = caption.length > 700 ? `${caption.slice(0, 700).trim()}…` : caption;

  await send(draft.wa_from, {
    type: "interactive",
    interactive: {
      type: "button",
      header,
      body: { text: `${shown}\n\n${notes.join("\n")}` },
      action: buttons(draft, [["publicar", "Publicar"], ["corregir", "Corregir"], ["cancelar", "Cancelar"]]),
    },
  });
}

async function render(draft: Draft) {
  if (draft.formato !== "imagen") return renderVideo(draft);
  const autofill = await canvaWait(canvaJson("autofills", {
    brand_template_id: CANVA_TEMPLATE,
    title: `BOT - ${draft.titular}`.slice(0, 100),
    data: {
      foto: { type: "image", asset_id: draft.canva_asset_id },
      etiqueta: { type: "text", text: draft.etiqueta },
      titular: { type: "text", text: draft.titular },
    },
  }));
  const { urls } = await canvaWait(canvaJson("exports", {
    design_id: designId(autofill),
    format: { type: "jpg", quality: 90 },
  }));

  const path = `${draft.id}/${draft.render_rev}.jpg`;
  must(await db.storage.from(BUCKET).upload(path, await download("Canva", urls[0]), {
    contentType: "image/jpeg",
    upsert: true,
  }));
  // Si el titular volvió a cambiar mientras tanto, esta gráfica ya no sirve.
  must(await db.from("bot_drafts").update({ image_path: path })
    .eq("id", draft.id).eq("render_rev", draft.render_rev));
  await preview(draft.id);
}

// ---------- Videos y esperas largas ----------

async function start(draft: Draft, { path, ...init }: RequestInit & { path: string }): Promise<Step> {
  const { id } = await canva(path, init);
  return { stage: path as Step["stage"], id, draftId: draft.id, rev: draft.render_rev, since: Date.now() };
}

const startVideo = (draft: Draft) =>
  start(draft, canvaJson("autofills", {
    brand_template_id: CANVA_VIDEO_TEMPLATES[draft.formato as "vertical" | "horizontal"],
    title: `BOT - ${draft.titular}`.slice(0, 100),
    data: {
      video: { type: "video", asset_id: draft.canva_asset_id },
      titular: { type: "text", text: draft.titular },
    },
  }));

const renderVideo = async (draft: Draft) => advance(await startVideo(draft));

/** Revisa un trabajo. Devuelve el mismo paso si sigue en curso, el siguiente, o null si terminó. */
async function check(step: Step, draft: Draft): Promise<Step | null> {
  if (step.stage === "instagram") return checkInstagram(step, draft);
  // Se canceló o cambió el titular: otra ejecución está haciendo la versión nueva.
  if (draft.status !== "open") return null;
  if (step.stage !== "asset-uploads" && draft.render_rev !== step.rev) return null;

  const job = await canva(`${step.stage}/${step.id}`);
  if (job.status === "in_progress") return step;

  if (step.stage === "asset-uploads") {
    const { id, metadata, thumbnail } = job.asset;
    if (metadata?.duration > 900) throw new UserError("El video dura más de 15 minutos, el máximo de Instagram.");
    // Se relee porque el titular pudo cambiar mientras subía el video.
    const current: Draft = must(await db.from("bot_drafts")
      .update({ canva_asset_id: id, formato: videoFormat(metadata ?? thumbnail) })
      .eq("id", draft.id).select("*").single())!;
    return current.status === "open" ? startVideo(current) : null;
  }
  if (step.stage === "autofills") {
    return start(draft, canvaJson("exports", {
      design_id: designId(job),
      format: { type: "mp4", quality: `${draft.formato}_1080p` },
    }));
  }
  must(await db.from("bot_drafts").update({ image_path: job.urls[0] })
    .eq("id", draft.id).eq("render_rev", step.rev));
  await preview(draft.id);
  return null;
}

/** Avanza hasta terminar. Si falta mucho, sigue en otra ejecución para no pasar el límite de tiempo. */
async function advance(first: Step) {
  const until = Date.now() + STEP_MS;
  let step: Step | null = first;
  while (step) {
    const current: Step = step;
    const draft: Draft = must(await db.from("bot_drafts").select("*").eq("id", current.draftId).single())!;
    try {
      if (Date.now() - current.since > WAIT_MAX_MS) {
        throw new UserError("El proceso se demoró demasiado. Intenta de nuevo.");
      }
      step = await check(current, draft);
      if (step && Date.now() > until) {
        return await request("Bot", BOT_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify(step),
        });
      }
    } catch (error) {
      // Todavía no se publica nada, así que se puede reintentar con el mismo botón.
      if (current.stage === "instagram") {
        must(await db.from("bot_drafts").update({ status: "open" })
          .eq("id", draft.id).eq("status", "publishing"));
      }
      return report(draft.wa_from, error, current.stage === "instagram" ? draft : undefined);
    }
    if (step === current) await sleep(3000);
  }
}

async function newPost(from: string, media: Media) {
  const command = parseCommand(media.caption ?? "");
  if (command?.name !== "post") return say(from, HELP);
  const post = parsePost(command);
  if (!post.etiqueta || !post.titular) {
    return say(from, `Falta la sección o el titular.\n\n${HELP}`);
  }
  const mime = media.mime_type ?? "image/jpeg";
  const isVideo = /^video\/(mp4|quicktime)/.test(mime);
  if (!isVideo && !/^image\/(jpeg|png|webp|heic)/.test(mime)) {
    return say(from, "No puedo usar ese archivo. Manda una foto JPG o PNG, o un video MP4.");
  }

  must(await db.from("bot_drafts").update({ status: "cancelled" })
    .eq("wa_from", from).eq("status", "open"));
  const draft: Draft = must(await db.from("bot_drafts").insert({
    ...post,
    wa_from: from,
    category: categoryFor(post.etiqueta),
    formato: isVideo ? "video" : "imagen",
  }).select("*").single())!;

  await say(
    from,
    (isVideo ? "Armando el video, puede demorar unos minutos." : "Armando la gráfica, demora unos segundos.") +
      (post.titular.length > 90 ? "\n⚠️ El titular es largo y puede no caber." : "") +
      (post.cuerpo ? "" : "\nMientras, mándame el cuerpo de la noticia."),
  );

  const upload = canvaUpload(draft.id, await whatsappMedia(media.id));
  if (isVideo) return advance(await start(draft, upload));
  const { asset } = await canvaWait(upload);
  // Se relee porque el titular pudo cambiar mientras subía la foto.
  const current: Draft = must(await db.from("bot_drafts").update({ canva_asset_id: asset.id })
    .eq("id", draft.id).select("*").single())!;
  if (current.status === "open") await render(current);
}

async function onText(from: string, text: string) {
  const command = parseCommand(text);
  if (command?.name === "post") {
    return say(from, "Manda la foto o el video con /post escrito en el mismo mensaje.");
  }
  if (command?.name === "cola") return showQueue(from);
  const draft = await openDraft(from);
  if (!draft) return say(from, HELP);

  const value = command ? [command.arg, command.body].filter(Boolean).join("\n") : text.trim();
  if (command?.name === "cancelar") {
    await edit(draft, { status: "cancelled" });
    return say(from, "Borrador cancelado.");
  }
  if (command?.name === "titular" && value) {
    const updated = await edit(draft, {
      titular: value.replace(/\s+/g, " "),
      image_path: null,
      render_rev: draft.render_rev + 1,
    });
    await say(from, "Cambiando el titular…");
    // Sin archivo subido aún, la primera versión ya saldrá con el titular nuevo.
    return updated.canva_asset_id ? render(updated) : undefined;
  }
  if (value && (command?.name === "cuerpo" || (!command && !draft.cuerpo))) {
    const updated = await edit(draft, { cuerpo: value });
    if (!updated.image_path) await say(from, "Texto guardado. Te muestro la vista previa apenas esté lista.");
    return preview(draft.id);
  }
  return say(from, HELP);
}

// ---------- Publicación ----------

async function instagramToken() {
  return await config(`instagram_access_token:${SITE}`) || env("INSTAGRAM_ACCESS_TOKEN");
}

async function instagram() {
  const headers = { Authorization: `Bearer ${await instagramToken()}`, "Content-Type": "application/json" };
  const me = await request("Instagram", `${IG_API}/me?fields=user_id`, { headers });
  return { account: String(me.user_id ?? me.id), headers };
}

/** Pide a instagram-sync que cree la noticia. Devuelve su dirección, o null si aún no aparece. */
async function publishToWeb(permalink: string): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(5000);
    await request("Web", `${BASE_URL}/functions/v1/instagram-sync?site=${SITE}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, "Content-Type": "application/json" },
      body: "{}",
    });
    const article = must(await db.from("articles").select("slug")
      .eq("source_url", permalink).eq("site", SITE).maybeSingle());
    if (article) return `${SITE_URL}/articulo/${article.slug}`;
  }
  return null;
}

const queue = async (): Promise<Queued[]> => must(await db.rpc("bot_cola")) ?? [];

/** Muestra una noticia en cola, con sus botones. */
async function queueCard(from: string, id: string) {
  const item = (await queue()).find((row) => row.id === id);
  if (!item) return say(from, "Esa noticia ya no está en la cola.");
  const options: [string, string][] = [["ahora", "Publicar ahora"], ["cancelar", "Cancelar"]];
  if (item.wa_from === from) options.splice(1, 0, ["corregir", "Corregir"]);
  return send(from, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: `🕒 En cola: *${item.titular.slice(0, 300)}*\nSale cerca de las ${santiagoTime(item.sale_en)}.` },
      action: buttons(item, options),
    },
  });
}

async function showQueue(from: string) {
  const items = await queue();
  if (!items.length) return say(from, "No hay noticias en cola.");
  const more = items.length > 10 ? `\nMuestro las primeras 10 de ${items.length}.` : "";
  return send(from, {
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: `Noticias en cola: ${items.length}. Elige una para publicarla ahora, corregirla o cancelarla.${more}` },
      action: {
        button: "Ver cola",
        sections: [{
          title: "En orden de salida",
          rows: items.slice(0, 10).map((item) => ({
            id: `ver:${item.id}:${item.version}`,
            title: santiagoTime(item.sale_en),
            description: item.titular.slice(0, 72),
          })),
        }],
      },
    },
  });
}

/** Hay que esperar turno: la persona decide si esperar o publicar ahora. */
async function offerQueue(draft: Draft) {
  const waiting = (await queue()).length;
  const turn: string = must(await db.rpc("bot_cola_turno"));
  const reason = waiting
    ? `Hay ${waiting === 1 ? "1 noticia" : `${waiting} noticias`} en cola.`
    : "La última noticia salió hace poco.";
  return send(draft.wa_from, {
    type: "interactive",
    interactive: {
      type: "button",
      body: {
        text: `🕒 ${reason}\n*${draft.titular.slice(0, 300)}*\n\nSi la agregas a la cola, saldría cerca de las ${santiagoTime(turn)}.`,
      },
      action: buttons(draft, [["ahora", "Publicar ahora"], ["cola", "Agregar a la cola"], ["cancelar", "Cancelar"]]),
    },
  });
}

async function publish(from: string, id: string, version: number, mode: "normal" | "cola" | "ahora") {
  const saved: Draft | null = must(await db.from("bot_drafts").select("*").eq("id", id).maybeSingle());
  if (saved?.status === "open" && saved.version === version && saved.cuerpo &&
    buildCaption(saved.titular, saved.cuerpo).length > CAPTION_MAX) {
    return say(from, `El texto pasa los ${CAPTION_MAX} caracteres. Acórtalo con /cuerpo.`);
  }
  // Cambio atómico: dos toques al botón, o un botón antiguo, no publican dos veces.
  const [draft]: Draft[] = must(
    await db.rpc("bot_publicar", { p_id: id, p_version: version, p_de: from, p_modo: mode }),
  ) ?? [];
  if (!draft) {
    if (saved?.status === "queued") return queueCard(from, id);
    const ready = saved?.status === "open" && saved.wa_from === from && saved.version === version &&
      saved.image_path && saved.cuerpo;
    return ready && mode === "normal"
      ? offerQueue(saved)
      : say(from, "Esa vista previa ya no está vigente. Usa la más reciente.");
  }
  if (draft.status === "queued") return queueCard(from, id);
  if (draft.wa_from !== from) await say(from, `Publicando ahora: *${draft.titular}*`);
  return publishNow(draft);
}

/** La llama el cron cada vez que a una noticia le toca salir. */
async function publishNext() {
  const [draft]: Draft[] = must(await db.rpc("bot_siguiente")) ?? [];
  if (draft) await publishNow(draft);
}

/** El borrador ya viene tomado, en estado "publishing". */
async function publishNow(draft: Draft) {
  const from = draft.wa_from;
  const caption = buildCaption(draft.titular, draft.cuerpo!);
  let container: string;
  try {
    // Si este aviso falla, la noticia sale igual.
    await say(from, `Publicando en Instagram: *${draft.titular}*` +
      (draft.formato === "imagen" ? "" : "\nLos videos demoran unos minutos, te aviso.")).catch(console.error);
    const media = draft.formato === "imagen"
      ? { image_url: await signedUrl(draft.image_path!) }
      // La portada se toma a los 2 segundos, cuando el titular ya está en pantalla.
      : { media_type: "REELS", video_url: draft.image_path, share_to_feed: true, thumb_offset: 2000 };
    const { account, headers } = await instagram();
    ({ id: container } = await request("Instagram", `${IG_API}/${account}/media`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...media, caption }),
    }));
  } catch (error) {
    // Todavía no se publica nada, así que se puede reintentar con el mismo botón.
    must(await db.from("bot_drafts").update({ status: "open" }).eq("id", draft.id));
    return report(from, error, draft);
  }
  return advance({ stage: "instagram", id: container, draftId: draft.id, rev: draft.render_rev, since: Date.now() });
}

async function checkInstagram(step: Step, draft: Draft): Promise<Step | null> {
  if (draft.status !== "publishing") return null;
  const { account, headers } = await instagram();
  const { status_code, status } = await request(
    "Instagram",
    `${IG_API}/${step.id}?fields=status_code,status`,
    { headers },
  );
  if (status_code === "IN_PROGRESS") return step;
  if (status_code !== "FINISHED") {
    console.error(`Instagram ${status_code}: ${status}`);
    throw new UserError(draft.formato === "imagen"
      ? "Instagram no pudo procesar la gráfica."
      : "Instagram no pudo procesar el video. Si la vista previa tiene más de un día, venció: rehazla con /titular.");
  }
  // Desde aquí puede haberse publicado: un error nunca debe reabrir el borrador.
  await finish(draft, step.id, account, headers).catch((error) => report(draft.wa_from, error));
  return null;
}

async function finish(draft: Draft, container: string, account: string, headers: HeadersInit) {
  const from = draft.wa_from;
  const caption = buildCaption(draft.titular, draft.cuerpo!);
  const setStatus = async (values: Record<string, unknown>) =>
    must(await db.from("bot_drafts").update(values).eq("id", draft.id));

  let mediaId: string;
  try {
    ({ id: mediaId } = await request("Instagram", `${IG_API}/${account}/media_publish`, {
      method: "POST",
      headers,
      body: JSON.stringify({ creation_id: container }),
    }));
  } catch (error) {
    // Pudo publicarse aunque fallara la respuesta: no se reintenta solo.
    await setStatus({ status: "error" });
    console.error("media_publish", error);
    return say(from, "⚠️ Instagram no confirmó la publicación. Revisa la cuenta antes de mandarla otra vez.");
  }

  await setStatus({ status: "published", ig_media_id: mediaId, updated_at: new Date().toISOString() });

  let permalink = "";
  let web: string | null = null;
  try {
    ({ permalink } = await request("Instagram", `${IG_API}/${mediaId}?fields=permalink`, { headers }));
    await setStatus({ permalink });
    if (webLength(caption) >= WEB_MIN) web = await publishToWeb(permalink);
  } catch (error) {
    // Ya está en Instagram: el cron de la web lo recogerá en la próxima revisión.
    console.error("web", error);
  }
  const webStatus = web ??
    (webLength(caption) < WEB_MIN ? "no se sube, el texto es muy corto" : "aparecerá en la próxima revisión automática");
  return say(from, `✅ Publicado: *${draft.titular}*\nInstagram: ${permalink || "listo"}\nWeb: ${webStatus}`);
}

async function onButton(from: string, buttonId: string) {
  const [action, id, version] = buttonId.split(":");
  if (action === "publicar") return publish(from, id, Number(version), "normal");
  if (action === "ahora" || action === "cola") return publish(from, id, Number(version), action);
  if (action === "ver") return queueCard(from, id);

  const draft = await openDraft(from);
  const queued = (await queue()).find((item) => item.id === id);
  if (queued) return leaveQueue(from, queued, action, draft);
  if (!draft || draft.id !== id) return say(from, "Ese borrador ya no está abierto.");
  if (action === "cancelar") {
    await edit(draft, { status: "cancelled" });
    return say(from, "Borrador cancelado.");
  }
  return say(from, HOW_TO_EDIT);
}

const HOW_TO_EDIT =
  "Mándame el cambio así:\n\n/titular nuevo titular\n\n/cuerpo nuevo texto\n\nPara cambiar la foto o el video, manda otro /post.";

/** Cualquiera del equipo puede cancelar algo en cola; corregirlo, solo quien lo mandó. */
async function leaveQueue(from: string, item: Queued, action: string, open: Draft | null) {
  const fix = action === "corregir";
  if (fix && item.wa_from !== from) return say(from, "Solo puede corregirla quien la mandó.");
  if (fix && open) {
    return say(from, `Primero publica o cancela el borrador que tienes abierto: *${open.titular}*`);
  }
  const moved = must(await db.from("bot_drafts")
    .update({ status: fix ? "open" : "cancelled", updated_at: new Date().toISOString() })
    .eq("id", item.id).eq("status", "queued").select("id").maybeSingle());
  if (!moved) return say(from, "Esa noticia ya no está en la cola.");
  if (fix) return say(from, `La saqué de la cola. ${HOW_TO_EDIT}`);
  if (item.wa_from !== from) {
    await say(item.wa_from, `Alguien del equipo canceló tu noticia en cola: *${item.titular}*`).catch(console.error);
  }
  return say(from, `Cancelada: *${item.titular}*`);
}

// ---------- Webhook ----------

async function report(to: string, error: unknown, draft?: Draft) {
  console.error(error);
  const reason = error instanceof UserError ? error.message : "Algo falló de mi lado.";
  const which = draft ? `\nNo se publicó: *${draft.titular}*. Para reintentar, toca Publicar en su vista previa.` : "";
  await say(to, `❌ ${reason}${which}`).catch(console.error);
}

async function handle(message: Message) {
  try {
    const media = message.image ?? message.video ?? message.document;
    const button = (message.interactive?.button_reply ?? message.interactive?.list_reply)?.id;
    if (media) await newPost(message.from, media);
    else if (button) await onButton(message.from, button);
    else if (message.text) await onText(message.from, message.text.body);
    else await say(message.from, HELP);
  } catch (error) {
    await report(message.from, error);
  }
}

function inBackground(work: Promise<unknown>) {
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime.waitUntil(work);
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const video = url.searchParams.get("video");
  if (req.method === "GET" && video) {
    // Enlace corto a la vista previa: la dirección de Canva es demasiado larga para un mensaje.
    const { data } = await db.from("bot_drafts").select("image_path").eq("id", video).maybeSingle();
    return data?.image_path?.startsWith("https://")
      ? Response.redirect(data.image_path, 302)
      : new Response("Este video ya no está disponible.", { status: 404 });
  }
  if (req.method === "GET") {
    const valid = WA_VERIFY_TOKEN && url.searchParams.get("hub.mode") === "subscribe" &&
      url.searchParams.get("hub.verify_token") === WA_VERIFY_TOKEN;
    return valid
      ? new Response(url.searchParams.get("hub.challenge") ?? "")
      : new Response("Forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // Aviso del cron. No necesita clave: solo saca lo que ya está aprobado y en hora.
  if (url.searchParams.has("cola")) {
    inBackground(publishNext().catch(console.error));
    return Response.json({ ok: true });
  }
  if (SERVICE_KEY && req.headers.get("authorization") === `Bearer ${SERVICE_KEY}`) {
    inBackground(advance(await req.json()));
    return Response.json({ ok: true });
  }

  const raw = new Uint8Array(await req.arrayBuffer());
  if (!await validSignature(WA_APP_SECRET, raw, req.headers.get("x-hub-signature-256"))) {
    return new Response("Forbidden", { status: 403 });
  }

  const payload = JSON.parse(new TextDecoder().decode(raw));
  const accepted: Message[] = [];
  for (const entry of payload.entry ?? []) {
    for (const { value } of entry.changes ?? []) {
      if (value?.metadata?.phone_number_id !== WA_PHONE_ID) continue;
      for (const status of value.statuses ?? []) {
        if (status.status === "failed") console.error("WhatsApp no entregó:", JSON.stringify(status.errors));
      }
      for (const message of (value.messages ?? []) as Message[]) {
        if (!WA_ALLOWED.includes(message.from)) continue;
        // Meta reenvía mensajes: cada ID se atiende una sola vez.
        const { error } = await db.from("bot_messages").insert({ id: message.id });
        if (error?.code === "23505") continue;
        if (error) return new Response("Retry", { status: 500 });
        accepted.push(message);
      }
    }
  }

  // Se responde altiro a Meta y el trabajo sigue en segundo plano.
  if (accepted.length) inBackground(Promise.all(accepted.map(handle)).then(cleanUp).catch(console.error));
  return new Response("OK");
});
