import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  buildCaption,
  CAPTION_MAX,
  categoryFor,
  HELP,
  parseCommand,
  parsePost,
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
// Números autorizados, con código de país y separados por coma: 569..., 569...
const WA_ALLOWED = env("WHATSAPP_ALLOWED").split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean);
const CANVA_ID = env("CANVA_CLIENT_ID");
const CANVA_SECRET = env("CANVA_CLIENT_SECRET");
const CANVA_TEMPLATE = env("CANVA_TEMPLATE_ID", "EAHefZasyig");
const SITE_URL = env("SITE_URL", "https://winforma.cl").replace(/\/$/, "");

const WA_API = "https://graph.facebook.com/v25.0";
const IG_API = "https://graph.instagram.com";
const CANVA_API = "https://api.canva.com/rest/v1";
const BUCKET = "bot-drafts";
const SITE = "winforma";

const db = createClient(BASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

type Draft = {
  id: string;
  wa_from: string;
  status: string;
  etiqueta: string;
  category: string | null;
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
  document?: Media;
  interactive?: { button_reply?: { id: string } };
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
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(45_000) });
  const text = await response.text();
  if (!response.ok) {
    console.error(`${label} ${response.status}: ${text.slice(0, 500)}`);
    throw new UserError(`${label} respondió con error ${response.status}.`);
  }
  return text ? JSON.parse(text) : {};
}

async function download(label: string, url: string, headers: HeadersInit = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new UserError(`${label}: no pude descargar la imagen.`);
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

const say = (to: string, body: string) => send(to, { type: "text", text: { body } });

async function whatsappMedia(id: string) {
  const auth = { Authorization: `Bearer ${WA_TOKEN}` };
  const { url } = await request("WhatsApp", `${WA_API}/${id}`, { headers: auth });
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
async function canvaJob(path: string, init: RequestInit): Promise<any> {
  const headers = { Authorization: `Bearer ${await canvaToken()}` };
  let { job } = await request("Canva", `${CANVA_API}/${path}`, {
    method: "POST",
    ...init,
    headers: { ...headers, ...init.headers },
  });
  for (let attempt = 0; job.status === "in_progress" && attempt < 25; attempt++) {
    await sleep(1500);
    ({ job } = await request("Canva", `${CANVA_API}/${path}/${job.id}`, { headers }));
  }
  if (job.status !== "success") {
    console.error(`Canva ${path}: ${JSON.stringify(job.error ?? job.status)}`);
    throw new UserError("Canva no pudo terminar la gráfica.");
  }
  return job;
}

const canvaJson = (path: string, body: unknown) =>
  canvaJob(path, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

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

async function signedUrl(path: string) {
  return must(await db.storage.from(BUCKET).createSignedUrl(path, 3600))!.signedUrl;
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
  const shown = caption.length > 700 ? `${caption.slice(0, 700).trim()}…` : caption;

  await send(draft.wa_from, {
    type: "interactive",
    interactive: {
      type: "button",
      header: { type: "image", image: { link: await signedUrl(draft.image_path) } },
      body: { text: `${shown}\n\n${notes.join("\n")}` },
      action: {
        buttons: [["publicar", "Publicar"], ["corregir", "Corregir"], ["cancelar", "Cancelar"]]
          .map(([action, title]) => ({
            type: "reply",
            reply: { id: `${action}:${draft.id}:${draft.version}`, title },
          })),
      },
    },
  });
}

async function render(draft: Draft) {
  const { result } = await canvaJson("autofills", {
    brand_template_id: CANVA_TEMPLATE,
    title: `BOT - ${draft.titular}`.slice(0, 100),
    data: {
      foto: { type: "image", asset_id: draft.canva_asset_id },
      etiqueta: { type: "text", text: draft.etiqueta },
      titular: { type: "text", text: draft.titular },
    },
  });
  const designId = result.design.id ?? result.design.url?.match(/\/design\/([^/?]+)/)?.[1];
  if (!designId) throw new UserError("Canva no entregó la gráfica.");
  const { urls } = await canvaJson("exports", {
    design_id: designId,
    format: { type: "jpg", quality: 90 },
  });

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

async function newPost(from: string, media: Media) {
  const command = parseCommand(media.caption ?? "");
  if (command?.name !== "post") return say(from, HELP);
  const post = parsePost(command);
  if (!post.etiqueta || !post.titular) {
    return say(from, `Falta la sección o el titular.\n\n${HELP}`);
  }
  if (media.mime_type && !/^image\/(jpeg|png|webp|heic)/.test(media.mime_type)) {
    return say(from, "Ese archivo no es una foto que pueda usar. Manda un JPG o PNG.");
  }

  must(await db.from("bot_drafts").update({ status: "cancelled" })
    .eq("wa_from", from).eq("status", "open"));
  const draft: Draft = must(await db.from("bot_drafts").insert({
    ...post,
    wa_from: from,
    category: categoryFor(post.etiqueta),
  }).select("*").single())!;

  await say(
    from,
    "Armando la gráfica, demora unos segundos." +
      (post.titular.length > 90 ? "\n⚠️ El titular es largo y puede no caber." : "") +
      (post.cuerpo ? "" : "\nMientras, mándame el cuerpo de la noticia."),
  );

  const { asset } = await canvaJob("asset-uploads", {
    headers: {
      "Content-Type": "application/octet-stream",
      "Asset-Upload-Metadata": JSON.stringify({ name_base64: btoa(`bot-${draft.id}`) }),
    },
    body: await whatsappMedia(media.id),
  });
  // Se relee porque el titular pudo cambiar mientras subía la foto.
  const current: Draft = must(await db.from("bot_drafts").update({ canva_asset_id: asset.id })
    .eq("id", draft.id).select("*").single())!;
  if (current.status === "open") await render(current);
}

async function onText(from: string, text: string) {
  const command = parseCommand(text);
  if (command?.name === "post") {
    return say(from, "Manda la foto con /post escrito en el mismo mensaje.");
  }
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
    // Sin foto subida aún, newPost hará la gráfica con el titular nuevo.
    return updated.canva_asset_id ? render(updated) : undefined;
  }
  if (value && (command?.name === "cuerpo" || (!command && !draft.cuerpo))) {
    const updated = await edit(draft, { cuerpo: value });
    if (!updated.image_path) await say(from, "Texto guardado. Te muestro la gráfica apenas esté lista.");
    return preview(draft.id);
  }
  return say(from, HELP);
}

// ---------- Publicación ----------

async function instagramToken() {
  return await config(`instagram_access_token:${SITE}`) || env("INSTAGRAM_ACCESS_TOKEN");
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

async function publish(from: string, id: string, version: number) {
  // Cambio atómico: dos toques al botón, o un botón antiguo, no publican dos veces.
  const draft: Draft | null = must(await db.from("bot_drafts").update({ status: "publishing" })
    .eq("id", id).eq("wa_from", from).eq("version", version).eq("status", "open")
    .not("image_path", "is", null).not("cuerpo", "is", null)
    .select("*").maybeSingle());
  if (!draft) return say(from, "Esa vista previa ya no está vigente. Usa la más reciente.");

  const setStatus = async (values: Record<string, unknown>) =>
    must(await db.from("bot_drafts").update(values).eq("id", id));
  const caption = buildCaption(draft.titular, draft.cuerpo!);
  if (caption.length > CAPTION_MAX) {
    await setStatus({ status: "open" });
    return say(from, `El texto pasa los ${CAPTION_MAX} caracteres. Acórtalo con /cuerpo.`);
  }

  let account: string, container: string, headers: HeadersInit;
  try {
    await say(from, "Publicando en Instagram…");
    headers = { Authorization: `Bearer ${await instagramToken()}`, "Content-Type": "application/json" };
    const me = await request("Instagram", `${IG_API}/me?fields=user_id`, { headers });
    account = me.user_id ?? me.id;
    ({ id: container } = await request("Instagram", `${IG_API}/${account}/media`, {
      method: "POST",
      headers,
      body: JSON.stringify({ image_url: await signedUrl(draft.image_path!), caption }),
    }));
    let state = "IN_PROGRESS";
    for (let attempt = 0; state === "IN_PROGRESS" && attempt < 15; attempt++) {
      await sleep(2000);
      ({ status_code: state } = await request(
        "Instagram",
        `${IG_API}/${container}?fields=status_code`,
        { headers },
      ));
    }
    if (state !== "FINISHED") throw new UserError("Instagram no pudo procesar la gráfica.");
  } catch (error) {
    // Todavía no se publica nada, así que se puede reintentar con el mismo botón.
    await setStatus({ status: "open" });
    throw error;
  }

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
  return say(from, `✅ Publicado\nInstagram: ${permalink || "listo"}\nWeb: ${webStatus}`);
}

async function onButton(from: string, buttonId: string) {
  const [action, id, version] = buttonId.split(":");
  if (action === "publicar") return publish(from, id, Number(version));

  const draft = await openDraft(from);
  if (!draft || draft.id !== id) return say(from, "Ese borrador ya no está abierto.");
  if (action === "cancelar") {
    await edit(draft, { status: "cancelled" });
    return say(from, "Borrador cancelado.");
  }
  return say(from, "Mándame el cambio así:\n\n/titular nuevo titular\n\n/cuerpo nuevo texto\n\nPara cambiar la foto, manda otro /post.");
}

// ---------- Webhook ----------

async function handle(message: Message) {
  try {
    const media = message.image ?? message.document;
    const button = message.interactive?.button_reply?.id;
    if (media) await newPost(message.from, media);
    else if (button) await onButton(message.from, button);
    else if (message.text) await onText(message.from, message.text.body);
    else await say(message.from, HELP);
  } catch (error) {
    console.error(error);
    const reason = error instanceof UserError ? error.message : "Algo falló de mi lado.";
    await say(message.from, `❌ ${reason}`).catch(console.error);
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const valid = WA_VERIFY_TOKEN && url.searchParams.get("hub.mode") === "subscribe" &&
      url.searchParams.get("hub.verify_token") === WA_VERIFY_TOKEN;
    return valid
      ? new Response(url.searchParams.get("hub.challenge") ?? "")
      : new Response("Forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const raw = new Uint8Array(await req.arrayBuffer());
  if (!await validSignature(WA_APP_SECRET, raw, req.headers.get("x-hub-signature-256"))) {
    return new Response("Forbidden", { status: 403 });
  }

  const payload = JSON.parse(new TextDecoder().decode(raw));
  const accepted: Message[] = [];
  for (const entry of payload.entry ?? []) {
    for (const { value } of entry.changes ?? []) {
      if (value?.metadata?.phone_number_id !== WA_PHONE_ID) continue;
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
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime.waitUntil(Promise.all(accepted.map(handle)));
  return new Response("OK");
});
