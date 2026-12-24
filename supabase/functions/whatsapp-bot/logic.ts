// Reglas del bot sin red ni base de datos.

export const CAPTION_MAX = 2200; // límite de Instagram
export const WEB_MIN = 80; // mínimo que exige instagram-sync

const CATEGORIES: Record<string, string> = {
  local: "Regional",
  regional: "Regional",
  nacional: "Nacional",
  internacional: "Internacional",
  deporte: "Deportes",
  deportes: "Deportes",
  reportaje: "Reportajes",
  reportajes: "Reportajes",
  editorial: "Editorial",
  opinion: "Opinión Ciudadana",
};

export const HELP = [
  "*Bot Winforma*",
  "",
  "Manda una foto o un video con este texto:",
  "/post local",
  "Titular de la noticia",
  "Cuerpo de la noticia",
  "",
  "Si el cuerpo es largo, mándalo después en otro mensaje.",
  "",
  "/titular nuevo titular",
  "/cuerpo nuevo texto",
  "/cancelar",
  "/cola para ver lo que está por salir",
].join("\n");

/** Hora de Chile: "16:45", o "00:15 del 25-12" si no es hoy. */
export function santiagoTime(iso: string, now = new Date()) {
  const part = (date: Date, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", ...options }).format(date);
  const date = new Date(iso);
  const time = part(date, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const day = (value: Date) => part(value, { day: "numeric", month: "numeric" });
  return day(date) === day(now) ? time : `${time} del ${day(date)}`;
}

export function categoryFor(etiqueta: string): string | null {
  const key = etiqueta.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  return CATEGORIES[key] ?? null;
}

/** Plantilla de video según las medidas que informa Canva. */
export function videoFormat(size?: { width: number; height: number }) {
  return size && size.width > size.height ? "horizontal" : "vertical";
}

export type Command = { name: string; arg: string; body: string };

/** "/post local\nTitular\nCuerpo" → { name: "post", arg: "local", body: "Titular\nCuerpo" } */
export function parseCommand(text: string): Command | null {
  const match = text.trim().match(/^\/([a-záéíóúñ]+)(?:[ \t]+([^\n]*))?(?:\n([\s\S]*))?$/i);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    arg: (match[2] ?? "").trim(),
    body: (match[3] ?? "").trim(),
  };
}

export function parsePost(command: Command) {
  const [titular = "", ...rest] = command.body.split("\n");
  return {
    etiqueta: command.arg.toUpperCase(),
    titular: titular.trim(),
    cuerpo: rest.join("\n").trim() || null,
  };
}

export function buildCaption(titular: string, cuerpo: string) {
  const same = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return same(cuerpo.split("\n")[0]) === same(titular) ? cuerpo : `${titular}\n\n${cuerpo}`;
}

/** Aproxima la limpieza de instagram-sync para avisar si la nota no llegará a la web. */
export function webLength(caption: string) {
  return caption
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[@#][\p{L}\p{N}_.]+/gu, "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 12)
    .join(" ").length;
}

export async function validSignature(secret: string, raw: BufferSource, header: string | null) {
  const hex = header?.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
  if (!secret || !hex) return false;
  const signature = Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, raw);
}
