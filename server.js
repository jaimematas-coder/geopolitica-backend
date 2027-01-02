const express = require("express");
const cors = require("cors");
const RSSParser = require("rss-parser");
const axios = require("axios");
const https = require("https");
const crypto = require("crypto");
const { Redis } = require("@upstash/redis");

const app = express();

// Traza del ultimo ciclo: donde se queda cada noticia por el camino
var ultimoEmbudo = {};

const parser = new RSSParser({
  timeout: 15000,
  headers: {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "application/rss+xml, application/xml, text/xml, */*"
  },
  customFields: {
    item: [
      ["media:content", "mediaContent", { keepArray: false }],
      ["media:thumbnail", "mediaThumbnail", { keepArray: false }],
      ["enclosure", "enclosure", { keepArray: false }],
      ["content:encoded", "content:encoded", { keepArray: false }],
    ]
  }
});

app.use(cors({ origin: "*", methods: ["GET", "POST"], allowedHeaders: ["Content-Type"] }));
app.use(express.json());

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const TELEGRAM_API = "https://api.telegram.org/bot" + TELEGRAM_TOKEN;
const RENDER_API_KEY = process.env.RENDER_API_KEY;
const RENDER_SERVICE_ID = "srv-d8tfplojs32c73bmg450";

// ── Radar de la web (geovision.media) ─────────────────────────────────────────
// Cada señal que llega a Telegram se manda tambien al Radar del Centro de inteligencia.
// GV_WEB_URL: direccion de la web (p. ej. https://staging.geovision.media), sin barra final.
// GV_RADAR_CLAVE: la misma clave que GV_RADAR_CLAVE en el wp-config.php de esa web.
// Si falta cualquiera de las dos, el bot sigue funcionando igual y simplemente no envia nada a la web.
const GV_WEB_URL = (process.env.GV_WEB_URL || "").replace(/\/+$/, "");
const GV_RADAR_CLAVE = process.env.GV_RADAR_CLAVE || "";

// Etiquetas comunes a todo el sistema: son las mismas que usa la web.
const REGIONES = ["Oriente Medio y Norte de África", "Rusia y espacio postsoviético", "Europa", "Estados Unidos", "Iberoamérica y el Caribe", "Asia-Pacífico", "África subsahariana", "Mundo"];
const TEMAS = ["Conflictos armados", "Diplomacia", "Seguridad y defensa", "Economía global", "Energía y recursos", "Derechos humanos"];
const TIPOS = { escalada: { e: "🔴", n: "Escalada" }, desescalada: { e: "🟢", n: "Desescalada" }, desarrollo: { e: "🔵", n: "Desarrollo" } };
// Conflictos del Centro de inteligencia (clave = nombre): si una señal pertenece a uno, se enlaza con su ficha.
const CONFLICTOS_CENTRO = {
  ucrania: "Guerra de Rusia contra Ucrania", iran: "Guerra entre EE. UU., Israel e Irán", gaza: "Guerra de Gaza", libano: "Israel y Hezbolá",
  sudan: "Guerra civil de Sudán", sahel: "Yihadismo en el Sahel", congo: "Este de RD Congo", myanmar: "Guerra civil de Myanmar",
  afpak: "Pakistán contra los talibanes afganos", yemen: "Guerra de Yemen", etiopia: "Tigray y la tensión con Eritrea",
  sudansur: "Sudán del Sur", haiti: "Haití y las bandas", somalia: "Somalia y Al Shabab", nigeria: "Nigeria: yihadismo y bandidaje",
  siria: "Siria tras Asad", tailandia: "Frontera Tailandia-Camboya", colombia: "Colombia", mexico: "México y los cárteles",
  cachemira: "India y Pakistán en Cachemira", sahara: "Sáhara Occidental"
};
function normalizarEtiqueta(v, lista, porDefecto) {
  var plano = function(x) { return String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim(); };
  var p = plano(v);
  for (var i = 0; i < lista.length; i++) { if (plano(lista[i]) === p) return lista[i]; }
  return porDefecto;
}

var redis = null;
var redisEstado = "sin probar";
function getRedis() {
  if (!redis) {
    var url = process.env.UPSTASH_REDIS_REST_URL;
    var token = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) {
      redisEstado = "FALTAN VARIABLES: " +
        (!url ? "UPSTASH_REDIS_REST_URL " : "") + (!token ? "UPSTASH_REDIS_REST_TOKEN" : "");
      console.error("REDIS MAL CONFIGURADO -> " + redisEstado);
    } else {
      console.log("Redis config OK (url: " + url.slice(0, 38) + "...)");
    }
    redis = new Redis({ url: url, token: token });
  }
  return redis;
}

var noticiasCache = {};

const SEGUIMIENTOS_DEFAULT = [
  "Guerra Ucrania-Rusia", "Guerra Israel-Gaza", "Guerra en Sudan",
  "Tension EEUU-Iran", "Crisis Mar Rojo", "Tension China-Taiwan",
];

// Feed de Google Noticias para una busqueda (ultimas 24 h).
function gnews(q, idioma) {
  var loc = idioma === "es" ? "hl=es&gl=ES&ceid=ES:es" : "hl=en-US&gl=US&ceid=US:en";
  return "https://news.google.com/rss/search?q=" + encodeURIComponent("when:24h " + q).replace(/%20/g, "+") + "&" + loc;
}

const RSS_FEEDS = [
  // Agencias de noticias (prioridad maxima — publican antes)
  // Reuters, AP y EFE ya no publican RSS propio (Reuters lo cerro en 2020; AP y el formato antiguo de EFE, en 2024).
  // Se leen por Google Noticias filtrado a su web (solo titulares; el enlace se descifra al leer el articulo)
  // y, en AP, por su revista oficial de Flipboard, que da enlaces directos.
  { name: "Reuters", url: gnews("site:reuters.com/world", "en") },
  { name: "AP News", url: "https://flipboard.com/@associatedpress/international-news-miluvhmaz.rss", alt: gnews("site:apnews.com/article", "en") },
  { name: "AFP via France 24", url: "https://www.france24.com/en/rss" },
  { name: "EFE", url: "https://efe.com/mundo/feed/", alt: gnews("site:efe.com/mundo", "es") },
  { name: "Europa Press", url: "https://www.europapress.es/rss/rss.aspx?canal=00040" },
  // Bloomberg
  { name: "Bloomberg World", url: "https://feeds.bloomberg.com/politics/news.rss" },
  { name: "Bloomberg Markets", url: "https://feeds.bloomberg.com/markets/news.rss" },
  { name: "Bloomberg Middle East", url: "https://feeds.bloomberg.com/bview/news.rss" },
  // Generalistas anglosajones
  { name: "BBC World", url: "http://feeds.bbci.co.uk/news/world/rss.xml" },
  { name: "The Guardian World", url: "https://www.theguardian.com/world/rss" },
  { name: "The Independent World", url: "https://www.independent.co.uk/news/world/rss" },
  { name: "Newsweek World", url: "https://www.newsweek.com/rss" },
  { name: "NYT World", url: "https://rss.nytimes.com/services/xml/rss/nyt/World.xml" },
  { name: "Washington Post World", url: "https://feeds.washingtonpost.com/rss/world" },
  { name: "The Economist", url: "https://www.economist.com/international/rss.xml" },
  { name: "Financial Times World", url: "https://www.ft.com/world?format=rss" },
  // Europeos
  { name: "Le Monde International", url: "https://www.lemonde.fr/international/rss_full.xml" },
  { name: "Der Spiegel", url: "https://www.spiegel.de/international/index.rss" },
  { name: "Euronews", url: "https://feeds.feedburner.com/euronews/en/news/" },
  { name: "Politico EU", url: "https://www.politico.eu/feed/" },
  // Hispanohablantes
  { name: "El Pais Internacional", url: "https://feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/section/internacional/portada" },
  { name: "El Mundo Internacional", url: "https://e00-elmundo.uecdn.es/elmundo/rss/internacional.xml" },
  // Asiaticos y multilateralistas
  { name: "South China Morning Post", url: "https://www.scmp.com/rss/91/feed" },
  { name: "Global Times", url: "https://www.globaltimes.cn/rss/outbrain.xml" },
  { name: "The Hindu World", url: "https://www.thehindu.com/news/international/?service=rss" },
  { name: "Nikkei Asia", url: "https://asia.nikkei.com/rss/feed/nar" },
  { name: "The Straits Times", url: "https://www.straitstimes.com/news/world/rss.xml" },
  { name: "TASS English", url: "https://tass.com/rss/v2.xml" },
  // Africa y America Latina
  { name: "African Arguments", url: "https://africanarguments.org/feed/" },
  { name: "Folha Internacional", url: "https://feeds.folha.uol.com.br/mundo/rss091.xml" },
  // Think tanks
  { name: "Crisis Group", url: "https://www.crisisgroup.org/rss.xml" },
  { name: "Foreign Affairs", url: "https://www.foreignaffairs.com/rss.xml" },
  { name: "Foreign Policy", url: "https://foreignpolicy.com/feed/" },
  { name: "The Diplomat", url: "https://thediplomat.com/feed/" },
  { name: "War on the Rocks", url: "https://warontherocks.com/feed/" },
  { name: "Bellingcat", url: "https://www.bellingcat.com/feed/" },
  { name: "ECFR", url: "https://ecfr.eu/feed/" },
  { name: "CSIS", url: "https://www.csis.org/rss.xml" },
  { name: "Arab Center DC", url: "https://arabcenterdc.org/feed/" },
  // MENA especializados
  { name: "Al Jazeera", url: "https://www.aljazeera.com/xml/rss/all.xml" },
  { name: "Al Monitor", url: "https://www.al-monitor.com/rss" },
  { name: "Jerusalem Post", url: "https://www.jpost.com/rss/rssfeedsheadlines.aspx" },
  { name: "Middle East Monitor", url: "https://www.middleeastmonitor.com/feed/" },
  { name: "Daily Sabah", url: "https://www.dailysabah.com/rssFeed/push_notifications" },
  { name: "Egypt Independent", url: "https://egyptindependent.com/feed/" },
  // Arab News: devuelve 404, la ruta del feed ha cambiado. Pendiente de revisar.
  // { name: "Arab News EN", url: "https://www.arabnews.com/node/rss.xml" },
  // The National: devuelve 404, la ruta del feed ha cambiado. Pendiente de revisar.
  // { name: "The National", url: "https://www.thenationalnews.com/rss/world" },
  { name: "Rudaw EN", url: "https://www.rudaw.net/english/rss" },
];

// ── Redis helpers ─────────────────────────────────────────────────────────────
async function redisGet(key, def) {
  try {
    var d = await getRedis().get(key);
    if (d === null || d === undefined) return def;
    // El cliente de Upstash ya devuelve los valores decodificados: una cadena guardada ("2026-12-13")
    // llega como cadena normal y JSON.parse fallaria. Solo se decodifica si de verdad es JSON.
    if (typeof d !== "string") return d;
    try { return JSON.parse(d); } catch (e) { return d; }
  } catch (e) { return def; }
}
async function redisSet(key, val) {
  try { await getRedis().set(key, JSON.stringify(val)); }
  catch (e) { console.warn("Redis set: " + e.message); }
}

async function getSeguimientos() { return redisGet("seguimientos", SEGUIMIENTOS_DEFAULT); }
async function getFrecuencia() { return redisGet("frecuencia_min", 120); }

// ── Historial de noticias enviadas (para deduplicacion semantica) ─────────────
var VENTANA_HISTORIAL_MS = 72 * 3600000; // 72h
async function getHistorialEnviadas() {
  try {
    var data = await getRedis().get("historial_noticias");
    if (data === null || data === undefined) {
      console.log("Historial: clave inexistente en Redis (aun sin escribir o expirada)");
      return [];
    }
    var parsed = data;
    if (typeof parsed === "string") {
      try { parsed = JSON.parse(parsed); }
      catch (e) {
        console.error("Historial: valor no parseable. Muestra: " + String(data).slice(0, 120));
        return [];
      }
    }
    if (!Array.isArray(parsed)) {
      console.error("Historial: el valor no es un array, es " + typeof parsed +
        ". Muestra: " + JSON.stringify(parsed).slice(0, 120));
      return [];
    }
    var ahora = Date.now();
    var vivas = parsed.filter(function(h) { return h && h.ts && (ahora - h.ts) < VENTANA_HISTORIAL_MS; });
    if (vivas.length !== parsed.length) {
      console.log("Historial: " + parsed.length + " guardadas, " + vivas.length + " dentro de ventana");
    }
    return vivas;
  } catch (e) {
    console.error("Historial LECTURA FALLIDA: " + e.message);
    return [];
  }
}

async function guardarEnHistorial(titular, resumenTematico, esActualizacion, url) {
  var historial = await getHistorialEnviadas();
  // Si es actualizacion de un acontecimiento ya registrado, incrementar contador
  var previa = null;
  if (esActualizacion) {
    for (var k = historial.length - 1; k >= 0; k--) {
      if (historial[k].tema && resumenTematico &&
          historial[k].tema.slice(0, 40) === resumenTematico.slice(0, 40)) { previa = historial[k]; break; }
    }
  }
  historial.push({
    titular: titular,
    tema: resumenTematico,
    url: url || "",
    actualizacion: !!esActualizacion,
    envios: previa ? (previa.envios || 1) + 1 : 1,
    ts: Date.now()
  });
  try {
    // Se pasa el array tal cual: el SDK de Upstash ya serializa.
    await getRedis().set("historial_noticias", historial, { ex: Math.round(VENTANA_HISTORIAL_MS / 1000) });
    // Verificacion inmediata de que la escritura ha cuajado
    var comprobacion = await getHistorialEnviadas();
    console.log("Historial guardado: " + historial.length + " items enviados, " +
      comprobacion.length + " releidos de Redis");
    if (comprobacion.length === 0) {
      console.error("ALERTA: la escritura en Redis no persiste. Revisa credenciales de Upstash.");
    }
  } catch (e) {
    console.error("Historial ESCRITURA FALLIDA: " + e.message);
  }
}

// ── Render API ────────────────────────────────────────────────────────────────
async function suspenderServidor() {
  try {
    await axios.post(
      "https://api.render.com/v1/services/" + RENDER_SERVICE_ID + "/suspend",
      {},
      { headers: { "Authorization": "Bearer " + RENDER_API_KEY, "Content-Type": "application/json" } }
    );
    return true;
  } catch (e) { console.error("Error suspendiendo: " + e.message); return false; }
}

// ── Imagen ────────────────────────────────────────────────────────────────────
function extraerImagenRSS(item) {
  var candidatas = [];
  if (item.mediaContent && item.mediaContent.$ && item.mediaContent.$.url)
    candidatas.push({ url: item.mediaContent.$.url, w: parseInt(item.mediaContent.$.width || "0") });
  if (item.mediaThumbnail && item.mediaThumbnail.$ && item.mediaThumbnail.$.url)
    candidatas.push({ url: item.mediaThumbnail.$.url, w: parseInt(item.mediaThumbnail.$.width || "0") });
  if (item.enclosure && item.enclosure.type && item.enclosure.type.startsWith("image"))
    candidatas.push({ url: item.enclosure.url, w: 0 });
  if (item.content) {
    var m = item.content.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (m) candidatas.push({ url: m[1], w: 0 });
  }
  for (var i = 0; i < candidatas.length; i++) {
    var c = candidatas[i];
    var u = (c.url || "").toLowerCase();
    if (!c.url) continue;
    if (u.includes("logo") || u.includes("avatar") || u.includes("profile") ||
        u.includes("icon") || u.includes("author") || u.includes("badge") ||
        u.includes("sprite") || u.includes("1x1") || u.includes("placeholder")) continue;
    if (c.w > 0 && c.w < 300) continue;
    return c.url;
  }
  return null;
}

// ── Descarga de contenido ─────────────────────────────────────────────────────
// Medios que casi siempre bloquean la lectura automatica o exigen suscripcion.
var DOMINIOS_MURO = ["ft.com", "nytimes.com", "washingtonpost.com", "wsj.com",
  "economist.com", "bloomberg.com", "telegraph.co.uk", "thetimes.co.uk", "lemonde.fr", "reuters.com"];

// ── Enlaces de Google Noticias ──────────────────────────────────────────────────
// Google Noticias no da el enlace del medio sino uno suyo. Aqui se descifra:
// primero el formato antiguo (el enlace va dentro del identificador) y, si no, el actual (consulta a Google).
var cacheGnews = {};
function esGnews(url) { return /^https?:\/\/news\.google\.com\/(rss\/)?articles\//.test(String(url || "")); }
async function resolverGnews(url) {
  if (!esGnews(url)) return url;
  if (cacheGnews[url]) return cacheGnews[url];
  var id = String(url).split("/articles/")[1].split("?")[0];
  // 1) Formato antiguo: el identificador lleva el enlace codificado.
  try {
    var bruto = Buffer.from(id.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
    var m = bruto.match(/https?:\/\/[\x21-\x7e]+/);
    if (m) { cacheGnews[url] = m[0].replace(/[\x00-\x1f].*$/, ""); return cacheGnews[url]; }
  } catch (e) {}
  // 2) Formato actual: firma y marca de tiempo de la pagina del articulo, y consulta a Google.
  try {
    var pag = await axios.get("https://news.google.com/rss/articles/" + id, {
      timeout: 12000, responseType: "text",
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" }
    });
    var html = String(pag.data || "");
    var sg = (html.match(/data-n-a-sg="([^"]+)"/) || [])[1];
    var ts = (html.match(/data-n-a-ts="([^"]+)"/) || [])[1];
    if (!sg || !ts) return url;
    var interior = '["garturlreq",[["X","X",["X","X"],null,null,1,1,"US:en",null,1,null,null,null,null,null,0,1],"X","X",1,[1,1,1],1,1,null,0,0,null,0],"' + id + '",' + ts + ',"' + sg + '"]';
    var cuerpo = "f.req=" + encodeURIComponent(JSON.stringify([[["Fbv4je", interior, null, "generic"]]]));
    var r = await axios.post("https://news.google.com/_/DotsSplashUi/data/batchexecute", cuerpo, {
      timeout: 12000, responseType: "text",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "User-Agent": "Mozilla/5.0" }
    });
    var t = String(r.data || "");
    var u = (t.match(/garturlres\\",\\"(https?:[^\\"]+)/) || [])[1];
    if (u) { cacheGnews[url] = u; return u; }
  } catch (e) { console.warn("  No se pudo descifrar un enlace de Google Noticias: " + e.message); }
  return url;
}
function esMuro(url) {
  var u = String(url || "").toLowerCase();
  return DOMINIOS_MURO.some(function(d) { return u.indexOf(d) !== -1; });
}

async function descargarContenido(url) {
  try {
    var res = await axios.get(url, {
      timeout: 15000,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; NewsBot/1.0)",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "es,en;q=0.9",
      },
      maxRedirects: 3,
    });
    var html = String(res.data || "")
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, "")
      .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, "")
      .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, "")
      .replace(/<aside[^>]*>[\s\S]*?<\/aside>/gi, "");

    // Si hay <article>, trabajar solo dentro de el
    var mArt = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
    var zona = mArt ? mArt[1] : html;

    // Quedarse solo con parrafos reales
    var parrafos = [];
    var re = /<p[^>]*>([\s\S]*?)<\/p>/gi, m;
    while ((m = re.exec(zona)) !== null) {
      var p = m[1].replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
        .replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/\s+/g, " ").trim();
      if (p.length >= 60) parrafos.push(p);
    }
    var texto = parrafos.join("\n");

    // Deteccion de muro de pago
    var bajo = texto.toLowerCase();
    var marcasPago = ["subscribe to continue", "subscribe to read", "subscribers only",
      "this article is for subscribers", "already a subscriber", "sign in to continue reading",
      "suscríbete para seguir", "contenido exclusivo para suscriptores", "hazte suscriptor",
      "abonnez-vous", "réservé aux abonnés", "article réservé"];
    var pago = marcasPago.some(function(k) { return bajo.indexOf(k) !== -1; });

    if (texto.length < 600 || (pago && texto.length < 2000)) {
      console.warn("Contenido insuficiente o de pago (" + texto.length + " chars): " + url);
      return null;
    }
    // Se lee casi entera: los matices (quien lo dice, condiciones, desmentidos) suelen estar al final.
    return texto.slice(0, 9000);
  } catch (e) {
    console.warn("No se pudo descargar " + url + ": " + e.message);
    return null;
  }
}

// ── Claude ────────────────────────────────────────────────────────────────────
// Precios USD por millon de tokens (docs.claude.com/pricing)
var MODELOS = {
  // Haiku 5.5 piensa antes de responder (cuenta en max_tokens) y no admite temperatura.
  rapido:  { id: "claude-haiku-5-5",  in: 0.10, out: 0.50, minTokens: 6000, sinTemperatura: true },
  bueno:   { id: "claude-sonnet-5-5", in: 2, out: 10 }
};
var costeCiclo = 0;
var costeSinGuardar = 0;
var ultimoCosteLlamada = 0;

async function callClaude(system, user, opts) {
  opts = opts || {};
  var mod = MODELOS[opts.modelo || "bueno"] || MODELOS.bueno;
  var peticion = {
    model: mod.id,
    max_tokens: Math.max(opts.maxTokens || 2000, mod.minTokens || 0),
    system: system,
    messages: [{ role: "user", content: user }]
  };
  // Temperatura baja en redaccion y verificacion: menos libertad para reformular lo que dicen las fuentes.
  if (typeof opts.temperatura === "number" && !mod.sinTemperatura) peticion.temperature = opts.temperatura;
  var cabeceras = {
    timeout: 90000,
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    }
  };
  var response;
  try {
    response = await axios.post("https://api.anthropic.com/v1/messages", peticion, cabeceras);
  } catch (e) {
    // Si el modelo no admite la temperatura, se repite la llamada sin ella.
    var msg = JSON.stringify((e.response && e.response.data) || "");
    if (e.response && e.response.status === 400 && "temperature" in peticion && /temperature/i.test(msg)) {
      delete peticion.temperature;
      mod.sinTemperatura = true; // no se vuelve a intentar en las siguientes llamadas
      response = await axios.post("https://api.anthropic.com/v1/messages", peticion, cabeceras);
    } else {
      throw e;
    }
  }
  var u = response.data.usage || {};
  var coste = ((u.input_tokens || 0) / 1e6) * mod.in + ((u.output_tokens || 0) / 1e6) * mod.out;
  costeCiclo += coste;
  costeSinGuardar += coste;
  ultimoCosteLlamada = coste;
  console.log("  [" + (opts.etiqueta || "claude") + "] " + (opts.modelo || "bueno") + " · in " +
    (u.input_tokens || 0) + " / out " + (u.output_tokens || 0) + " · $" + coste.toFixed(4));

  var truncada = response.data.stop_reason === "max_tokens";
  if (truncada) {
    console.warn("  AVISO: respuesta truncada por max_tokens en [" + (opts.etiqueta || "claude") +
      "]. Se intenta recuperar lo completo.");
  }

  var text = (response.data.content || [])
    .filter(function(b) { return b.type === "text"; })
    .map(function(b) { return b.text; })
    .join("");

  // Quitar vallas de codigo si las hubiera
  text = text.replace(/```[a-zA-Z]*\s*/g, "").replace(/```/g, "").trim();

  var start = text.indexOf("{");
  if (start === -1) {
    // Respuesta vacia o sin JSON (por ejemplo, el modelo se nego o agoto los tokens antes de escribir):
    // se repite una vez, con mas margen y, si fue una negativa, con el otro modelo.
    var motivo = response.data.stop_reason || "desconocido";
    console.warn("  Sin JSON en [" + (opts.etiqueta || "claude") + "] · motivo: " + motivo + " · texto: " + text.slice(0, 120));
    if (!opts._reintento) {
      var otro = (opts.modelo || "bueno") === "bueno" ? "rapido" : "bueno";
      return callClaude(system, user, Object.assign({}, opts, {
        _reintento: true,
        maxTokens: Math.max(4000, (opts.maxTokens || 2000) * 2),
        modelo: motivo === "refusal" ? otro : (opts.modelo || "bueno"),
        etiqueta: (opts.etiqueta || "claude") + "-reintento"
      }));
    }
    throw new Error("la IA no devolvió datos (motivo: " + motivo + ")");
  }

  // 1) Intento normal
  var end = text.lastIndexOf("}");
  while (end > start) {
    try {
      var limpio = JSON.parse(text.slice(start, end + 1));
      if (truncada && limpio && typeof limpio === "object") limpio._cortada = true;
      return limpio;
    }
    catch (e) { end = text.lastIndexOf("}", end - 1); }
  }

  // 2) Rescate de JSON truncado: se cierran llaves y corchetes pendientes
  //    descartando el ultimo objeto incompleto.
  var rescatado = repararJSON(text.slice(start));
  if (rescatado) {
    // Ojo: un JSON rescatado puede traer frases cortadas a medias. Quien lo use decide si le vale.
    console.warn("  Recuperado JSON parcial en [" + (opts.etiqueta || "claude") + "]");
    rescatado._cortada = true;
    return rescatado;
  }
  throw new Error("No JSON found in: " + text.slice(0, 100));
}

// Cierra un JSON truncado tal cual: termina la cadena abierta si la hay,
// descarta la clave suelta del final y cierra llaves y corchetes pendientes.
function cerrarEnSeco(txt) {
  var llaves = 0, corchetes = 0, enCadena = false, escape = false;
  for (var i = 0; i < txt.length; i++) {
    var c = txt[i];
    if (escape) { escape = false; continue; }
    if (c === "\\") { escape = true; continue; }
    if (c === '"') { enCadena = !enCadena; continue; }
    if (enCadena) continue;
    if (c === "{") llaves++;
    else if (c === "}") llaves--;
    else if (c === "[") corchetes++;
    else if (c === "]") corchetes--;
  }
  if (llaves <= 0 && corchetes <= 0 && !enCadena) return null;
  var frag = txt;
  if (escape) frag = frag.slice(0, -1);
  if (enCadena) frag += '"';
  // Si acaba en coma o en una clave sin valor, se poda
  frag = frag.replace(/,\s*$/, "").replace(/,?\s*"[^"]*"\s*:\s*$/, "");
  var cierre = "";
  for (var j = 0; j < llaves; j++) cierre += "}";
  for (var k = 0; k < corchetes; k++) cierre += "]";
  var variantes = [frag + cierre];
  if (llaves > 0 && corchetes > 0) {
    variantes.push(frag + "}".repeat(llaves - 1) + "]".repeat(corchetes) + "}");
  }
  for (var n = 0; n < variantes.length; n++) {
    try {
      var obj = JSON.parse(variantes[n]);
      if (obj && typeof obj === "object") return obj;
    } catch (e) {}
  }
  return null;
}

// Recorta un JSON cortado a media escritura hasta el ultimo elemento completo
// y lo cierra, para no perder el ciclo entero por culpa del ultimo objeto.
function repararJSON(txt) {
  // Primer intento: cerrar en seco donde se corto, incluida una cadena a medias.
  var directo = cerrarEnSeco(txt);
  if (directo) return directo;
  // Segundo intento: retroceder hasta el ultimo objeto completo.
  for (var corte = txt.length; corte > 0; corte--) {
    if (txt[corte - 1] !== "}") continue;
    var frag = txt.slice(0, corte);
    // Contar delimitadores abiertos fuera de cadenas
    var llaves = 0, corchetes = 0, enCadena = false, escape = false;
    for (var i = 0; i < frag.length; i++) {
      var c = frag[i];
      if (escape) { escape = false; continue; }
      if (c === "\\") { escape = true; continue; }
      if (c === '"') { enCadena = !enCadena; continue; }
      if (enCadena) continue;
      if (c === "{") llaves++;
      else if (c === "}") llaves--;
      else if (c === "[") corchetes++;
      else if (c === "]") corchetes--;
    }
    if (enCadena || llaves < 0 || corchetes < 0) continue;
    if (/,\s*$/.test(frag)) frag = frag.replace(/,\s*$/, "");
    var cierre = "";
    for (var j = 0; j < corchetes; j++) cierre += "]";
    for (var k = 0; k < llaves; k++) cierre += "}";
    // El cierre debe respetar el anidamiento: se prueban ambos ordenes
    var intentos = [frag + cierre, frag + cierre.split("").reverse().join("")];
    for (var n = 0; n < intentos.length; n++) {
      try {
        var obj = JSON.parse(intentos[n]);
        if (obj && typeof obj === "object") return obj;
      } catch (e) {}
    }
  }
  return null;
}

// ── RSS ───────────────────────────────────────────────────────────────────────
// Dos intentos: el parser normal y, si falla, descarga manual con cabeceras de
// navegador y saneado del XML (muchos feeds traen & sueltos que rompen el parseo).
async function leerFeed(url) {
  try {
    return await parser.parseURL(url);
  } catch (e1) {
    var res = await axios.get(url, {
      timeout: 15000,
      maxRedirects: 5,
      responseType: "text",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8",
        "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
        "Cache-Control": "no-cache"
      }
    });
    var xml = String(res.data || "").replace(/^\uFEFF/, "").trim();
    if (xml.indexOf("<") > 0) xml = xml.slice(xml.indexOf("<"));
    // & suelto -> &amp; (sin tocar las entidades ya validas)
    xml = xml.replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});)/g, "&amp;");
    return await parser.parseString(xml);
  }
}


// Estado de cada medio en memoria: lo ultimo leido, cuando toca volver a mirarlo y sus marcas de "sin cambios".
var estadoFeeds = {};
// Minutos entre lecturas: los analisis publican poco y Google Noticias y EFE limitan a quien pregunta demasiado.
var LENTOS = { "African Arguments": 60, "Crisis Group": 60, "Foreign Affairs": 60, "Foreign Policy": 30, "The Diplomat": 30,
  "War on the Rocks": 60, "Bellingcat": 60, "ECFR": 60, "CSIS": 60, "Arab Center DC": 60, "The Economist": 60, "EFE": 20 };
function minutosFeed(feed) { return LENTOS[feed.name] || (/news\.google\.com/.test(feed.url) ? 15 : 0); }

// Descarga un feed solo si ha cambiado. Devuelve null si sigue igual que la ultima vez.
async function leerSiCambia(url, est) {
  var marca = est.marcas[url] || (est.marcas[url] = {});
  var cab = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8",
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8"
  };
  if (marca.etag) cab["If-None-Match"] = marca.etag;
  if (marca.fecha) cab["If-Modified-Since"] = marca.fecha;
  var res = await axios.get(url, { timeout: 15000, maxRedirects: 5, responseType: "text", headers: cab,
    validateStatus: function(c) { return (c >= 200 && c < 300) || c === 304; } });
  if (res.status === 304) return null;
  var xml = String(res.data || "").replace(/^\uFEFF/, "").trim();
  var huella = crypto.createHash("md5").update(xml).digest("hex");
  var parsed = null;
  if (huella !== marca.huella) {
    if (xml.indexOf("<") > 0) xml = xml.slice(xml.indexOf("<"));
    try { parsed = await parser.parseString(xml); }
    catch (e) {
      // & suelto -> &amp; (sin tocar las entidades ya validas)
      xml = xml.replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});)/g, "&amp;");
      parsed = await parser.parseString(xml);
    }
  }
  // Las marcas solo se guardan cuando el feed se ha podido entender.
  marca.huella = huella;
  marca.etag = res.headers && res.headers["etag"];
  marca.fecha = res.headers && res.headers["last-modified"];
  return parsed;
}

function itemsDeFeed(feed, parsed) {
  var ahora = Date.now(), salida = [];
  (parsed.items || []).slice(0, 40).forEach(function(item) {
    var pub = item.pubDate || item.isoDate;
    var ts = pub ? new Date(pub).getTime() : ahora;
    if (!isFinite(ts)) ts = ahora;
    if (ts < ahora - 48 * 3600000) return;
    // El propio RSS trae a menudo un resumen (a veces el articulo entero).
    // Sirve de red cuando el medio bloquea la descarga directa.
    var rss = item["content:encoded"] || item.content || item.contentSnippet || item.summary || "";
    rss = String(rss).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")
                     .replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    var tit = String(item.title || "");
    if (esGnews(item.link)) tit = tit.replace(/\s+-\s+[^-]{2,40}$/, "");
    salida.push({ titulo: tit, link: item.link || "", medio: feed.name,
      imagen: extraerImagenRSS(item), ts: ts, rss: rss.slice(0, 2500) });
  });
  return salida;
}

async function actualizarFeed(feed) {
  var est = estadoFeeds[feed.name] || (estadoFeeds[feed.name] = { items: {}, marcas: {}, proxima: 0, fallos: 0, ok: false });
  if (Date.now() < est.proxima) return;
  try {
    var parsed = null, cambio = false, fallo = null;
    try { parsed = await leerSiCambia(feed.url, est); cambio = !!parsed; } catch (eP) { if (!feed.alt) throw eP; fallo = eP; }
    if (feed.alt && (fallo || (cambio && !(parsed.items || []).length))) parsed = await leerSiCambia(feed.alt, est);
    if (parsed) itemsDeFeed(feed, parsed).forEach(function(t) {
      var k = claveTitular(t);
      if (!est.items[k]) est.items[k] = t;
    });
    // Se conserva lo leido aunque el medio lo saque de su feed.
    Object.keys(est.items).forEach(function(k) { if (est.items[k].ts < Date.now() - 48 * 3600000) delete est.items[k]; });
    est.ok = true; est.fallos = 0; est.error = "";
    est.proxima = Date.now() + minutosFeed(feed) * 60000;
  } catch (e) {
    // Si un medio falla, se le pregunta cada vez con menos frecuencia (hasta una vez por hora).
    est.ok = false; est.fallos++; est.error = e.message;
    est.proxima = Date.now() + Math.min(60, 5 * Math.pow(2, est.fallos - 1)) * 60000;
    console.warn("Error " + feed.name + ": " + e.message);
  }
}

var lecturaEnCurso = null;
function actualizarFeeds() {
  if (lecturaEnCurso) return lecturaEnCurso;
  lecturaEnCurso = (async function() {
    var cola = RSS_FEEDS.slice();
    async function turno() { while (cola.length) await actualizarFeed(cola.shift()); }
    await Promise.all([turno(), turno(), turno(), turno()]);
    var vivos = RSS_FEEDS.filter(function(f) { return (estadoFeeds[f.name] || {}).ok; }).length;
    await anotarSalud("la lectura de los medios", vivos < 5 ? "solo responden " + vivos + " de " + RSS_FEEDS.length + " medios" : null, 3);
  })().finally(function() { lecturaEnCurso = null; });
  return lecturaEnCurso;
}

async function recogerNoticias(silencioso) {
  await actualizarFeeds();
  var porMedio = {};
  var feedsOk = 0, feedsKo = 0;
  RSS_FEEDS.forEach(function(feed) {
    var est = estadoFeeds[feed.name];
    if (!est) return;
    if (est.ok) feedsOk++; else feedsKo++;
    var lista = Object.keys(est.items).map(function(k) { return est.items[k]; }).sort(function(a, b) { return b.ts - a.ts; });
    if (lista.length) porMedio[feed.name] = lista;
  });
  console.log("Feeds: " + feedsOk + " ok, " + feedsKo + " con error");

  // Reparto equilibrado: una vuelta por medio antes de repetir ninguno.
  // Evita que un feed muy prolifico cope la lista y deje fuera al resto.
  var medios = Object.keys(porMedio);
  var titulares = [], vuelta = 0, quedan = true;
  while (quedan) {
    quedan = false;
    for (var k = 0; k < medios.length; k++) {
      var lista = porMedio[medios[k]];
      if (lista.length > vuelta) { titulares.push(lista[vuelta]); quedan = true; }
    }
    vuelta++;
  }
  // Bolsa de titulares: lo que se lee de noche (o entre rondas) se guarda para que nada se pierda
  // aunque el medio lo saque de su feed. Solo pasan los que todavia no se han analizado.
  titulares = await mezclarConBolsa(titulares);
  if (!silencioso) {
    ultimoEmbudo.recogidos = titulares.length;
    ultimoEmbudo.feedsOk = feedsOk;
    ultimoEmbudo.feedsKo = feedsKo;
  }
  return titulares;
}

// ── Bolsa de titulares y titulares ya analizados ──────────────────────────────
function claveTitular(t) { return crypto.createHash("md5").update(normalizarUrl(t.link) || t.titulo).digest("hex").slice(0, 12); }

async function mezclarConBolsa(frescos) {
  var limite = Date.now() - 36 * 3600000;
  var vistos = await redisGet("analizados", {});
  vistos = vistos && typeof vistos === "object" ? vistos : {};
  var bolsa = await redisGet("bolsa_titulares", []);
  bolsa = Array.isArray(bolsa) ? bolsa : [];
  var porClave = {}, orden = [];
  // Los recien leidos mandan (traen el resumen del RSS); la bolsa completa lo que el feed ya no muestra.
  frescos.concat(bolsa).forEach(function(t) {
    if (!t || !t.link || t.ts < limite) return;
    var k = claveTitular(t);
    if (vistos[k] || porClave[k]) return;
    porClave[k] = t; orden.push(t);
  });
  // Se guarda la bolsa sin resumenes (para que ocupe poco).
  var guardar = orden.slice(0, 1000).map(function(t) {
    return { titulo: String(t.titulo || "").slice(0, 220), link: t.link, medio: t.medio, ts: t.ts, p: t.p };
  });
  await redisSet("bolsa_titulares", guardar);
  return orden;
}

async function marcarAnalizados(lista) {
  var vistos = await redisGet("analizados", {});
  vistos = vistos && typeof vistos === "object" ? vistos : {};
  var ahora = Date.now(), lim = ahora - 72 * 3600000;
  Object.keys(vistos).forEach(function(k) { if (vistos[k] < lim) delete vistos[k]; });
  lista.forEach(function(t) { vistos[claveTitular(t)] = ahora; });
  await redisSet("analizados", vistos);
}

// Criba barata (modelo rapido) cuando hay mas titulares nuevos de los que caben en el analisis:
// se queda con los de mas interes geopolitico, por tandas, sin leer articulos.
async function cribarTitulares(titulares, cupo) {
  if (titulares.length <= cupo) return titulares;
  // Los que ya puntuo la vigilancia no se vuelven a pagar: solo se puntuan los que no tienen nota.
  titulares = titulares.filter(function(t) { return typeof t.p !== "number"; }).concat(titulares.filter(function(t) { return typeof t.p === "number"; }));
  var puntos = titulares.map(function(t) { return typeof t.p === "number" ? t.p : 0; });
  var sinNota = titulares.filter(function(t) { return typeof t.p !== "number"; }).length;
  for (var a = 0; a < sinNota; a += 200) {
    var tanda = titulares.slice(a, Math.min(a + 200, sinNota));
    try {
      var r = await callClaude(
        "Eres analista geopolitico. Puntuas titulares por interes geopolitico. JSON valido unicamente.",
        "Puntua de 0 a 10 el interes geopolitico de cada titular (consecuencias reales para Estados, conflictos, alianzas, seguridad, economia internacional). " +
        "Ruido, sucesos locales, deportes, famosos, opinion: 0-2. Devuelve solo los que tengan 5 o mas.\n\n" +
        tanda.map(function(t, i) { return "[" + (i + 1) + "] (" + t.medio + ") " + t.titulo; }).join("\n") +
        "\n\nResponde solo con el JSON en una linea: {\"p\":{\"3\":8,\"17\":6}}",
        { modelo: "rapido", maxTokens: 1500, temperatura: 0, etiqueta: "criba" }
      );
      Object.keys(r.p || {}).forEach(function(k) {
        var i = a + (parseInt(k, 10) || 0) - 1, v = Number(r.p[k]);
        if (i >= a && i < a + tanda.length && isFinite(v)) puntos[i] = v;
      });
    } catch (e) {
      // Si la criba falla, esa tanda entra en orden de llegada con una nota media.
      console.warn("Criba no disponible: " + e.message);
      for (var j = a; j < a + tanda.length; j++) puntos[j] = 5;
    }
  }
  var idx = titulares.map(function(t, i) { return i; })
    .filter(function(i) { return puntos[i] >= 5; })
    .sort(function(x, y) { return puntos[y] - puntos[x] || x - y; })
    .slice(0, cupo);
  console.log("Criba: " + titulares.length + " titulares nuevos -> " + idx.length + " al analisis");
  return idx.sort(function(x, y) { return x - y; }).map(function(i) { return titulares[i]; });
}

// ── Telegram ──────────────────────────────────────────────────────────────────
async function tgReq(method, body) {
  if (/^send/.test(method) && horaMadridAhora() % 24 < HORA_INICIO) body.disable_notification = true;
  try {
    var r = await axios.post(TELEGRAM_API + "/" + method, body, { timeout: 15000 });
    return r.data;
  } catch (e) { console.error("TG " + method + ": " + e.message); return null; }
}
async function tgTexto(texto) {
  await tgReq("sendMessage", { chat_id: TELEGRAM_CHAT_ID, text: texto, parse_mode: "Markdown" });
}

function buildMiniaturaText(noticia) {
  var urgencia = noticia.puntuacion >= 9 ? "🔴" : noticia.puntuacion >= 8 ? "🟠" : "🟡";
  var temaEmoji = { "Conflictos armados": "⚔️", "Diplomacia": "🤝", "Seguridad y defensa": "🛡️", "Economia global": "💰", "Energia y recursos": "⚡", "Derechos humanos": "🕊️" };
  var et = temaEmoji[noticia.categoria_tematica] || "🌍";
  var seg = (noticia.seguimiento && noticia.seguimiento !== "") ? "\n🔔 " + noticia.seguimiento : "";
  return urgencia + " " + et + " *" + noticia.categoria_tematica + "* | " + noticia.region + seg + "\n\n*" + noticia.titular + "*";
}

function buildAnalisisText(noticia) {
  var temaEmoji = { "Conflictos armados": "⚔️", "Diplomacia": "🤝", "Seguridad y defensa": "🛡️", "Economia global": "💰", "Energia y recursos": "⚡", "Derechos humanos": "🕊️" };
  var et = temaEmoji[noticia.categoria_tematica] || "🌍";
  var seg = (noticia.seguimiento && noticia.seguimiento !== "") ? "🔔 *SEGUIMIENTO:* " + noticia.seguimiento + "\n" : "";

  var triang = "";
  if (noticia.triangulacion && noticia.triangulacion.fuentes && noticia.triangulacion.fuentes.length > 0) {
    triang = "\n\n*📡 VERIFICACION:* " + noticia.triangulacion.fuentes.join(", ");
    if (noticia.triangulacion.contradicciones) triang += "\n⚠️ _" + noticia.triangulacion.contradicciones + "_";
    else triang += "\n✅ _Fuentes consistentes_";
  }

  var links = (noticia.fuentes || []).map(function(f) { return "• [" + f.medio + "](" + f.url + ")"; }).join("\n");
  var imgInfo = noticia.imagen ? "\n🖼️ _Imagen: " + (noticia.imagen_fuente || "fuente") + "_" : "\n📷 _Sin imagen_";

  var extra = "";
  if (noticia.extra && noticia.extra.contenido && noticia.extra.contenido !== "") {
    var extraTitulos = { "claves": "🔑 CLAVES", "analisis": "📊 ANALISIS", "actores": "🌐 ACTORES IMPLICADOS", "contexto": "❓ QUE SIGNIFICA" };
    extra = "\n\n*" + (extraTitulos[noticia.extra.tipo] || "📌 NOTA") + ":*\n" + noticia.extra.contenido;
  }

  var fuentesStr = (noticia.fuentes || []).map(function(f) { return f.medio; }).join(" · ");

  var interno = et + " *" + noticia.categoria_tematica + "* | " + noticia.region + "\n" + seg +
    "\n📰 *" + noticia.titular + "*\n\n" +
    "*📊 ANALISIS:*\n" + noticia.analisis + triang + "\n\n" +
    "*🔗 FUENTES:*\n" + links + imgInfo;

  var banderas = (noticia.banderas && noticia.banderas !== "") ? noticia.banderas + " | " : "🌍 | ";
  var externo = banderas + noticia.texto + "\n\n" + fuentesStr;

  return { interno: interno, externo: externo };
}

async function enviarMiniatura(noticia) {
  var nid = "n" + Date.now() + Math.floor(Math.random() * 9999);
  noticiasCache[nid] = noticia;
  var texto = buildMiniaturaText(noticia);
  await tgReq("sendMessage", {
    chat_id: TELEGRAM_CHAT_ID, text: texto,
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: [[
      { text: "👁 Ver análisis", callback_data: "ver_" + nid },
      { text: "🗑 Borrar", callback_data: "del_" + nid }
    ]]}
  });
}

async function expandirNoticia(noticia, chatId, msgId, nid) {
  var textos = buildAnalisisText(noticia);
  var textoCompleto = textos.interno + "\n\n" + textos.externo;
  await tgReq("editMessageText", {
    chat_id: chatId, message_id: msgId,
    text: textoCompleto.slice(0, 4000),
    parse_mode: "Markdown", disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[
      { text: "🔽 Cerrar", callback_data: "cerrar_" + nid },
      { text: "🗑 Borrar", callback_data: "del_" + nid }
    ]]}
  });
  if (noticia.imagen) {
    try { await tgReq("sendPhoto", { chat_id: chatId, photo: noticia.imagen, caption: "🖼️ " + noticia.titular, reply_to_message_id: msgId }); }
    catch (e) { console.warn("Imagen no enviable"); }
  }
}

async function cerrarNoticia(noticia, chatId, msgId, nid) {
  await tgReq("editMessageText", {
    chat_id: chatId, message_id: msgId,
    text: buildMiniaturaText(noticia), parse_mode: "Markdown",
    reply_markup: { inline_keyboard: [[
      { text: "👁 Ver análisis", callback_data: "ver_" + nid },
      { text: "🗑 Borrar", callback_data: "del_" + nid }
    ]]}
  });
}

// Fecha del hecho en formato AAAA-MM-DD; vacia si no es una fecha real o es futura.
function fechaHechoValida(v) {
  v = String(v || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !isFinite(Date.parse(v + "T12:00:00Z"))) return "";
  return v > fechaMadrid() ? "" : v;
}
function primeraPublicacion(fuentes) {
  var ts = (fuentes || []).map(function(f) { return Number(f.ts); }).filter(function(x) { return isFinite(x) && x > 0; });
  return ts.length ? new Date(Math.min.apply(null, ts)).toISOString() : "";
}
// ¿Vale como noticia del dia? El hecho tiene que ser de hoy o de ayer (hora de Madrid). La edicion del 23 a las 8
// admite hechos del 22 y del 23, nunca del 21, aunque el radar los detectara despues. Si no se conoce la fecha del
// hecho, manda la primera publicacion entre sus fuentes y, si tampoco la hay, la hora de la senal: maximo 24 horas.
function esNoticiaDelDia(x, ahora) {
  ahora = ahora || Date.now();
  var DIA = 24 * 3600000;
  if (!(ahora - Date.parse(x.f) < DIA)) return false;
  if (x.fh) return x.fh >= fechaMadrid(ahora - DIA);
  if (x.pb) return ahora - Date.parse(x.pb) < DIA;
  return true;
}

// ── Quien es el actor: el bloque, no el pais de su sede ───────────────────────
// La web entiende estos bloques: pinta a todos sus miembros. «UE» nunca es Belgica, ni «ONU» Estados Unidos.
var BLOQUES = { EU: "Union Europea", OTAN: "OTAN", OTSC: "OTSC", BRICS: "BRICS", OCS: "Organizacion de Cooperacion de Shanghai", G7: "G7", G20: "G20",
  UNIONAFRICANA: "Union Africana", CEDEAO: "CEDEAO", AES: "Alianza de Estados del Sahel", LIGAARABE: "Liga Arabe", CCG: "Consejo de Cooperacion del Golfo",
  OPEP: "OPEP", ASEAN: "ASEAN", MERCOSUR: "Mercosur", AUKUS: "AUKUS", QUAD: "Quad" };
var ALIAS_BLOQUE = { UE: "EU", NATO: "OTAN", OPEC: "OPEP", GCC: "CCG", ECOWAS: "CEDEAO", CSTO: "OTSC", SCO: "OCS" };
function sinAcentos(s) { return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }
var RE_UE = /\b(UE|Union Europea|Comision Europea|Consejo Europeo|Parlamento Europeo|Eurocamara|Von der Leyen|Kallas)\b/;
var RE_OTAN = /\b(OTAN|Alianza Atlantica|Rutte)\b/;
// Pais de la sede: como se nombra al pais de verdad y de que organizacion puede venir la confusion.
var SEDES = {
  BE: { pais: /belgic|belga|amberes|euroclear/i, org: /\b(UE|OTAN|Union Europea|Comision Europea|Consejo Europeo|Parlamento Europeo|Eurocamara|Alianza Atlantica)\b/ },
  LU: { pais: /luxemburg/i, org: /\b(UE|Union Europea|TJUE)\b/ },
  CH: { pais: /suiz|\bberna\b/i, org: /\b(Ginebra|ONU|Naciones Unidas|OMS|ACNUR|Cruz Roja|OMC)\b/ },
  NL: { pais: /paises bajos|neerland|holand/i, org: /\b(La Haya|CPI|TPI|CIJ|OPAQ|Corte Penal|Corte Internacional|Tribunal Penal)\b/ },
  AT: { pais: /austri/i, org: /\b(Viena|OIEA|OPEP|OSCE)\b/ },
  US: { pais: /EE\. ?UU|Estados Unidos|estadounidense|Washington|Casa Blanca|Trump|Pentagono|norteamerican/i, org: /\b(ONU|Naciones Unidas|Consejo de Seguridad|FMI|Banco Mundial|Nueva York)\b/ },
  ET: { pais: /etiop|\btigray\b|\bamhara\b/i, org: /\bUnion Africana\b/, bloque: "UNIONAFRICANA" }
};
function corregirPaises(lista, titular, texto) {
  var t = sinAcentos(titular + " " + texto), r = [];
  function poner(c) { if (r.indexOf(c) < 0) r.push(c); }
  (Array.isArray(lista) ? lista : []).forEach(function(c) {
    c = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    c = ALIAS_BLOQUE[c] || c;
    if (!/^[A-Z]{2}$/.test(c) && !Object.prototype.hasOwnProperty.call(BLOQUES, c)) return;
    var s = SEDES[c];
    if (!s || s.pais.test(t) || !s.org.test(t)) return poner(c);
    // El texto habla de la organizacion y no del pais: se pone el bloque; si no es un bloque del mapa, se quita el pais.
    if (s.bloque) return poner(s.bloque);
    if (c === "BE" || c === "LU") {
      if (RE_OTAN.test(t)) poner("OTAN");
      if (RE_UE.test(t) || !RE_OTAN.test(t)) poner("EU");
    }
  });
  return r.slice(0, 6);
}

// ── Señal del radar: lo mismo en Telegram y en la web ─────────────────────────
function construirSenal(n, s) {
  var tipo = TIPOS[String(n.tipo || "").toLowerCase()] ? String(n.tipo).toLowerCase() : "desarrollo";
  var paises = corregirPaises(n.paises, n.titular, n.texto);
  var lat = parseFloat(n.lat), lon = parseFloat(n.lon);
  var coordsOk = isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  var conflicto = CONFLICTOS_CENTRO[String(n.conflicto || "").toLowerCase()] ? String(n.conflicto).toLowerCase() : "";
  var titular = String(n.titular || "").trim();
  return {
    // Identificador estable: si la misma noticia se reenvia, la web la actualiza en vez de duplicarla.
    id: "s" + crypto.createHash("md5").update((s.url || n.titulo_original || titular) + "|" + titular).digest("hex").slice(0, 16),
    f: new Date().toISOString(),
    // Dia en que ocurrio el hecho y primera publicacion entre sus fuentes: con esto se eligen las noticias del dia.
    fh: fechaHechoValida(n.fecha_hecho),
    pb: primeraPublicacion(n._fuentes),
    t: titular,
    x: String(n.texto || "").trim(),
    y: "", // Las senales del radar no llevan «Por que importa»: solo lo que ha pasado, sin interpretar.
    dudas: String(n.contradicciones || "").trim(),
    p: paises,
    l: String(n.lugar || "").trim(),
    la: coordsOk ? Math.round(lat * 1000) / 1000 : null,
    lo: coordsOk ? Math.round(lon * 1000) / 1000 : null,
    c: normalizarEtiqueta(s.region, REGIONES, "Mundo"),
    m: normalizarEtiqueta(s.categoria, TEMAS, ""),
    k: tipo,
    n: s.puntuacion || 7,
    cf: conflicto,
    s: (n._fuentes || []).map(function(f) { return { n: f.medio, u: f.url }; })
  };
}

// Una frase publicada nunca puede quedar a medias: tiene que acabar en punto (o en cierre de cita).
function fraseCompleta(t) {
  t = String(t || "").trim();
  return !t || /[.!?…»"”)]$/.test(t);
}
// Si una frase quedo cortada, se recorta hasta la ultima frase entera; si no hay ninguna, queda vacia.
function hastaUltimaFrase(t) {
  t = String(t || "").trim();
  if (fraseCompleta(t)) return t;
  var m = t.match(/^[\s\S]*[.!?…](?=\s|$)/);
  return m ? m[0].trim() : "";
}

// Verificador de la senal: comprueba frase a frase que lo redactado dice lo mismo que las fuentes
// (quien lo dice, cuantos, condiciones, plazos, desmentidos) y lo corrige sobre la propia senal.
// Devuelve true si la senal queda bien (corregida o no), false si no se sostiene y hay que descartarla,
// y null si la verificacion falla por un error tecnico (entonces la senal sigue con su redaccion).
// ── Salvaguardas aprendidas de los fallos que detecto la skill de noticias ─────────
// Glosario de la casa: formas que el radar escribio mal y que se corrigen siempre.
var GLOSARIO = [
  [/\bhuz[ií]es\b/g, "hutíes"], [/\bHuz[ií]es\b/g, "Hutíes"], [/\bhuz[ií]\b/g, "hutí"], [/\bHuz[ií]\b/g, "Hutí"],
  [/\blatinoamerican([oa]s?)\b/g, "iberoamerican$1"], [/\bLatinoamerican([oa]s?)\b/g, "Iberoamerican$1"],
  [/\bLatinoamérica\b/g, "Iberoamérica"], [/\bAmérica Latina\b/g, "Iberoamérica"]
];
function aplicarGlosario(t) {
  if (typeof t !== "string" || !t) return t;
  GLOSARIO.forEach(function(g) { t = t.replace(g[0], g[1]); });
  return t;
}
// Webs que reescriben a otros medios: no cuentan como fuente (se busca el original).
var REESCRITORES = ["world-today-news.com", "newsbreak.com", "headtopics.com", "archynewsy.com", "archyde.com", "newsbeezer.com", "worldnationnews.com", "bnnbreaking.com", "newsnow.co.uk", "dailyadvent.com", "theglobeandmail.ru"];
function esReescritor(url) {
  var u = String(url || "").toLowerCase();
  return REESCRITORES.some(function(d) { return u.indexOf(d) > -1; });
}
// Cifras: cada numero del titular o del texto tiene que estar escrito en alguna fuente leida
// (en cifra o con palabras). Asi no vuelve a colarse un «cinco ataques» que ninguna fuente dice.
var NUM_PALABRAS = {
  2: ["dos", "two", "deux", "zwei"], 3: ["tres", "three", "trois", "drei"], 4: ["cuatro", "four", "quatre", "vier"],
  5: ["cinco", "five", "cinq", "fünf"], 6: ["seis", "six", "sechs"], 7: ["siete", "seven", "sept", "sieben"],
  8: ["ocho", "eight", "huit", "acht"], 9: ["nueve", "nine", "neuf", "neun"], 10: ["diez", "ten", "dix", "zehn"],
  11: ["once", "eleven", "onze"], 12: ["doce", "twelve", "douze", "dozen"], 13: ["trece", "thirteen"], 14: ["catorce", "fourteen"],
  15: ["quince", "fifteen"], 16: ["dieciséis", "sixteen"], 17: ["diecisiete", "seventeen"], 18: ["dieciocho", "eighteen"],
  19: ["diecinueve", "nineteen"], 20: ["veinte", "twenty"], 30: ["treinta", "thirty"], 40: ["cuarenta", "forty"],
  50: ["cincuenta", "fifty"], 100: ["cien", "ciento", "hundred"], 1000: ["mil", "thousand"]
};
function numerosDe(texto) {
  var out = [], t = String(texto || "").toLowerCase();
  (t.match(/\d[\d.,]*/g) || []).forEach(function(n) {
    var limpio = n.replace(/[.,]$/, "");
    if (limpio.replace(/\D/g, "").length) out.push({ crudo: limpio, valor: limpio.replace(/[.,](?=\d{3}\b)/g, "").replace(",", ".") });
  });
  Object.keys(NUM_PALABRAS).forEach(function(v) {
    var es = NUM_PALABRAS[v][0];
    if (new RegExp("(^|[^a-záéíóúñü])" + es + "([^a-záéíóúñü]|$)").test(t)) out.push({ crudo: es, valor: String(v) });
  });
  return out;
}
function cifraEnFuentes(num, fuentes) {
  var f = String(fuentes || "").toLowerCase();
  var digitos = num.valor.replace(/\..*$/, "");
  // En cifra, con o sin separador de miles (1600, 1,600, 1.600, 1 600).
  var conMiles = digitos.replace(/\B(?=(\d{3})+(?!\d))/g, "[.,  ]?");
  if (new RegExp("(^|[^\\d])" + conMiles + "([^\\d]|$)").test(f)) return true;
  // Con palabras, en los idiomas de las fuentes.
  var pal = NUM_PALABRAS[digitos] || [];
  return pal.some(function(w) { return new RegExp("(^|[^a-záéíóúñüäöß])" + w + "([^a-záéíóúñüäöß]|$)").test(f); });
}
function cifrasSinRespaldo(texto, fuentes) {
  var vistos = {};
  return numerosDe(texto).filter(function(n) {
    if (vistos[n.valor]) return false;
    vistos[n.valor] = true;
    // «una» o «primera» no son cifras; los numeros de un digito que forman parte de fechas ya van en cifra.
    return !cifraEnFuentes(n, fuentes);
  }).map(function(n) { return n.crudo; });
}
// Si quedan cifras sin respaldo, una pasada las quita o las cambia por una expresion sin numero.
async function corregirCifras(red, articuloStr, faltan) {
  try {
    var r = await callClaude(
      "Eres el verificador de datos de GeoVision. Estricto y literal. JSON valido unicamente.",
      "Estas cifras del borrador NO aparecen en los textos de las fuentes: " + faltan.join(", ") + ".\n" +
      "Quitalas o sustituyelas por una expresion sin numero ('varios', 'decenas'), pero solo si los textos permiten esa expresion. No toques nada mas. " +
      "Si el hecho principal depende de esa cifra y sin ella no se sostiene, pon 'descartar': true.\n\n" +
      "BORRADOR:\n" + JSON.stringify({ titular: red.titular || "", texto: red.texto || "", contradicciones: red.contradicciones || "" }) +
      "\n\nTEXTOS:\n" + articuloStr + "\n\nResponde solo con el JSON en una linea: {\"titular\":\"\",\"texto\":\"\",\"contradicciones\":\"\",\"descartar\":false}",
      { modelo: "bueno", maxTokens: 4000, temperatura: 0, etiqueta: "cifras" }
    );
    if (r._cortada || r.descartar === true) return false;
    ["titular", "texto", "contradicciones"].forEach(function(k) { if (typeof r[k] === "string" && (k === "titular" || fraseCompleta(r[k].trim()) || !r[k].trim())) red[k] = r[k].trim(); });
    return true;
  } catch (e) {
    console.warn("  No se pudieron corregir las cifras: " + e.message);
    return false;
  }
}

async function verificarSenal(red, articuloStr) {
  var borrador = {
    titular: red.titular || "", texto: red.texto || "",
    contradicciones: red.contradicciones || ""
  };
  try {
    var sistema = "Eres el verificador de datos de GeoVision. Tu unica tarea es comprobar que un borrador dice exactamente lo que dicen sus fuentes. Eres estricto y literal. JSON valido unicamente.";
    var peticion =
      "Compara el BORRADOR con los TEXTOS de las fuentes. Revisa cada afirmacion del titular, el texto y las contradicciones, una por una:\n" +
      "1. Esta en los textos? Cualquier dato que no aparezca en ellos (cifra, fecha, nombre, cargo, lugar, antecedente, causa o consecuencia) es un dato inventado y se quita, aunque sea cierto.\n" +
      "2. Quien la dice: coincide la descripcion de la fuente (p. ej. 'personas que conocen la planificacion' frente a 'funcionarios'; 'segun un medio' frente a un hecho confirmado)?\n" +
      "3. Cuantos: se generaliza algo que solo afirman algunas fuentes?\n" +
      "4. Condiciones: faltan requisitos o aprobaciones que el texto menciona? Se presenta como decidido algo que es una posibilidad o un plan?\n" +
      "5. Plazos y marcos: aparece 'ultimatum', 'plazo', 'inminente', 'exige', 'amenaza' u otro marco que el texto no usa, o que contradice?\n" +
      "6. Omisiones que cambian el sentido: hay en los textos un desmentido, una matizacion o una declaracion posterior de alguna parte que el borrador calla?\n" +
      "7. Tono: hay adjetivos o dramatismo que no estan en los textos?\n" +
      "8. Autoria: se da como hecho quien hizo un ataque o una accion cuando algun texto lo atribuye a otro actor, dice que no pudo verificarlo o solo recoge la acusacion de una parte? Entonces se atribuye ('X culpa a Y', 'segun AP...', 'segun The National...').\n" +
      "9. Deducciones por ausencia: se afirma que alguien 'no ha confirmado', 'no ha respondido', 'no hubo victimas' o similar sin que un texto lo diga expresamente? Se quita.\n" +
      "10. Cifras: cada numero (tambien escrito con letras, como 'cinco') esta en los textos para ese mismo dato? Si un texto da otra cifra o enumera otro numero de elementos, se corrige o se usa 'varios'.\n\n" +
      "Si todo es fiel, devuelve el borrador igual. Si hay fallos, corrigelos en los campos, manteniendo los mismos limites (texto: max 35 palabras; titular breve, sin punto final). Si al corregir la senal pierde su sentido o el hecho principal no se sostiene en los textos, pon 'descartar': true.\n" +
      "En 'fallos' enumera brevemente lo que has corregido (lista vacia si nada).\n\n" +
      "FORMA DE LA RESPUESTA: solo el objeto JSON, en una linea.\n\n" +
      "BORRADOR:\n" + JSON.stringify(borrador) + "\n\nTEXTOS:\n" + articuloStr + "\n\n" +
      "{\"titular\":\"\",\"texto\":\"\",\"contradicciones\":\"\",\"fallos\":[],\"descartar\":false}";
    var v = await callClaude(sistema, peticion, { modelo: "bueno", maxTokens: 5000, temperatura: 0, etiqueta: "verificacion" });
    if (v._cortada) {
      // Una respuesta cortada no se usa nunca: se repite con mas margen y, si vuelve cortada, se ignora.
      console.warn("  Respuesta del verificador cortada: se reintenta con mas margen.");
      v = await callClaude(sistema, peticion, { modelo: "bueno", maxTokens: 9000, temperatura: 0, etiqueta: "verificacion-2" });
      if (v._cortada) return null;
    }
    if (v.descartar === true) return false;
    ["titular", "texto", "contradicciones"].forEach(function(k) {
      if (typeof v[k] !== "string") return;
      var nuevo = v[k].trim();
      // Si la correccion llega a medias en una frase, se mantiene la redaccion anterior de ese campo.
      if (k !== "titular" && !fraseCompleta(nuevo)) return;
      if (nuevo || k === "contradicciones") red[k] = nuevo;
    });
    if (Array.isArray(v.fallos) && v.fallos.length) {
      console.log("  Verificador corrigio: " + v.fallos.join(" | ").slice(0, 400));
    }
    return true;
  } catch (e) {
    console.warn("  Verificacion no disponible (" + e.message + "); la senal sigue con su redaccion.");
    return null;
  }
}

// El mensaje de Telegram es exactamente la señal que va al radar, con sus etiquetas.
function textoSenal(x) {
  var t = TIPOS[x.k] || TIPOS.desarrollo;
  var cf = x.cf && CONFLICTOS_CENTRO[x.cf] ? "\n🔔 " + CONFLICTOS_CENTRO[x.cf] : "";
  var fuentes = (x.s || []).map(function(f) { return f.u ? "[" + mdSeguro(f.n) + "](" + f.u + ")" : mdSeguro(f.n); }).join(" · ");
  return t.e + " *" + t.n + "* · " + mdSeguro(x.m || "Sin tema") + (x.n >= 8 ? " · clave" : "") + "\n" +
    mdSeguro(x.c) + (x.l ? " · " + mdSeguro(x.l) : "") + cf + "\n\n" +
    "*" + mdSeguro(x.t) + "*\n\n" +
    mdSeguro(x.x) +
    (x.dudas ? "\n\n⚠️ _Las fuentes no coinciden: " + mdSeguro(x.dudas) + "_" : "") +
    (fuentes ? "\n\nFuentes: " + fuentes : "") +
    "\n\n📡 _Radar de inteligencia de fuentes abiertas (OSINT) de GeoVision. Nuestra IA vigila la actualidad internacional, cruza fuentes de distintas regiones y orientaciones y verifica cada dato antes de emitir la señal._";
}

async function enviarSenal(x) {
  var web = await enviarAlRadar([x]);
  var pie = web === null ? "" : (web ? "\n\n📡 _En el radar de la web_" : "\n\n⚠️ _No se pudo enviar al radar de la web_");
  var botones = web ? [[{ text: "🗑 Quitar del radar", callback_data: "qr_" + x.id }]] : [[{ text: "🗑 Borrar", callback_data: "del_x" }]];
  var cuerpo = { chat_id: TELEGRAM_CHAT_ID, text: (textoSenal(x) + pie).slice(0, 4000), parse_mode: "Markdown", disable_web_page_preview: true, reply_markup: { inline_keyboard: botones } };
  var r = await tgReq("sendMessage", cuerpo);
  if (!r) {
    // Si el formato falla, se manda sin negritas antes que perder la señal.
    cuerpo.text = cuerpo.text.replace(/[*_`]/g, "");
    delete cuerpo.parse_mode;
    await tgReq("sendMessage", cuerpo);
  }
}

// Devuelve true si la web lo acepta, false si falla y null si la conexion con la web no esta configurada.
async function enviarAlRadar(senales) {
  if (!GV_WEB_URL || !GV_RADAR_CLAVE) return null;
  try {
    await axios.post(GV_WEB_URL + "/wp-json/geovision/v1/radar", { senales: senales }, {
      headers: { "X-GV-Clave": GV_RADAR_CLAVE, "Content-Type": "application/json" }, timeout: 15000
    });
    return true;
  } catch (e) {
    console.error("Radar web: " + (e.response ? e.response.status + " " + JSON.stringify(e.response.data).slice(0, 200) : e.message));
    return false;
  }
}

async function quitarDelRadar(id) {
  if (!GV_WEB_URL || !GV_RADAR_CLAVE) return false;
  try {
    await axios.post(GV_WEB_URL + "/wp-json/geovision/v1/radar/quitar", { id: id }, {
      headers: { "X-GV-Clave": GV_RADAR_CLAVE, "Content-Type": "application/json" }, timeout: 15000
    });
    return true;
  } catch (e) {
    console.error("Quitar del radar: " + (e.response ? e.response.status : e.message));
    return false;
  }
}

// ── Deduplicacion (paso dedicado) ─────────────────────────────────────────────
function normalizarUrl(u) {
  if (!u) return "";
  return String(u).split("?")[0].split("#")[0].replace(/\/+$/, "").toLowerCase();
}

async function filtrarDuplicados(seleccionadas, historial, maxFinal) {
  if (seleccionadas.length === 0) return [];

  // Capa 1: filtro determinista por URL exacta
  var urlsVistas = {};
  historial.forEach(function(h) {
    var nu = normalizarUrl(h.url);
    if (nu) urlsVistas[nu] = true;
  });
  var candidatos = seleccionadas.filter(function(s) {
    var nu = normalizarUrl(s.url);
    if (nu && urlsVistas[nu]) {
      console.log("Descartada por URL repetida: " + (s.titulo_original || "").slice(0, 60));
      return false;
    }
    return true;
  });
  if (candidatos.length === 0) return [];

  // Si no hay historial, nada que comparar
  if (historial.length === 0) return candidatos.slice(0, maxFinal);

  // Capa 2: comparacion semantica dedicada
  var historialStr = historial.map(function(h, i) {
    return "[H" + (i + 1) + "] (enviada " + (h.envios || 1) + " vez/veces, hace " +
      Math.round((Date.now() - h.ts) / 3600000) + "h)\n" + (h.tema || h.titular);
  }).join("\n\n");

  var candidatosStr = candidatos.map(function(c, i) {
    return "[C" + (i + 1) + "]\nTitular: " + c.titulo_original + "\nResumen: " + (c.resumen_tematico || "");
  }).join("\n\n");

  var veredictos;
  try {
    var res = await callClaude(
      "Eres un verificador de duplicados. Tu UNICA tarea es decidir si cada noticia candidata ya fue cubierta. No selecciones, no puntues, no redactes. JSON valido unicamente.",
      "Compara cada CANDIDATO con los acontecimientos del HISTORIAL.\n\n" +
      "HISTORIAL (ya enviado al canal):\n" + historialStr + "\n\n" +
      "CANDIDATOS:\n" + candidatosStr + "\n\n" +
      "CRITERIO:\n" +
      "- 'duplicada': el candidato describe EL MISMO ACONTECIMIENTO que una entrada del historial. Es el mismo acontecimiento aunque el titular este redactado de otra forma, aunque lo publique otro medio, aunque cambien cifras o detalles menores del mismo hecho, y aunque hayan pasado varios dias. Un ataque, una reunion o un acuerdo concreto ocurren UNA vez: si ya esta en el historial, cualquier nueva cobertura de ese mismo hecho es duplicada.\n" +
      "- 'actualizacion': el acontecimiento esta en el historial PERO ha ocurrido un HECHO NUEVO Y POSTERIOR (una respuesta del otro bando, una fase distinta, una decision tomada despues). No basta con una cifra corregida, un detalle adicional, un testimonio nuevo ni una reaccion declarativa: eso es 'duplicada'.\n" +
      "- 'nueva': no guarda relacion con ninguna entrada del historial.\n\n" +
      "REGLA DURA: si una entrada del historial ya se ha enviado 2 o mas veces, ningun candidato relacionado con ella puede ser 'actualizacion'. Marcalo 'duplicada'.\n" +
      "Aplica el criterio con precision: no marques 'duplicada' solo porque el candidato trate del mismo pais, del mismo conflicto o de los mismos actores que una entrada del historial. Dos ataques distintos, dos reuniones distintas o dos decisiones distintas dentro de la misma guerra son acontecimientos DISTINTOS y cada uno es 'nueva'. Solo es duplicada si es literalmente el mismo suceso.\n\n" +
      "Devuelve un veredicto por cada candidato, en orden:\n" +
      "{\"veredictos\":[{\"candidato\":1,\"veredicto\":\"duplicada\",\"referencia\":\"H2\",\"motivo\":\"breve\"}]}",
      { modelo: "rapido", maxTokens: 1200, etiqueta: "dedup" }
    );
    veredictos = res.veredictos || [];
  } catch (e) {
    console.error("Error en deduplicacion: " + e.message);
    // Ante fallo de API nos quedamos con el filtro de URL, que ya ha descartado
    // las repeticiones exactas. Perder el ciclo entero es peor.
    return candidatos.slice(0, maxFinal);
  }

  var finales = [];
  for (var i = 0; i < candidatos.length; i++) {
    var v = veredictos.find(function(x) { return x.candidato === (i + 1); });
    // Sin veredicto, se mantiene: el paso de seleccion ya la ha validado.
    var veredicto = v ? v.veredicto : "nueva";
    if (veredicto === "duplicada") {
      console.log("Duplicada (" + (v && v.referencia ? v.referencia : "?") + "): " +
        (candidatos[i].titulo_original || "").slice(0, 60) + " | " + (v ? v.motivo : "sin veredicto"));
      continue;
    }
    candidatos[i].es_actualizacion = (veredicto === "actualizacion");
    finales.push(candidatos[i]);
    if (finales.length >= maxFinal) break;
  }
  console.log("Tras deduplicacion: " + finales.length + " de " + candidatos.length);
  return finales;
}

// ── Analisis principal ────────────────────────────────────────────────────────
async function analizarYEnviar(titulares, opc) {
  opc = opc || {};
  var fecha = new Date().toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" });
  var seguimientos = await getSeguimientos();
  var historial = await getHistorialEnviadas();

  var MAX_TITULARES = opc.maxTitulares || 60;
  // Los titulares van numerados y SIN URL: Claude responde con indices, no con
  // enlaces. Asi la respuesta es mucho mas corta (no se trunca) y no puede
  // equivocarse al copiar una URL.
  var lista = titulares.slice(0, MAX_TITULARES);
  var resumen = lista.map(function(t, i) {
    return "[" + (i + 1) + "] (" + t.medio + ") " + t.titulo;
  }).join("\n");

  var historialStr = historial.length > 0
    ? "Contexto (ya cubierto en 48h, solo informativo — no es tu criterio de descarte):\n" +
      historial.map(function(h) { return "- " + (h.tema || h.titular); }).join("\n") + "\n\n"
    : "";

  console.log("Claude paso 1: seleccion... (historial: " + historial.length + " items)");
  var argsSel = [
    "Eres analista geopolitico senior especializado en MENA. JSON valido unicamente.",
    "Fecha: " + fecha + ". Seguimientos activos: " + seguimientos.join(", ") + "\n\n" +
    historialStr +
    "Titulares disponibles:\n" + resumen + "\n\n" +
    "INSTRUCCIONES DE SELECCION:\n" +
    "1. Selecciona SOLO noticias con consecuencias reales y verificables: accion militar concreta, acuerdo firmado, decision politica de impacto, escalada diplomatica con hechos.\n" +
    "2. EXCLUIR: declaraciones, opiniones, rumores, analisis de opinion, noticias de 'X dijo que Y'.\n" +
    "3. FUENTES RELACIONADAS: en 'f' pon los numeros de TODOS los titulares de la lista que cubran ese mismo hecho, empezando por el principal. Si solo hay uno, pon solo ese: NO descartes la noticia por aparecer en un unico medio. La verificacion real se hace despues leyendo los articulos.\n" +
    "4. Umbrales: Oriente Medio y Norte de Africa >= 6, resto >= 7. Devuelve hasta " + (opc.maxCandidatos || 10) + " candidatos, ordenados de mayor a menor interes. Se generoso: un filtro posterior descarta repetidas y las que no se puedan verificar, asi que quedarte corto aqui deja el canal vacio. Solo devuelve array vacio si de verdad no hay ningun acontecimiento reseniable.\n" +
    "5. NO te preocupes por si algo ya se ha publicado antes: otro proceso posterior se encarga de descartar repeticiones. Tu trabajo aqui es solo seleccionar lo relevante.\n\n" +
    "FORMATO DE RESPUESTA. Un objeto por noticia, con claves cortas:\n" +
    "- 'i': numero del titular principal.\n" +
    "- 'f': array con los numeros de los titulares que cubren este mismo hecho (incluido el principal).\n" +
    "- 'p': puntuacion 1-10.\n" +
    "- 'reg': region donde ocurre el hecho. Exactamente una de: " + REGIONES.join(", ") + ". Ucrania, Moldavia, el Caucaso y Asia central van en 'Rusia y espacio postsoviético'; Turquia y Afganistan en 'Oriente Medio y Norte de África'; Pakistan en 'Asia-Pacífico'; Sudan y Mauritania en 'África subsahariana'. 'Mundo' solo si no tiene un lugar concreto.\n" +
    "- 'cat': tema. Exactamente uno de: " + TEMAS.join(", ") + ".\n" +
    "- 'seg': nombre del seguimiento activo al que pertenece, o cadena vacia.\n" +
    "- 'res': el acontecimiento en 35 palabras COMO MAXIMO: actores, accion, lugar y cifra clave. Sirve para detectar duplicados mas adelante, asi que debe distinguirse de cualquier suceso parecido. Se telegrafico, no escribas prosa.\n\n" +
    "No incluyas titulos ni URLs en la respuesta: solo numeros. Responde unicamente con el JSON.\n\n" +
    "{\"sel\":[{\"i\":12,\"f\":[12,31],\"p\":8,\"reg\":\"Oriente Medio y Norte de África\",\"cat\":\"Conflictos armados\",\"seg\":\"\",\"res\":\"quien hizo que, donde, cifra clave\"}]}"
  ];
  var modeloSel = (await redisGet("modelo_seleccion", "haiku")) === "sonnet" ? "bueno" : "rapido";
  var sel;
  try {
    sel = await callClaude(argsSel[0], argsSel[1], { modelo: modeloSel, maxTokens: 8000, etiqueta: "seleccion" });
  } catch (e) {
    if (modeloSel === "bueno") throw e;
    console.warn("Seleccion con Haiku fallida (" + e.message + "): se repite con Sonnet.");
    sel = await callClaude(argsSel[0], argsSel[1], { modelo: "bueno", maxTokens: 6000, etiqueta: "seleccion-sonnet" });
  }

  // Se reconstruyen titulo, URL y medio a partir de los indices devueltos
  var crudas = sel.sel || sel.seleccion || [];
  var seleccionadas = [];
  crudas.forEach(function(c) {
    var principal = lista[(parseInt(c.i, 10) || 0) - 1];
    if (!principal) { console.warn("Indice fuera de rango en seleccion: " + c.i); return; }
    var fuentes = (Array.isArray(c.f) ? c.f : [c.i])
      .map(function(n) { return lista[(parseInt(n, 10) || 0) - 1]; })
      .filter(Boolean)
      .map(function(t) { return { medio: t.medio, url: t.link, ts: t.ts }; });
    if (!fuentes.length) fuentes = [{ medio: principal.medio, url: principal.link, ts: principal.ts }];
    seleccionadas.push({
      titulo_original: principal.titulo,
      url: principal.link,
      medio: principal.medio,
      ts: principal.ts,
      puntuacion: c.p || 7,
      region: normalizarEtiqueta(c.reg, REGIONES, "Mundo"),
      categoria: normalizarEtiqueta(c.cat, TEMAS, "Diplomacia"),
      seguimiento: c.seg || "",
      resumen_tematico: c.res || principal.titulo,
      es_actualizacion: false,
      fuentes: fuentes
    });
  });
  if (opc.soloCon) {
    // Aviso de la vigilancia: solo se sigue con los hechos que lo han disparado; el resto espera a la revision agrupada.
    seleccionadas = seleccionadas.filter(function(x) { return x.fuentes.some(function(f) { return opc.soloCon[normalizarUrl(f.url)]; }); });
    opc.usadas = {};
    seleccionadas.forEach(function(x) { x.fuentes.forEach(function(f) { opc.usadas[normalizarUrl(f.url)] = true; }); });
  }
  ultimoEmbudo.analizados = Math.min(titulares.length, MAX_TITULARES);
  ultimoEmbudo.candidatos = seleccionadas.length;
  if (seleccionadas.length === 0) { console.log("Sin noticias relevantes"); return 0; }
  console.log("Candidatos seleccionados: " + seleccionadas.length);

  console.log("Paso 1b: deduplicacion contra historial (" + historial.length + " items)...");
  seleccionadas = await filtrarDuplicados(seleccionadas, historial, opc.maxFinal || 5);
  ultimoEmbudo.trasDedup = seleccionadas.length;
  if (seleccionadas.length === 0) { opc.todoRepetido = true; console.log("Todo duplicado, nada que enviar"); return 0; }

  console.log("Descargando contenido...");
  var AGENCIAS = ["reuters", "ap news", "associated press", "afp", "bloomberg", "efe"];
  var articulosConContenido = [];
  for (var i = 0; i < seleccionadas.length; i++) {
    var s = seleccionadas[i];

    // Fuentes candidatas: la principal + las de triangulacion, sin URLs repetidas
    var cand = [{ medio: s.medio || "", url: s.url, ts: s.ts }].concat(s.fuentes || []);
    var vistas = {}, porLeer = [];
    cand.forEach(function(f) {
      var k = normalizarUrl(f.url);
      if (k && !vistas[k]) { vistas[k] = true; porLeer.push(f); }
    });
    // Los medios que bloquean la descarga van al final: si otro medio cubre el
    // mismo hecho, que sea ese el que aporte el cuerpo del texto.
    // Enlaces de Google Noticias: se sustituyen por el del medio (para leerlo y para citarlo bien).
    for (var g = 0; g < porLeer.length; g++) {
      if (esGnews(porLeer[g].url)) porLeer[g] = Object.assign({}, porLeer[g], { url: await resolverGnews(porLeer[g].url) });
    }
    porLeer = porLeer.filter(function(f) { return !esGnews(f.url); });
    // Las webs que reescriben a otros medios no cuentan como fuente: si un dato solo esta ahi, no entra.
    porLeer = porLeer.filter(function(f) { return !esReescritor(f.url); });
    porLeer.sort(function(a, b) { return (esMuro(a.url) ? 1 : 0) - (esMuro(b.url) ? 1 : 0); });
    porLeer = porLeer.slice(0, 4);

    // Leer cada una de verdad
    var leidas = [];
    for (var j = 0; j < porLeer.length; j++) {
      var enLista = titulares.find(function(t) { return normalizarUrl(t.link) === normalizarUrl(porLeer[j].url); });
      var medio = porLeer[j].medio || (enLista ? enLista.medio : "Fuente");
      var txt = await descargarContenido(porLeer[j].url);
      // Si el medio bloquea, se usa el resumen que venia en su propio RSS
      if (!txt && enLista && enLista.rss && enLista.rss.length >= 400) {
        txt = enLista.rss;
        console.log("  Usando resumen RSS de " + medio + " (" + txt.length + " chars)");
      }
      if (txt) {
        // La primera fuente aporta el cuerpo; las demas solo sirven para contrastar
        var limite = leidas.length === 0 ? 7000 : 3000;
        leidas.push({ medio: medio, url: porLeer[j].url, ts: porLeer[j].ts || (enLista ? enLista.ts : null), contenido: txt.slice(0, limite) });
      }
    }

    // Con 2+ fuentes legibles se contrasta. Con una sola se publica igualmente
    // si el articulo es sustancial: la garantia contra inventar es que la
    // redaccion solo puede usar lo que esta en el texto leido, no el numero de
    // fuentes. Lo que no se publica nunca es una noticia sin texto que leer.
    if (leidas.length === 0) {
      console.warn("Descartada, ninguna fuente legible: " + s.titulo_original);
      ultimoEmbudo.sinFuentes = (ultimoEmbudo.sinFuentes || 0) + 1;
      continue;
    }
    if (leidas.length === 1 && leidas[0].contenido.length < 1200) {
      console.warn("Descartada, fuente unica y escasa (" + leidas[0].contenido.length + " chars): " + s.titulo_original);
      ultimoEmbudo.sinFuentes = (ultimoEmbudo.sinFuentes || 0) + 1;
      continue;
    }
    console.log("Fuentes leidas (" + leidas.length + "): " + leidas.map(function(l) { return l.medio; }).join(", "));

    articulosConContenido.push({
      titulo: s.titulo_original, url: s.url, region: s.region,
      categoria: s.categoria, seguimiento: s.seguimiento,
      puntuacion: s.puntuacion,
      resumen_tematico: s.resumen_tematico || "",
      es_actualizacion: s.es_actualizacion || false,
      leidas: leidas,
    });
  }
  ultimoEmbudo.conFuentes = articulosConContenido.length;
  if (articulosConContenido.length === 0) { console.log("Ninguna noticia con fuente legible"); return 0; }

  console.log("Claude paso 2: redaccion articulo por articulo (" + articulosConContenido.length + ")...");
  var redactadas = [];
  for (var i = 0; i < articulosConContenido.length; i++) {
    var a = articulosConContenido[i];
    var articuloStr = "Hecho: " + a.titulo + "\nRegion: " + a.region + " | Categoria: " + a.categoria + "\n\n" +
      a.leidas.map(function(l, k) {
        return "=== [F" + (k + 1) + "] " + l.medio + (l.ts ? " (publicado el " + fechaMadrid(l.ts) + ")" : "") + " ===\n" + l.contenido;
      }).join("\n\n");
    try {
      var argsRed = [
        "Eres el redactor de un canal de noticias geopoliticas en Telegram. Escribes en espanol. JSON valido unicamente.",
        "Redacta esta noticia a partir de los textos de las fuentes [F1], [F2]...\n\n" +
        "REGLA ABSOLUTA: NO INVENTES NINGUN DATO. Ni cifras, ni fechas, ni nombres, ni cargos, ni lugares, ni citas, ni causas, ni consecuencias, ni antecedentes. Si un dato no esta escrito en los textos, no lo pongas, aunque lo sepas o te parezca evidente. Una senal mas corta es mejor que una senal con un dato inventado.\n\n" +
        "PROCEDENCIA (lo mas importante):\n" +
        "- Cada dato que escribas tiene que estar en alguno de los textos proporcionados. Nada de contexto de fondo, antecedentes ni cifras que conozcas por tu cuenta, aunque sean ciertos. Si no esta en los textos, no existe.\n" +
        "- En 'fuentes_usadas' indica las etiquetas de las fuentes de las que has sacado datos (ej. [\"F1\",\"F3\"]). No incluyas una fuente de la que no hayas usado nada.\n" +
        "- Si las fuentes se contradicen en un dato, no lo uses o indicalo en 'contradicciones'.\n\n" +
        "FIDELIDAD A LAS FUENTES (tan importante como la procedencia: resumir no es reinterpretar):\n" +
        "- Quien lo dice: respeta como describe el medio a sus fuentes. 'Seis personas que conocen la planificacion' NO son 'seis funcionarios'; 'segun el medio X' no es un hecho confirmado. Si la informacion es de un solo medio o de fuentes anonimas, atribuyela ('segun The Atlantic', 'segun fuentes citadas por...').\n" +
        "- Cuantos lo dicen: si solo una parte de las fuentes afirma algo ('tres de ellas'), no lo generalices.\n" +
        "- Condiciones y requisitos: si algo depende de varias aprobaciones o condiciones, nombralas todas o no lo menciones. No conviertas 'podria', 'estudia' o 'planea' en 'hara'.\n" +
        "- Plazos y marcos: no escribas 'ultimatum', 'plazo', 'inminente', 'exige' o 'amenaza' si el texto no lo dice. Si el texto dice expresamente que NO hay plazo, no lo sugieras.\n" +
        "- Desmentidos y ultimas declaraciones: si los textos recogen un desmentido, una matizacion o una declaracion posterior de cualquiera de las partes, incluyela; no la omitas para que la senal suene mas fuerte.\n" +
        "- Tono y adjetivos de las fuentes: no anadas dramatismo ('tensa', 'dura', 'historica') que no este en el texto; si las partes describen algo de forma opuesta, va en 'contradicciones'.\n" +
        "- Autoria: quien hizo un ataque o una accion solo va en firme si todos los textos coinciden. Si alguno lo atribuye a otro actor, dice que no pudo verificarlo o solo recoge la acusacion de una parte, atribuyelo ('los huties culpan a Arabia Saudi', 'segun AP...').\n" +
        "- Medio original: si un texto recoge lo que publica otro medio ('FT reports', 'segun Reuters'), atribuyelo a ese medio original, no al que lo reproduce, y cuentalo como una sola fuente.\n" +
        "- Nada deducido por ausencia: no escribas 'no ha confirmado', 'no ha respondido' o 'no hubo victimas' si un texto no lo dice expresamente.\n" +
        "- Cifras: cada numero (tambien con letras) tiene que estar en los textos para ese mismo dato. Si los textos enumeran cuatro objetivos, no escribas 'cinco ataques'; ante la duda, 'varios'.\n" +
        "- Nombres de la casa: 'hutíes' (nunca 'huzíes'), 'Iberoamérica' (nunca 'Latinoamérica').\n" +
        "- Ante la duda entre una frase mas llamativa y una mas exacta, elige siempre la exacta.\n\n" +
        "ESTILO DEL CAMPO 'texto' (REGLA DURA: MAXIMO 35 PALABRAS, UNA O DOS FRASES). Es una senal de radar: informacion rapida que se lee de un vistazo, no una noticia completa.\n" +
        "- Ve a lo esencial: que ha pasado y el dato que lo hace relevante. La forma la decide el hecho, no una plantilla.\n" +
        "- Elige UNA sola idea principal. Si el articulo contiene varios sucesos, quedate con el mas importante y descarta los demas: no los encadenes.\n" +
        "- Prohibido: listas de incidentes, enumeraciones de nombres de barcos, empresas o personas secundarias, fechas completas salvo que la fecha sea la noticia, cargos repetidos, frases de cierre que contextualicen o resuman, 'en el contexto de', valoraciones.\n" +
        "- Si una frase no anade informacion nueva, sobra. Sin titular dentro del texto.\n\n" +
        "Referencias de densidad (no las copies, imita solo el nivel de concision):\n" +
        "'Ucrania lanzo un ataque masivo con drones contra la region de Moscu en la ultima jornada de las legislativas rusas. Rusia dice haber derribado 1.600.'\n" +
        "'China ha modernizado su base militar en Yibuti, que ya comparte el pais con bases de EE. UU., Francia, Japon e Italia.'\n\n" +
        "Comprueba en silencio que 'texto' no pasa de 35 palabras y que 'texto' es una frase completa, terminadas en punto. Nunca dejes una frase a medias.\n\n" +
        "MISMO RASERO PARA TODAS LAS PARTES (linea editorial de GeoVision):\n" +
        "- Llama a los hechos por su nombre, con el mismo criterio sea quien sea el autor (Israel, Hamas, Rusia, Ucrania, las RSF, el ejercito sudanes, EE. UU., Iran...). Si un ataque mata a civiles, desplazados, ninos, cooperantes o periodistas, dilo claramente y di quien lo hizo.\n" +
        "- Nada de eufemismos que suavicen la conducta de una parte ('operativo', 'neutralizar', 'danos colaterales', 'incidente'): si aparecen, van entre comillas y atribuidos a quien los dice.\n" +
        "- La version oficial de cualquier parte va atribuida ('el ejercito israeli dijo que...', 'Hamas afirmo que...'). Si las fuentes la contradicen o no la respaldan, indicalo.\n" +
        "- Si los textos recogen bloqueos de la ayuda, violaciones de una tregua o del derecho internacional, o decisiones de tribunales y organismos de la ONU, incluyelos cuando sean el dato que importa.\n" +
        "- Esto no es opinar: es no maquillar. Sigue valiendo la regla de PROCEDENCIA (solo datos de los textos) y nada de adjetivos de valoracion.\n\n" +
        "OTROS CAMPOS (este texto va tal cual al Radar del Centro de inteligencia de GeoVision):\n" +
        "- 'titular': breve y concreto, en espanol, sin punto final.\n" +
        "- 'contradicciones': una frase o cadena vacia.\n" +
        "- 'paises': codigos ISO 3166-1 alfa-2 de los paises protagonistas (max 6), el del lugar de los hechos primero. Para el Sahara Occidental usa EH; para Palestina, PS.\n" +
        "  Si quien actua o a quien afecta es un BLOQUE, pon el codigo del bloque y NUNCA el pais de su sede ni uno de sus miembros: " + Object.keys(BLOQUES).map(function(k) { return k + " = " + BLOQUES[k]; }).join("; ") + ". Ejemplos: 'la UE veta el gas ruso' es [\"RU\",\"EU\"], no Belgica; una cumbre de la OTAN en Bruselas es [\"OTAN\"]. Belgica (BE), Suiza (CH), Paises Bajos (NL) o EE. UU. (US) solo van si el propio pais es protagonista, no por ser sede de la UE, la OTAN, la ONU o un tribunal. Si solo actuan algunos miembros, pon esos paises y no el bloque.\n" +
        "- 'lugar': donde ha ocurrido, como 'Ciudad, Pais' o 'Region, Pais' (p. ej. 'El Obeid, Sudan', 'Mar Rojo, frente a Yemen').\n" +
        "- 'lat' y 'lon': coordenadas aproximadas de ese lugar, en grados decimales.\n" +
        "- 'tipo': 'escalada' (mas violencia o tension), 'desescalada' (acuerdo, tregua, dialogo) o 'desarrollo' (cualquier otro hecho relevante).\n" +
        "- 'fecha_hecho': dia en que ocurrio el hecho que cuenta el titular, como AAAA-MM-DD (hoy es " + fechaMadrid() + "). Es la fecha del SUCESO, no la del articulo: si el texto dice 'el domingo' o 'el lunes', calculala a partir de la fecha de publicacion de esa fuente. Si la noticia es una declaracion, decision o confirmacion nueva sobre algo anterior, la fecha es la de esa declaracion o decision. Si no se puede saber por los textos, cadena vacia.\n" +
        "- 'conflicto': si el hecho forma parte de uno de estos conflictos, su clave; si no, cadena vacia. " + Object.keys(CONFLICTOS_CENTRO).map(function(k) { return k + " = " + CONFLICTOS_CENTRO[k]; }).join("; ") + ".\n\n" +
        "FORMA DE LA RESPUESTA: solo el objeto JSON, en una sola linea, sin saltos ni sangrado, sin bloques de codigo, sin texto antes o despues. Todo junto debe ocupar menos de 200 palabras.\n\n" +
        "TEXTOS:\n" + articuloStr + "\n\n" +
        "{\"titular\":\"\",\"texto\":\"max 35 palabras\",\"fuentes_usadas\":[\"F1\",\"F2\"],\"contradicciones\":\"\",\"paises\":[\"SD\"],\"lugar\":\"El Obeid, Sudan\",\"lat\":13.18,\"lon\":30.22,\"tipo\":\"escalada\",\"fecha_hecho\":\"" + fechaMadrid() + "\",\"conflicto\":\"sudan\"}",
        { modelo: "bueno", maxTokens: 5000, temperatura: 0.2, etiqueta: "redaccion" }];
      var red = await callClaude.apply(null, argsRed);
      if (red._cortada) {
        // Una redaccion cortada nunca se publica: se repite con mas margen y, si vuelve cortada, se descarta.
        console.warn("  Redaccion cortada: se reintenta con mas margen.");
        red = await callClaude(argsRed[0], argsRed[1], { modelo: "bueno", maxTokens: 9000, temperatura: 0.2, etiqueta: "redaccion-2" });
        if (red._cortada) { console.warn("Descartada, redaccion cortada: " + a.titulo); continue; }
      }
      red.titulo_original = a.titulo;

      // Segunda pasada: un verificador contrasta cada afirmacion con los textos y corrige lo que no se sostenga.
      var verif = await verificarSenal(red, articuloStr);
      if (verif === false) {
        console.warn("Descartada por el verificador (no se sostiene en las fuentes): " + (red.titular || "").slice(0, 60));
        ultimoEmbudo.descartadasVerif = (ultimoEmbudo.descartadasVerif || 0) + 1;
        continue;
      }

      // Cifras: comprobacion automatica contra los textos leidos (no depende del modelo).
      var textosFuentes = a.leidas.map(function(l) { return l.contenido; }).join("\n");
      var faltan = cifrasSinRespaldo((red.titular || "") + " " + (red.texto || ""), textosFuentes);
      if (faltan.length) {
        console.log("  Cifras sin respaldo en las fuentes: " + faltan.join(", "));
        var okCif = await corregirCifras(red, articuloStr, faltan);
        var siguen = okCif ? cifrasSinRespaldo((red.titular || "") + " " + (red.texto || ""), textosFuentes) : faltan;
        if (!okCif || siguen.length) {
          console.warn("Descartada, cifras sin respaldo (" + siguen.join(", ") + "): " + (red.titular || "").slice(0, 60));
          ultimoEmbudo.descartadasVerif = (ultimoEmbudo.descartadasVerif || 0) + 1;
          continue;
        }
      }
      // Glosario de la casa en todo lo que sale.
      ["titular", "texto", "contradicciones"].forEach(function(k) { red[k] = aplicarGlosario(red[k]); });

      // Fuentes mostradas = las realmente leidas Y usadas
      var usadas = (red.fuentes_usadas || []).map(function(tag) {
        var idx = parseInt(String(tag).replace(/\D/g, ""), 10) - 1;
        return a.leidas[idx];
      }).filter(Boolean);
      if (usadas.length === 0) usadas = a.leidas;
      red._fuentes = usadas.map(function(l) { return { medio: l.medio, url: l.url, ts: l.ts || null }; });

      // Ninguna frase sale a medias: el analisis cortado se recorta a su ultima frase entera (o se quita);
      // un texto principal cortado descarta la senal.
      red.analisis = "";
      red.contradicciones = hastaUltimaFrase(red.contradicciones);
      if (!fraseCompleta(red.texto)) {
        var recortado = hastaUltimaFrase(red.texto);
        if (!recortado) { console.warn("Descartada, texto a medias: " + (red.titular || "").slice(0, 60)); continue; }
        red.texto = recortado;
      }

      var palabras = (red.texto || "").split(/\s+/).filter(Boolean).length;
      if (palabras > 70) console.warn("TEXTO LARGO (" + palabras + " palabras): " + (red.titular || "").slice(0, 50));
      redactadas.push(red);
      console.log("Redactado " + (i+1) + "/" + articulosConContenido.length);
    } catch (e) {
      console.error("Error redactando articulo " + (i+1) + ": " + e.message);
    }
  }

  ultimoEmbudo.redactadas = redactadas.length;
  if (redactadas.length === 0) { console.log("Ninguna noticia redactada"); return 0; }

  await tgReq("sendMessage", { chat_id: TELEGRAM_CHAT_ID, text: "─────────────────────" });

  for (var i = 0; i < redactadas.length; i++) {
    var n = redactadas[i];
    var s = articulosConContenido.find(function(x) {
      return x.titulo && n.titulo_original && x.titulo.slice(0, 20) === n.titulo_original.slice(0, 20);
    }) || {};
    var orig = titulares.find(function(t) {
      return t.titulo && n.titulo_original && t.titulo.slice(0, 20) === n.titulo_original.slice(0, 20);
    });
    if (n.extra && (!n.extra.contenido || n.extra.contenido === "")) n.extra = null;

    var senal = construirSenal(n, s);

    // Guardar en historial para evitar repeticiones futuras
    // Guardar en historial ANTES de enviar para evitar duplicados aunque falle el envio
    await guardarEnHistorial(
      senal.t,
      s.resumen_tematico || senal.t,
      s.es_actualizacion || false,
      s.url || ""
    );
    console.log("Historial actualizado para: " + senal.t.slice(0, 50));
    await enviarSenal(senal);
    await guardarSenalReciente(senal);
    if (i < redactadas.length - 1) await new Promise(function(r) { setTimeout(r, 1500); });
  }
  return redactadas.length;
}

// ── «Hoy en el mundo»: las cinco noticias del dia, cada manana en el Centro de inteligencia ──
// Se eligen entre las senales que el radar ya ha emitido (ya leidas y verificadas): no se redacta nada nuevo,
// asi que no entra ningun dato que no estuviera en la senal. Las senales siguen en el radar igualmente.
var HORA_HOY = 8;          // hora de Madrid a la que se publica
var hoyEnCurso = false;

async function guardarSenalReciente(x) {
  try {
    var l = await redisGet("senales_recientes", []);
    l = (Array.isArray(l) ? l : []).filter(function(y) { return y.id !== x.id && Date.now() - Date.parse(y.f) < 48 * 3600000; });
    l.unshift(x);
    await redisSet("senales_recientes", l.slice(0, 150));
  } catch (e) { console.warn("No se pudo guardar la senal reciente: " + e.message); }
}
async function olvidarSenalReciente(id) {
  try {
    var l = await redisGet("senales_recientes", []);
    await redisSet("senales_recientes", (Array.isArray(l) ? l : []).filter(function(y) { return y.id !== id; }));
  } catch (e) {}
}

function fechaMadrid(d) {
  // AAAA-MM-DD en hora de Madrid (sin argumento, hoy)
  return new Date(d === undefined ? Date.now() : d).toLocaleDateString("sv-SE", { timeZone: "Europe/Madrid" });
}
function horaMadridAhora() {
  return parseInt(new Date().toLocaleString("en-GB", { timeZone: "Europe/Madrid", hour: "2-digit", hour12: false }), 10);
}

async function comprobarHoy() {
  // Por si la noche ha fallado: a las 7, si hoy todavia no ha habido ninguna ronda, se lanza ya.
  var h = horaMadridAhora();
  if (h >= HORA_INICIO && h < 24 && !cicloEnCurso &&
      fechaMadrid(Number(await redisGet("ultimo_ciclo", 0))) !== fechaMadrid()) {
    cicloActualizacion().catch(function(e) { console.error("Barrido: " + e.message); });
    return;
  }
  if (hoyEnCurso || h < HORA_HOY) return;
  if ((await redisGet("hoy_fecha", "")) === fechaMadrid()) return;
  // Tras un fallo se espera un cuarto de hora antes de reintentar.
  if (Date.now() - Number(await redisGet("hoy_intento", 0)) < 15 * 60000) return;
  await redisSet("hoy_intento", Date.now());
  await publicarHoy(false);
}

// Piezas de la web de las ultimas 36 h (titulo y enlace), para que «Leer mas» lleve a la pieza si la hay.
async function piezasRecientesWeb() {
  if (!GV_WEB_URL) return [];
  try {
    var desde = new Date(Date.now() - 36 * 3600000).toISOString();
    var r = await axios.get(GV_WEB_URL + "/wp-json/wp/v2/posts", {
      params: { after: desde, per_page: 30, _fields: "link,title,date_gmt" }, timeout: 15000
    });
    return (r.data || []).map(function(p) {
      return { t: String((p.title && p.title.rendered) || "").replace(/<[^>]+>/g, "").replace(/&#8217;|&rsquo;/g, "'").replace(/&#8220;|&#8221;|&quot;/g, '"').replace(/&amp;/g, "&").trim(), u: p.link };
    }).filter(function(p) { return p.t && p.u; });
  } catch (e) {
    console.warn("No se pudieron leer las piezas de la web: " + e.message);
    return [];
  }
}

// Escribe el «Por que importa» de una noticia del dia como lo haria un analista geopolitico profesional,
// leyendo de nuevo sus fuentes. Regla absoluta: ningun dato que no este en los textos. Despues, una segunda
// pasada comprueba frase a frase que todo se sostiene; si algo no se sostiene, se corrige o se deja vacio.
// Impacto propuesto por el analista para cada noticia del dia (lo recoge publicarHoy).
var analisisImp = {};

// Lee el texto de una fuente: descifra los enlaces de Google Noticias y descarta los muros de pago.
async function leerFuenteHoy(u) {
  if (!u) return null;
  try { if (esGnews(u)) u = await resolverGnews(u); } catch (e) {}
  if (!u || esGnews(u) || esMuro(u)) return null;
  var t = await descargarContenido(u);
  return t && t.length > 400 ? { u: u, t: t } : null;
}

// Busca una o dos coberturas mas del mismo hecho (Google Noticias, ultimos dias, en espanol e ingles)
// para cuando las fuentes de la senal no dan contexto suficiente.
async function fuentesExtraHoy(n, yaLeidas) {
  var extra = [];
  try {
    var q = await callClaude(
      "Generas consultas de busqueda de noticias. JSON valido unicamente.",
      "HECHO: " + n.t + "\n" + (n.x || "") + "\n\n" +
      "Escribe dos consultas cortas (4-8 palabras, solo nombres propios y palabras clave, sin comillas) para encontrar este mismo hecho en Google Noticias: 'es' en espanol y 'en' en ingles.\n" +
      "Responde solo con el JSON en una linea: {\"es\":\"\",\"en\":\"\"}",
      { modelo: "rapido", maxTokens: 200, temperatura: 0, etiqueta: "hoy-busqueda" }
    );
    var consultas = [[q && q.en, "en"], [q && q.es, "es"]].filter(function(c) { return c[0] && String(c[0]).trim(); });
    var candidatos = [];
    for (var c = 0; c < consultas.length; c++) {
      try {
        var url = gnews(String(consultas[c][0]).trim(), consultas[c][1]).replace("when%3A24h", "when%3A3d").replace("when:24h", "when:3d");
        var feed = await leerFeed(url);
        (feed && feed.items || []).slice(0, 6).forEach(function(it) {
          var medio = (it.source && (it.source._ || it.source)) || (String(it.title || "").split(" - ").pop()) || "Fuente";
          candidatos.push({ n: String(medio).trim(), u: it.link });
        });
      } catch (e) { console.warn("  Hoy, busqueda de contexto fallida: " + e.message); }
    }
    for (var k = 0; k < candidatos.length && extra.length < 2; k++) {
      var r = await leerFuenteHoy(candidatos[k].u);
      if (!r) continue;
      var clave = normalizarUrl(r.u) || r.u;
      if (yaLeidas[clave]) continue;
      yaLeidas[clave] = true;
      extra.push({ n: candidatos[k].n, u: r.u, t: r.t });
    }
  } catch (e) { console.warn("  Hoy, sin fuentes extra: " + e.message); }
  return extra;
}

// Redacta y verifica el «Por que importa» con unos textos dados. Devuelve "" si no se sostiene.
var motivoPorque = {}; // por que se quedo vacio el ultimo intento de cada noticia
async function redactarPorQue(n, textos, ampliados, aviso) {
  var fuentes = textos.join("\n\n---\n\n");
  var r = await callClaude(
    "Eres analista geopolitico senior de GeoVision. Explicas por que importa un hecho con rigor de analista de inteligencia, sin opinar ni especular. JSON valido unicamente.",
    "HECHO: " + n.t + "\n" + n.x + "\n\nTEXTOS DE LAS FUENTES:\n" + fuentes + "\n\n" +
    (ampliados ? "- Algunos textos vienen de una busqueda y pueden tratar de otro suceso: usa SOLO los que hablen exactamente de este hecho o de su contexto directo.\n" : "") +
    (aviso ? "- El intento anterior no valio: " + aviso + " Escribe otra version mas sencilla que lo evite.\n" : "") +
    "Escribe 'y': por que importa este hecho, en 1 o 2 frases (maximo 45 palabras).\n" +
    "Escribe tambien 'imp': el impacto geopolitico probable de este hecho para CADA uno de estos paises o bloques: " + (n.p || []).map(function(c) { return BLOQUES[c] ? c + " (" + BLOQUES[c] + " en conjunto)" : c; }).join(", ") + ". Usa como clave solo el codigo. Un entero de -2 a +2 por pais: como cambia su posicion estrategica (seguridad, influencia, economia, margen diplomatico) con este hecho. No es un juicio moral. Usa 0 si el efecto es mixto o no se deduce de los textos. Sin paises que no esten en esa lista.\n" +
    "- REGLA ABSOLUTA: NO INVENTES NINGUN DATO. Cada cifra, fecha, nombre, cargo, antecedente, consecuencia o posicion tiene que estar escrita en los textos. Si los textos no permiten explicar por que importa sin suponer, devuelve cadena vacia.\n" +
    "- Analiza como un profesional: que cambia en el equilibrio de fuerzas, la seguridad, la economia o la diplomacia de la region, apoyandote solo en lo que dicen los textos (antecedentes, intereses de cada actor, lo que esta en juego, la proxima cita o plazo si la mencionan).\n" +
    "- No repitas lo que ya dice el hecho. Nada de relleno, adjetivos de valoracion, predicciones ni preguntas retoricas.\n" +
    "- Las valoraciones de una parte van atribuidas. Mismo rasero con todas las partes. Sin etiquetas de bando.\n" +
    "- Sin mirada eurocentrica: el impacto se explica desde la region y sus actores.\n" +
    "- Frases completas, terminadas en punto.\n\n" +
    "Responde solo con el JSON en una linea: {\"y\":\"\",\"imp\":{\"XX\":0}}",
    { modelo: "bueno", maxTokens: 900, temperatura: 0.2, etiqueta: "hoy-porque" }
  );
  if (!r._cortada && r.imp && Object.keys(r.imp).length) { analisisImp[n.id] = r.imp; }
  var y = r._cortada ? "" : String(r.y || "").trim();
  if (!y) { motivoPorque[n.id] = "los textos no daban contexto suficiente."; return ""; }
  if (!fraseCompleta(y)) { motivoPorque[n.id] = "la frase quedo a medias."; return ""; }
  // Segunda pasada: verificacion literal contra los textos.
  var v = await callClaude(
    "Eres el verificador de datos de GeoVision. Estricto y literal. JSON valido unicamente.",
    "FRASE A VERIFICAR: " + y + "\n\nTEXTOS:\n" + fuentes + "\n\n" +
    "Comprueba cada afirmacion de la frase contra los textos: datos, quien lo dice, condiciones, plazos, causas y consecuencias. " +
    "Lo que no este en los textos, aunque sea cierto, es inventado y se quita. Si al quitarlo la frase pierde su sentido, devuelve 'y' vacio. " +
    "Si todo se sostiene, devuelvela igual.\n\nResponde solo con el JSON en una linea: {\"y\":\"\",\"fallos\":[]}",
    { modelo: "bueno", maxTokens: 800, temperatura: 0, etiqueta: "hoy-porque-verif" }
  );
  if (v._cortada) { motivoPorque[n.id] = "la verificacion se corto."; return ""; }
  var yv = aplicarGlosario(String(v.y || "").trim());
  var sinResp = yv ? cifrasSinRespaldo(yv, fuentes) : [];
  if (sinResp.length) { motivoPorque[n.id] = "llevaba cifras que no estan en los textos (" + sinResp.join(", ") + ")."; return ""; }
  if (Array.isArray(v.fallos) && v.fallos.length) console.log("  Hoy, porque corregido: " + v.fallos.join(" | ").slice(0, 300));
  if (yv && fraseCompleta(yv)) { delete motivoPorque[n.id]; return yv; }
  motivoPorque[n.id] = "contenia afirmaciones que no estan en los textos" + (Array.isArray(v.fallos) && v.fallos.length ? ": " + v.fallos.join("; ").slice(0, 300) : "") + ".";
  return "";
}

// Hasta dos intentos con los mismos textos: el segundo sabe por que fallo el primero.
async function porQueConReintento(n, textos, ampliados) {
  var y = await redactarPorQue(n, textos, ampliados, "");
  if (y) return y;
  console.log("  Hoy, porque: segundo intento (" + (motivoPorque[n.id] || "sin motivo") + ")");
  return await redactarPorQue(n, textos, ampliados, motivoPorque[n.id] || "");
}

// Escribe el «Por que importa» de una noticia del dia. Lee TODAS las fuentes de la noticia (no solo las tres
// primeras), descifrando los enlaces de Google Noticias y saltando los muros de pago. Si no hay textos o no
// dan contexto, busca una o dos coberturas mas del mismo hecho y lo intenta otra vez. Nunca inventa: si
// tampoco asi se sostiene, el apartado queda vacio.
async function porQueImportaHoy(n) {
  try {
    var textos = [], leidas = {};
    var lista = (n.s || []).slice().sort(function(a, b) { return (esMuro(a.u) ? 1 : 0) - (esMuro(b.u) ? 1 : 0); });
    for (var i = 0; i < lista.length && textos.length < 3; i++) {
      var r = await leerFuenteHoy(lista[i].u);
      if (!r) continue;
      var clave = normalizarUrl(r.u) || r.u;
      if (leidas[clave]) continue;
      leidas[clave] = true;
      textos.push("[" + lista[i].n + "]\n" + r.t.slice(0, 6000));
    }
    var y = textos.length ? await porQueConReintento(n, textos, false) : "";
    if (y) return y;
    // Segundo intento con contexto ampliado.
    var extra = await fuentesExtraHoy(n, leidas);
    if (!extra.length) { motivoPorque[n.id] = textos.length ? (motivoPorque[n.id] || "sin mas fuentes legibles.") : "no se pudo leer ninguna fuente."; console.log("  Hoy, porque sin contexto suficiente: " + String(n.t).slice(0, 80)); return ""; }
    console.log("  Hoy, porque: " + extra.length + " fuente(s) mas para \"" + String(n.t).slice(0, 60) + "\"");
    var ampliados = textos.concat(extra.map(function(e) { return "[" + e.n + "]\n" + e.t.slice(0, 6000); }));
    return await porQueConReintento(n, ampliados, true);
  } catch (e) {
    motivoPorque[n.id] = "error: " + e.message;
    console.warn("Hoy, porque importa no disponible: " + e.message);
    return "";
  }
}

// Seleccion de reserva, sin IA: de mas a menos relevancia, sin repetir conflicto, region ni titular parecido.
function seleccionPorRelevancia(cand) {
  var orden = cand.map(function(x, i) { return { x: x, i: i }; })
    .sort(function(a, b) { return (Number(b.x.n) || 0) - (Number(a.x.n) || 0) || Date.parse(b.x.f || 0) - Date.parse(a.x.f || 0); });
  var palabras = function(t) { return String(t || "").toLowerCase().split(/[^a-z0-9áéíóúñü]+/).filter(function(w) { return w.length > 4; }); };
  var elegidas = [], usadosCf = {}, usadasReg = {};
  [true, false].forEach(function(estricto) {
    orden.forEach(function(o) {
      if (elegidas.length >= 5 || elegidas.some(function(e) { return e.i === o.i; })) return;
      var x = o.x;
      if (x.cf && usadosCf[x.cf]) return;
      if (estricto && x.c && usadasReg[x.c]) return;
      var pw = palabras(x.t);
      var parecida = elegidas.some(function(e) {
        var ew = palabras(cand[e.i].t);
        return pw.filter(function(w) { return ew.indexOf(w) > -1; }).length >= 3;
      });
      if (parecida) return;
      elegidas.push(o);
      if (x.cf) usadosCf[x.cf] = true;
      if (x.c) usadasReg[x.c] = true;
    });
  });
  return elegidas.map(function(o) { return { i: o.i + 1, mismo: [], w: 0, clave: false, imp: {} }; });
}

// Ediciones anteriores de «Hoy en el mundo» (ultimos 3 dias, sin contar la de hoy): para no repetir hechos ya contados.
async function hoyAnteriores() {
  var h = await redisGet("hoy_historial", []);
  h = Array.isArray(h) ? h : [];
  // Lo que haya ahora en la web, si es de otro dia, tambien cuenta (por si el historial aun no lo tiene).
  try {
    // La version publica basta: conserva el id y el titular de cada noticia.
    var r = await axios.get(GV_WEB_URL + "/wp-json/geovision/v1/hoy", { params: { _: Date.now() }, timeout: 15000 });
    var d = r.data || {};
    if (d.fecha && d.fecha !== fechaMadrid() && Array.isArray(d.noticias)) {
      d.noticias.forEach(function(n) {
        if (!h.some(function(y) { return (n.id && y.id === n.id) || y.t === n.t; })) h.push({ id: n.id || "", t: n.t || "", fecha: d.fecha });
      });
    }
  } catch (e) { console.warn("Hoy: no se pudo leer la edicion publicada: " + e.message); }
  var desde = fechaMadrid(Date.now() - 3 * 86400000), hoy = fechaMadrid();
  return h.filter(function(y) { return y.fecha >= desde && y.fecha !== hoy; });
}
async function guardarHoyHistorial(noticias) {
  var h = await redisGet("hoy_historial", []);
  h = (Array.isArray(h) ? h : []).filter(function(y) { return y.fecha !== fechaMadrid() && y.fecha >= fechaMadrid(Date.now() - 4 * 86400000); });
  noticias.forEach(function(n) { h.push({ id: n.id, t: n.t, fecha: fechaMadrid() }); });
  await redisSet("hoy_historial", h);
}

async function publicarHoy(forzado) {
  if (hoyEnCurso) return;
  hoyEnCurso = true;
  try {
    // Antes de elegir, que el radar este al dia: si el ultimo ciclo es de hace mas de una hora, se lanza uno.
    var ult = Number(await redisGet("ultimo_ciclo", 0));
    if (!cicloEnCurso && Date.now() - ult > 60 * 60000) {
      console.log("Hoy: ciclo previo para tener el radar al dia...");
      await cicloActualizacion();
    }
    for (var w = 0; cicloEnCurso && w < 20; w++) await new Promise(function(r) { setTimeout(r, 60000); });

    var todas = await redisGet("senales_recientes", []);
    todas = Array.isArray(todas) ? todas : [];
    todas.forEach(function(x) { x.p = corregirPaises(x.p, x.t, x.x); });
    // Nada que ya saliera en una edicion anterior: ni la misma senal ni el mismo titular.
    var previas = await hoyAnteriores();
    var normT = function(t) { return String(t || "").toLowerCase().replace(/[^a-z0-9áéíóúñü ]/g, "").trim(); };
    var idsPrev = {}, titPrev = {};
    previas.forEach(function(y) { if (y.id) idsPrev[y.id] = true; titPrev[normT(y.t)] = true; });
    todas = todas.filter(function(x) { return !idsPrev[x.id] && !titPrev[normT(x.t)]; });
    // Solo hechos de hoy o de ayer. Si hay menos de cinco se publican menos: nunca se rellena con noticias viejas.
    var cand = todas.filter(function(x) { return esNoticiaDelDia(x); });
    console.log("Hoy: " + cand.length + " senales del dia (de " + todas.length + " recientes)");
    if (cand.length === 0) {
      console.warn("Hoy: no hay senales recientes; no se publica.");
      await tgTexto("⚠️ *Hoy en el mundo*: el radar no tiene señales con hechos de hoy o de ayer, así que hoy no se ha publicado.");
      await redisSet("hoy_fecha", fechaMadrid());
      return;
    }
    // Primero las de relevancia 7 o mas; las de 6 solo sirven para completar hasta cinco. Por debajo de 6, ninguna.
    cand = cand.filter(function(x) { return !(Number(x.n) < 6); })
      .sort(function(a, b) { return (Number(b.n) || 7) - (Number(a.n) || 7) || Date.parse(b.f) - Date.parse(a.f); })
      .slice(0, 40);
    if (!cand.length) {
      await tgTexto("ℹ️ *Hoy en el mundo*: ninguna señal de las últimas horas tiene relevancia suficiente; hoy no se publica.");
      await redisSet("hoy_fecha", fechaMadrid());
      return;
    }
    var piezas = await piezasRecientesWeb();

    var lista = cand.map(function(x, i) {
      return "[" + (i + 1) + "] " + x.c + " | " + x.k + " | relevancia " + x.n + " | " + x.l + " | paises " + (x.p || []).join(",") + (x.fh ? " | fecha del hecho " + x.fh : "") +
        "\n  " + x.t + "\n  " + x.x + (x.y ? "\n  Por que importa: " + x.y : "");
    }).join("\n");
    var listaPiezas = piezas.length ? piezas.map(function(p, i) { return "[W" + (i + 1) + "] " + p.t; }).join("\n") : "(ninguna)";

    var sel = await callClaude(
      "Eres el jefe de mesa de inteligencia de GeoVision. Eliges, entre senales ya verificadas, las cinco noticias del dia. No redactas: solo eliges y relacionas. JSON valido unicamente.",
      "SENALES DEL RADAR (ultimas horas):\n" + lista + "\n\n" +
      "PIEZAS PUBLICADAS EN LA WEB:\n" + listaPiezas + "\n\n" +
      "YA SALIERON EN «HOY EN EL MUNDO» LOS DIAS ANTERIORES:\n" + (previas.length ? previas.map(function(y) { return "- " + y.fecha + ": " + y.t; }).join("\n") : "(nada)") + "\n\n" +
      "ELIGE LAS 5 NOTICIAS DEL DIA para «Hoy en el mundo» del Centro de inteligencia de GeoVision.\n" +
      "- Criterio: importancia geopolitica real (consecuencias para Estados, conflictos, alianzas, economia y seguridad), no ruido mediatico.\n" +
      "- Variedad: cinco hechos distintos y, salvo que un dia lo exija, de regiones distintas. Nunca dos senales del mismo hecho como noticias separadas.\n" +
      "- Si varias senales cuentan el mismo hecho, elige la mas completa en 'i' y pon las demas en 'mismo' (sus fuentes se suman).\n" +
      "- Orden: de mas a menos importante.\n" +
      "- ACTUALIDAD: hoy es " + fechaMadrid() + ". Solo hechos de hoy o de ayer. Si el texto de una senal deja ver que el hecho es anterior, descartala aunque sea importante.\n" +
      "- NO REPITAS: ninguna senal que cuente un hecho ya publicado los dias anteriores (lista de arriba). Solo puede volver un tema si la senal trae un hecho nuevo y sustancial (p. ej. ayer amenaza, hoy ataque); si solo actualiza o reformula lo mismo, descartala.\n" +
      "- 'w': si una pieza de la web cuenta exactamente ese hecho, su numero (p. ej. 3 para [W3]); si no, 0. Ante la duda, 0.\n" +
      "- 'clave': true solo si el hecho cambia la situacion de un conflicto o de una region.\n" +
      "- 'imp': impacto geopolitico probable para CADA pais de la senal, de -2 a +2 (posicion estrategica, no juicio moral). Solo paises que aparecen en la senal. Si el efecto para un pais es mixto o no se deduce de lo que dice la senal, pon 0. NO INVENTES: no anadas paises, datos ni efectos que la senal no sostenga.\n" +
      "- RELEVANCIA: elige primero entre las senales de relevancia 7 o mas. Solo si con ellas no llegas a 5 hechos distintos, completa hasta 5 con senales de relevancia 6 que tengan consecuencias internacionales reales.\n" +
      "- El objetivo son 5 noticias. Devuelve menos solo si no hay mas hechos distintos que cumplan estas reglas. No son noticias del dia la politica interna sin efecto exterior (campanas, mitines, encuestas), la ausencia de algo ('no se esperan anuncios'), los sucesos locales ni las declaraciones sin consecuencias.\n\n" +
      "Responde solo con el JSON, en una linea:\n" +
      "{\"hoy\":[{\"i\":4,\"mismo\":[9],\"w\":0,\"clave\":false,\"imp\":{\"SD\":-1}}]}",
      { modelo: "bueno", maxTokens: 3000, temperatura: 0, etiqueta: "hoy" }
    ).catch(function(e) { console.warn("Hoy: fallo la seleccion con IA (" + e.message + ")"); return null; });
    // Si la IA no consigue elegir, Hoy sale igualmente: las senales mas relevantes, un hecho y un conflicto por noticia.
    var seleccionAuto = false;
    if (!sel || sel._cortada || !Array.isArray(sel.hoy) || !sel.hoy.length) {
      seleccionAuto = true;
      sel = { hoy: seleccionPorRelevancia(cand) };
      console.warn("Hoy: seleccion automatica por relevancia (" + sel.hoy.length + ")");
    }

    var usadas = {};
    var noticias = (sel.hoy || []).map(function(h) {
      var x = cand[(parseInt(h.i, 10) || 0) - 1];
      if (!x || usadas[x.id]) return null;
      usadas[x.id] = true;
      // Fuentes: las de la senal elegida mas las de las senales del mismo hecho, sin repetir.
      var fuentes = [], vistas = {};
      [x].concat((h.mismo || []).map(function(n) { return cand[(parseInt(n, 10) || 0) - 1]; }).filter(Boolean)).forEach(function(y) {
        usadas[y.id] = true;
        (y.s || []).forEach(function(f) {
          var k = normalizarUrl(f.u) || f.n;
          if (!vistas[k] && fuentes.length < 6) { vistas[k] = true; fuentes.push({ n: f.n, u: f.u }); }
        });
      });
      // Impacto solo para paises de la propia senal.
      var imp = {};
      Object.keys(h.imp || {}).forEach(function(c) {
        var v = parseInt(h.imp[c], 10);
        if ((x.p || []).indexOf(String(c).toUpperCase()) > -1 && isFinite(v)) imp[String(c).toUpperCase()] = Math.max(-2, Math.min(2, v));
      });
      var pieza = piezas[(parseInt(h.w, 10) || 0) - 1];
      return {
        id: x.id, t: x.t, x: x.x, y: x.y || "", l: x.l || "", c: x.c || "", k: x.k || "desarrollo",
        p: x.p || [], i: imp, u: pieza ? pieza.u : "", f: x.f, d: h.clave === true, s: fuentes
      };
    }).filter(Boolean).slice(0, 5);

    if (!noticias.length) throw new Error("la seleccion no devolvio ninguna noticia valida");

    // «Por que importa» de cada noticia del dia, escrito como analista y verificado contra las fuentes.
    for (var q = 0; q < noticias.length; q++) {
      var nq = noticias[q];
      nq.y = await porQueImportaHoy(nq);
      // Impacto geopolitico siempre presente: el del analista (que ha leido las fuentes) manda sobre el de la seleccion,
      // y cada pais de la noticia tiene su valor (0 si el efecto es mixto o no esta claro).
      var ia = analisisImp[nq.id] || {}, fin = {};
      (nq.p || []).forEach(function(c) {
        var v = parseInt(ia[c] != null ? ia[c] : ia[String(c).toLowerCase()], 10);
        if (!isFinite(v)) v = parseInt(nq.i[c], 10);
        fin[c] = isFinite(v) ? Math.max(-2, Math.min(2, v)) : 0;
      });
      nq.i = fin;
      delete analisisImp[nq.id];
    }

    if (!GV_WEB_URL || !GV_RADAR_CLAVE) throw new Error("falta la conexion con la web");
    await axios.post(GV_WEB_URL + "/wp-json/geovision/v1/hoy", { fecha: fechaMadrid(), noticias: noticias }, {
      headers: { "X-GV-Clave": GV_RADAR_CLAVE, "Content-Type": "application/json" }, timeout: 20000
    });
    await redisSet("hoy_fecha", fechaMadrid());
    await guardarHoyHistorial(noticias);
    await redisSet("hoy_publicado", { fecha: fechaMadrid(), noticias: noticias });
    console.log("Hoy publicado: " + noticias.length + " noticias");
    var vacias = noticias.filter(function(x) { return !x.y; });
    // Si se pidio /noche antes de que salieran, se mandan ahora ya redactadas.
    if ((await redisGet("noche_pedida", "")) === fechaMadrid()) {
      await redisSet("noche_pedida", "");
      await enviarNoticiasDelDia(noticias);
    }
    if (vacias.length) await tgTextoSeguro("⚠️ Sin «Por qué importa» en " + vacias.length + " noticia(s) del día:\n\n" +
      vacias.map(function(x) { return "- " + mdSeguro(x.t) + "\n  Motivo: " + mdSeguro(motivoPorque[x.id] || "desconocido"); }).join("\n"));
    await tgTextoSeguro("🌍 *Hoy en el mundo* ya está en el Centro de inteligencia" + (forzado ? " (rehecho a mano)" : "") + ":\n\n" +
      noticias.map(function(n, k) { return (k + 1) + ". " + mdSeguro(n.t) + (n.u ? " · con pieza en la web" : ""); }).join("\n") +
      "\n\nLas señales siguen también en el radar." +
      (seleccionAuto ? "\n\nℹ️ Hoy la IA no pudo hacer la selección y se han elegido las señales más relevantes de forma automática." : ""));
  } catch (e) {
    var det = e.response ? e.response.status + " " + JSON.stringify(e.response.data).slice(0, 160) : e.message;
    console.error("Hoy: " + det);
    // Si falla, se reintentara en la siguiente comprobacion (no se marca el dia como hecho), hasta 3 veces.
    var fallos = Number(await redisGet("hoy_fallos_" + fechaMadrid(), 0)) + 1;
    await redisSet("hoy_fallos_" + fechaMadrid(), fallos);
    if (fallos >= 3) {
      await redisSet("hoy_fecha", fechaMadrid());
      await tgTexto("⚠️ No se pudo publicar *Hoy en el mundo* tras 3 intentos: " + mdSeguro(det) + ". Puedes reintentarlo con /hoy.");
    }
  } finally {
    hoyEnCurso = false;
    try { await guardarCoste(); } catch (e2) {}
  }
}

// ── Ciclo ─────────────────────────────────────────────────────────────────────
var intervalHandle = null;
var cicloEnCurso = false;
var cicloInicio = 0;
// El radar trabaja las 24 horas. De 0 a 7 (hora de Madrid) los mensajes llegan a Telegram sin sonido.
var HORA_INICIO = 7;
var MAX_CICLO_MS = 20 * 60000; // un ciclo nunca deberia durar mas de 20 min

// ── Propuestas de video para El Debate (/videos) ───────────────────────────────
// Rastrea los feeds (gratis, sin Claude) de las ultimas 48h y hace UNA sola
// llamada a Claude para proponer los mejores temas de video de menos de 2
// minutos con mapa animado. Claude responde solo con numeros de titular: las
// fuentes y los enlaces salen de los propios feeds, asi que no se inventan.
var LINEA_DEBATE = "El Debate es un periodico espanol de orientacion conservadora y raices cristianas. Su mirada defiende la libertad individual y la economia de mercado, la unidad de Espana y el orden constitucional, la tradicion occidental y europea y el vinculo atlantico con las democracias liberales; desconfia de los regimenes autoritarios. Su lector es hispanohablante y general: le interesa sobre todo que significa un hecho para Espana, Europa y Occidente.";
var videosEnCurso = false;

function mdSeguro(s) { return String(s || "").replace(/[_*\[\]`]/g, "").replace(/\s+/g, " ").trim(); }

async function tgTextoSeguro(texto) {
  var r = await tgReq("sendMessage", { chat_id: TELEGRAM_CHAT_ID, text: texto, parse_mode: "Markdown", disable_web_page_preview: true });
  if (!r) await tgReq("sendMessage", { chat_id: TELEGRAM_CHAT_ID, text: texto.replace(/[*_`]/g, ""), disable_web_page_preview: true });
}

// Guarda en el contador del dia todo lo gastado desde la ultima vez (rondas, vigilancia, «Hoy en el mundo» y /videos).
async function guardarCoste() {
  var x = costeSinGuardar; costeSinGuardar = 0;
  var hoyStr = new Date().toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" });
  var diaGuardado = await redisGet("coste_dia_fecha", "");
  var total = (diaGuardado === hoyStr ? Number(await redisGet("coste_dia", 0)) : 0) + x;
  if (x > 0 || diaGuardado !== hoyStr) { await redisSet("coste_dia", total); await redisSet("coste_dia_fecha", hoyStr); }
  return total;
}

async function proponerVideos(n) {
  if (videosEnCurso) { await tgTexto("Ya estoy rastreando propuestas. Espera un momento."); return; }
  videosEnCurso = true;
  try {
    n = Math.max(3, Math.min(10, parseInt(n, 10) || 6));
    await tgTexto("🎬 Rastreando las ultimas 48h para proponerte videos...");
    var titulares = await recogerNoticias(true);
    if (!titulares.length) { await tgTexto("No he podido leer ningun feed ahora mismo. Prueba en unos minutos."); return; }

    // El reparto ya va equilibrado por medio (una vuelta por feed antes de repetir).
    var lista = titulares.slice(0, 120);
    var ahora = Date.now();
    var resumen = lista.map(function(t, i) {
      var h = Math.max(0, Math.round((ahora - t.ts) / 3600000));
      var sn = (t.rss || "").slice(0, 140);
      return "[" + (i + 1) + "] (" + t.medio + ", hace " + h + "h) " + t.titulo + (sn ? " — " + sn : "");
    }).join("\n");

    var fecha = new Date().toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" });
    var res = await callClaude(
      "Eres el editor de propuestas de video de GeoVision para el periodico El Debate. JSON valido unicamente.",
      "Fecha: " + fecha + ".\n\nLINEA EDITORIAL DEL PERIODICO (condiciona el enfoque y el vocabulario, NUNCA los hechos): " + LINEA_DEBATE + "\n\n" +
      "Titulares de las ultimas 48h:\n" + resumen + "\n\n" +
      "TAREA: propon los " + n + " mejores temas para un video explicativo de MENOS DE 2 MINUTOS con mapa animado, para las secciones Internacional (o Cultura, solo si tiene dimension geopolitica clara).\n" +
      "CRITERIOS:\n" +
      "1. Que se entienda mejor CON UN MAPA y admita contexto: territorio, fronteras, rutas, alianzas, despliegues, recursos.\n" +
      "2. Hechos con consecuencias reales, no declaraciones ni opinion ni rumores. Un hecho que cubran varios medios distintos es mejor candidato que uno de un solo medio.\n" +
      "3. Relevancia para el lector espanol y europeo, sin ocultar un hecho mayor solo porque no encaje con la linea.\n" +
      "4. Variedad: no repitas el mismo conflicto en mas de dos propuestas; mezcla regiones.\n" +
      "5. No inventes datos: usa solo lo que dicen los titulares y sus resumenes.\n\n" +
      "FORMATO. Un objeto por propuesta, ordenadas de mejor a peor. Claves cortas:\n" +
      "- 'i': numero del titular principal.\n" +
      "- 'f': array con los numeros de TODOS los titulares que cubren ese mismo hecho (incluido el principal).\n" +
      "- 'sec': Internacional o Cultura.\n" +
      "- 't': titulo atractivo para el video (maximo 12 palabras).\n" +
      "- 'g': gancho, una frase con que ha pasado (maximo 30 palabras).\n" +
      "- 'a': angulo, por que contarlo ahora y por donde entrar en menos de 2 minutos (maximo 35 palabras).\n" +
      "- 'm': que mostraria el mapa (maximo 15 palabras).\n" +
      "- 'vig': cuanto aguanta como tema: 'hoy', '2-3 dias' o '1 semana'.\n\n" +
      "No incluyas URLs ni nombres de medio: solo numeros. Responde unicamente con el JSON.\n\n" +
      "{\"v\":[{\"i\":12,\"f\":[12,31],\"sec\":\"Internacional\",\"t\":\"...\",\"g\":\"...\",\"a\":\"...\",\"m\":\"...\",\"vig\":\"2-3 dias\"}]}",
      { modelo: "bueno", maxTokens: 3500, etiqueta: "videos" }
    );
    var coste = ultimoCosteLlamada;

    var propuestas = [];
    (res.v || res.videos || []).forEach(function(c) {
      var principal = lista[(parseInt(c.i, 10) || 0) - 1];
      if (!principal) { console.warn("Videos: indice fuera de rango " + c.i); return; }
      var vistos = {}, fuentes = [];
      (Array.isArray(c.f) ? c.f : [c.i]).concat([c.i]).forEach(function(num) {
        var t = lista[(parseInt(num, 10) || 0) - 1];
        if (t && !vistos[t.medio]) { vistos[t.medio] = true; fuentes.push(t); }
      });
      propuestas.push({ c: c, principal: principal, fuentes: fuentes.slice(0, 4), nMedios: fuentes.length });
    });
    propuestas = propuestas.slice(0, n);
    if (!propuestas.length) { await tgTexto("No he conseguido sacar propuestas validas esta vez. Prueba otra vez con /videos."); return; }

    await tgTextoSeguro("🎬 *" + propuestas.length + " propuestas de video* (ultimas 48h)\nReenvia la que quieras al grupo de El Debate, o pega el titulo y el gancho en el taller (Explicacion de noticia). Cada una va en su propio mensaje.");
    for (var k = 0; k < propuestas.length; k++) {
      var p = propuestas[k], c = p.c;
      var vig = ["hoy", "2-3 dias", "1 semana"].indexOf(c.vig) >= 0 ? c.vig : "2-3 dias";
      var sec = c.sec === "Cultura" ? "Cultura" : "Internacional";
      var enlaces = p.fuentes.map(function(t) {
        return t.link ? "[" + mdSeguro(t.medio) + "](" + t.link.replace(/\(/g, "%28").replace(/\)/g, "%29") + ")" : mdSeguro(t.medio);
      }).join(" · ");
      var aviso = p.nMedios < 2 ? "\n⚠️ _Solo un medio la recoge: verificala antes de proponerla._" : "";
      var txt = "*" + (k + 1) + "/" + propuestas.length + " · " + mdSeguro(c.t || p.principal.titulo) + "*\n" +
        sec + " · aguanta: " + vig + " · " + p.nMedios + (p.nMedios === 1 ? " medio" : " medios") + "\n\n" +
        mdSeguro(c.g) + "\n\n" +
        "*Angulo:* " + mdSeguro(c.a) + "\n" +
        "🗺 *Mapa:* " + mdSeguro(c.m) + "\n\n" +
        "Fuentes: " + enlaces + aviso;
      await tgTextoSeguro(txt);
    }
    try { await guardarCoste(); } catch (e) {}
    console.log("Videos: " + propuestas.length + " propuestas enviadas · coste $" + coste.toFixed(4));
  } catch (e) {
    console.error("Error /videos: " + e.message);
    await tgTexto("Error al preparar las propuestas: " + mdSeguro(e.message).slice(0, 150));
  } finally { videosEnCurso = false; }
}

// manual = true cuando lo pide Jaime con /ahora: analiza a cualquier hora y siempre contesta con el resultado.
async function cicloActualizacion(manual) {
  manual = manual === true;
  if (cicloEnCurso) {
    if (Date.now() - cicloInicio > MAX_CICLO_MS) {
      console.warn("Ciclo anterior colgado (" + Math.round((Date.now() - cicloInicio) / 60000) +
        " min). Se desbloquea y se lanza uno nuevo.");
      cicloEnCurso = false;
    } else {
      console.log("Ciclo en curso, se omite este disparo");
      if (manual) await tgTexto("Ya hay un analisis en marcha. Si encuentra algo, llegara en unos minutos.");
      return;
    }
  }
  cicloEnCurso = true;
  cicloInicio = Date.now();
  costeCiclo = 0;
  console.log("Iniciando ciclo...");
  try {
    // Tras mas de 5 h sin ronda (p. ej. si el servidor ha estado parado), barrido amplio: mas margen de titulares y de senales.
    var ultimoCiclo = Number(await redisGet("ultimo_ciclo", 0));
    var amplio = Date.now() - ultimoCiclo > 5 * 3600000;
    var opc = amplio ? { maxTitulares: 100, maxCandidatos: 16, maxFinal: 10 } : { maxTitulares: 60, maxCandidatos: 10, maxFinal: 5 };
    if (amplio) console.log("Barrido amplio: mas de 5 h sin ronda.");

    var titulares = await recogerNoticias();
    console.log("Titulares nuevos: " + titulares.length);
    if (titulares.length === 0) {
      console.log("Sin titulares nuevos desde el ciclo anterior. Se omite el analisis (coste $0).");
      await redisSet("ultimo_ciclo", Date.now());
      if (manual) await tgTexto("Analisis terminado: no hay titulares nuevos desde la ultima revision.");
      return;
    }
    var nuevos = titulares;
    titulares = await cribarTitulares(nuevos, opc.maxTitulares);

    ultimoEmbudo = { recogidos: ultimoEmbudo.recogidos, feedsOk: ultimoEmbudo.feedsOk,
                     feedsKo: ultimoEmbudo.feedsKo, ts: Date.now() };
    var enviadas = await analizarYEnviar(titulares, opc);
    // Lo que ya ha pasado por el analisis no se vuelve a analizar en la siguiente ronda.
    await marcarAnalizados(nuevos);
    ultimoEmbudo.enviadas = enviadas || 0;
    await redisSet("embudo", ultimoEmbudo);
    await redisSet("ultimo_ciclo", Date.now());
    if (enviadas > 0) await redisSet("ultimo_envio", Date.now());

    var acumulado = await guardarCoste();
    var e = ultimoEmbudo;
    console.log("EMBUDO: " + (e.recogidos || 0) + " recogidos -> " + (e.analizados || 0) +
      " analizados -> " + (e.candidatos || 0) + " candidatos -> " + (e.trasDedup || 0) +
      " tras dedup -> " + (e.conFuentes || 0) + " con fuente -> " + (e.redactadas || 0) +
      " redactadas -> " + (e.enviadas || 0) + " enviadas" +
      (e.sinFuentes ? " (" + e.sinFuentes + " caidas por falta de fuente legible)" : ""));
    await anotarSalud("la revision agrupada", null);
    console.log("Ciclo completado (" + (enviadas || 0) + " enviadas) · coste $" +
      costeCiclo.toFixed(4) + " · acumulado $" + acumulado.toFixed(3));
    if (manual) await tgTexto(enviadas > 0
      ? "Analisis terminado: " + enviadas + (enviadas === 1 ? " noticia enviada." : " noticias enviadas.")
      : "Analisis terminado: ninguna noticia ha pasado los filtros (titulares nuevos revisados: " + nuevos.length + ").");
  } catch (e) {
    console.error("Error ciclo: " + e.message);
    if (!manual) await anotarSalud("la revision agrupada", e.message, 1);
    if (manual) { try { await tgTextoSeguro("El analisis ha fallado: " + e.message.slice(0, 120)); } catch (e3) {} }
    ultimoEmbudo.error = e.message.slice(0, 120);
    ultimoEmbudo.ts = ultimoEmbudo.ts || Date.now();
    try { await redisSet("embudo", ultimoEmbudo); } catch (e2) {}
  }
  finally { cicloEnCurso = false; }
}

// ── Vigilancia continua ───────────────────────────────────────────────────────
// Cada pocos minutos se miran los medios (gratis). Solo si hay titulares nuevos, Haiku los puntua (decimas de centimo) y dice
// si alguno es un hecho mayor. Un hecho mayor se analiza en el momento; lo demas espera a la revision agrupada (/frecuencia).
var VIGILA_MIN = 5;                    // minutos entre miradas
var AVISO_SEPARACION_MS = 15 * 60000;  // como minimo, entre dos analisis inmediatos
var AVISOS_DIA = 16;                   // analisis inmediatos por dia, como mucho
var TOPE_DIA_USD = 3;                  // pasado este gasto diario no hay mas analisis inmediatos (la revision agrupada sigue)
var vigilando = false;
var intentados = {};                   // titulares que ya dispararon un analisis inmediato
var ultimaMirada = 0;

async function vigilar() {
  if (vigilando || cicloEnCurso) return;
  vigilando = true;
  try {
    await actualizarFeeds();
    ultimaMirada = Date.now();
    if ((await redisGet("vigilancia", "on")) === "off") return;
    // Tras un paron largo, primero el barrido amplio del ciclo normal.
    if (cicloEnCurso || Date.now() - Number(await redisGet("ultimo_ciclo", 0)) > 7 * 3600000) return;

    var vistos = await redisGet("analizados", {});
    vistos = vistos && typeof vistos === "object" ? vistos : {};
    var pendientes = [];
    RSS_FEEDS.forEach(function(f) {
      var items = (estadoFeeds[f.name] || { items: {} }).items;
      Object.keys(items).forEach(function(k) {
        if (!vistos[k] && items[k].link && items[k].ts > Date.now() - 4 * 3600000) pendientes.push(items[k]);
      });
    });
    pendientes.sort(function(a, b) { return b.ts - a.ts; });
    var nuevos = pendientes.filter(function(t) { return typeof t.p !== "number"; }).slice(0, 120);
    if (!nuevos.length) return;
    var fuertes = pendientes.filter(function(t) { return t.p >= 7; }).slice(0, 30);
    var lista = nuevos.concat(fuertes);
    var contado = (await getHistorialEnviadas()).slice(-40).map(function(h) { return "- " + String(h.tema || h.titular).slice(0, 160); }).join("\n");

    var r = await callClaude(
      "Eres analista geopolitico de guardia. Puntuas titulares y detectas hechos mayores. JSON valido unicamente.",
      "YA CONTADO por el radar (no es nuevo):\n" + (contado || "- nada") + "\n\n" +
      "TITULARES:\n" + lista.map(function(t, i) { return "[" + (i + 1) + "] (" + t.medio + ") " + t.titulo; }).join("\n") + "\n\n" +
      "1. 'p': puntua de 0 a 10 el interes geopolitico (consecuencias reales para Estados, conflictos, alianzas, seguridad, economia internacional). Ruido, sucesos locales, deportes, famosos, opinion: 0-2. Mismo criterio para todas las regiones y todos los bandos. Pon solo los que tengan 5 o mas.\n" +
      "2. 'u': HECHOS MAYORES que no pueden esperar dos horas: un ataque de gran alcance, el inicio o el fin de una guerra o una tregua, un golpe de Estado, la muerte o caida de un dirigente, un acuerdo o una ruptura entre Estados. Solo hechos ya ocurridos y concretos; nunca declaraciones, analisis, previsiones ni novedades menores de algo que esta en YA CONTADO. Lo normal es que no haya ninguno: lista vacia. Por cada hecho, un grupo con los numeros de TODOS los titulares que lo cuentan, aunque esten en otro idioma.\n\n" +
      "Responde solo con el JSON en una linea: {\"p\":{\"3\":8,\"17\":6},\"u\":[[3,17]]}",
      { modelo: "rapido", maxTokens: 6000, etiqueta: "vigilancia" }
    );
    await guardarCoste();
    await anotarSalud("la vigilancia de titulares", null);
    // Una respuesta cortada no se da por buena: se repite en la siguiente mirada.
    if (r._cortada) return;
    nuevos.forEach(function(t, i) { var v = Number((r.p || {})[String(i + 1)]); t.p = isFinite(v) ? Math.max(0, Math.min(10, v)) : 0; });

    var grupos = (Array.isArray(r.u) ? r.u : []).map(function(g) {
      return (Array.isArray(g) ? g : [g]).map(function(n) { return lista[(parseInt(n, 10) || 0) - 1]; }).filter(Boolean);
    }).filter(function(g) {
      var medios = {}, sinIntentar = {}, max = 0, previo = false;
      g.forEach(function(t) {
        medios[t.medio] = true; max = Math.max(max, t.p || 0);
        if (intentados[claveTitular(t)]) previo = true; else sinIntentar[t.medio] = true;
      });
      // Lo cuentan dos medios o mas, o es de maxima importancia. Si ya se intento, hacen falta dos medios nuevos.
      return (Object.keys(medios).length >= 2 || max >= 9) && (!previo || Object.keys(sinIntentar).length >= 2);
    });
    if (grupos.length) await analisisInmediato(grupos, pendientes);
  } catch (e) {
    console.warn("Vigilancia: " + e.message);
    await anotarSalud("la vigilancia de titulares", e.message, 3);
  } finally { vigilando = false; }
}

async function analisisInmediato(grupos, pendientes) {
  var av = await redisGet("avisos_dia", null);
  if (!av || av.dia !== fechaMadrid()) av = { dia: fechaMadrid(), n: 0, ts: 0 };
  if (cicloEnCurso || av.n >= AVISOS_DIA || Date.now() - av.ts < AVISO_SEPARACION_MS) return;
  if ((await guardarCoste()) >= TOPE_DIA_USD) { console.log("Vigilancia: tope de gasto del dia; espera a la revision agrupada."); return; }
  if (cicloEnCurso) return;
  cicloEnCurso = true; cicloInicio = Date.now(); costeCiclo = 0;
  try {
    av.n++; av.ts = Date.now();
    await redisSet("avisos_dia", av);
    var soloCon = {}, urgentes = [];
    grupos.slice(0, 3).forEach(function(g) { g.forEach(function(t) {
      if (soloCon[normalizarUrl(t.link)]) return;
      soloCon[normalizarUrl(t.link)] = true; intentados[claveTitular(t)] = Date.now(); urgentes.push(t);
    }); });
    Object.keys(intentados).forEach(function(k) { if (intentados[k] < Date.now() - 48 * 3600000) delete intentados[k]; });
    console.log("Hecho mayor detectado: " + urgentes[0].titulo.slice(0, 90) + " (" + urgentes.length + " titulares)");
    // Se acompana de los demas titulares de interes para que la seleccion encuentre mas fuentes del mismo hecho.
    var resto = pendientes.filter(function(t) { return t.p >= 5 && !soloCon[normalizarUrl(t.link)]; });
    var opc = { maxTitulares: 60, maxCandidatos: 10, maxFinal: 3, soloCon: soloCon };
    ultimoEmbudo = { recogidos: pendientes.length, ts: Date.now(), inmediato: true,
      feedsOk: RSS_FEEDS.filter(function(f) { return estadoFeeds[f.name] && estadoFeeds[f.name].ok; }).length,
      feedsKo: RSS_FEEDS.filter(function(f) { return estadoFeeds[f.name] && !estadoFeeds[f.name].ok; }).length };
    var enviadas = await analizarYEnviar(urgentes.concat(resto), opc);
    // Lo usado (o ya contado) no se repite; si no se pudo verificar, queda para la revision agrupada.
    if (enviadas > 0 || opc.todoRepetido) {
      await marcarAnalizados(urgentes.concat(resto).filter(function(t) { var u = normalizarUrl(t.link); return soloCon[u] || (opc.usadas || {})[u]; }));
    }
    if (enviadas > 0) await redisSet("ultimo_envio", Date.now());
    ultimoEmbudo.enviadas = enviadas || 0;
    await redisSet("embudo", ultimoEmbudo);
    console.log("Analisis inmediato: " + (enviadas || 0) + " enviadas · coste $" + costeCiclo.toFixed(4) + " · acumulado $" + (await guardarCoste()).toFixed(3));
  } catch (e) {
    console.error("Error en el analisis inmediato: " + e.message);
  } finally { cicloEnCurso = false; }
}

async function arrancarIntervalo() {
  if (intervalHandle) clearInterval(intervalHandle);
  var mins = await getFrecuencia();
  console.log("Intervalo: " + mins + " min");
  intervalHandle = setInterval(cicloActualizacion, mins * 60000);
}

// ── Comandos ──────────────────────────────────────────────────────────────────
// ── Resumen de la noche (/noche) ──────────────────────────────────────────────
// Sale de las senales ya verificadas y enviadas: no vuelve a llamar a la IA, asi que no gasta ni puede anadir nada nuevo.
async function enviarBloques(bloques) {
  var msg = "";
  for (var i = 0; i < bloques.length; i++) {
    if (msg && msg.length + bloques[i].length > 3700) { await tgTextoSeguro(msg); msg = ""; }
    msg += (msg ? "\n\n" : "") + bloques[i];
  }
  if (msg) await tgTextoSeguro(msg);
}

function fuentesMd(l) {
  return (l || []).slice(0, 4).map(function(f) { return f.u ? "[" + mdSeguro(f.n) + "](" + f.u + ")" : mdSeguro(f.n); }).join(" · ");
}

async function enviarNoticiasDelDia(noticias) {
  await enviarBloques(["🌍 *Las noticias del día*"].concat(noticias.map(function(n, k) {
    var f = fuentesMd(n.s);
    return "*" + (k + 1) + ". " + mdSeguro(n.t) + "*\n" + mdSeguro(n.x) +
      (n.y ? "\n_Por qué importa:_ " + mdSeguro(n.y) : "") +
      (n.u ? "\n[Pieza en la web](" + n.u + ")" : "") + (f ? "\nFuentes: " + f : "");
  })));
}

async function resumenNoche(horas) {
  var ahora = Date.now(), desde;
  if (horas) desde = ahora - horas * 3600000;
  else {
    // Desde las 0:00 de hoy, hora de Madrid.
    var hms = new Date(ahora).toLocaleTimeString("en-GB", { timeZone: "Europe/Madrid", hourCycle: "h23" }).split(":").map(Number);
    desde = ahora - (hms[0] * 3600 + hms[1] * 60 + hms[2]) * 1000;
  }
  var l = await redisGet("senales_recientes", []);
  l = (Array.isArray(l) ? l : []).filter(function(x) { return Date.parse(x.f) >= desde; })
    .sort(function(a, b) { return (Number(b.n) || 7) - (Number(a.n) || 7) || Date.parse(b.f) - Date.parse(a.f); });
  var rango = horas ? "en las últimas " + horas + " horas" : "desde las 0:00";
  if (!l.length) {
    await tgTextoSeguro("🌙 *Resumen de la noche*\n\nEl radar no ha enviado ninguna noticia " + rango + "." + (horas ? "" : " Para mirar más atrás: /noche 10 (últimas 10 horas)."));
  } else {
    // Las ocho mas importantes, explicadas; el resto, solo el titular.
    var bloques = ["🌙 *Resumen de la noche*\n" + l.length + (l.length === 1 ? " noticia " : " noticias ") + rango + ", de más a menos importante"];
    l.slice(0, 8).forEach(function(x) {
      var t = TIPOS[x.k] || TIPOS.desarrollo;
      bloques.push(t.e + " *" + mdSeguro(x.t) + "*\n" + mdSeguro(x.x) + (x.dudas ? "\n⚠️ Las fuentes no coinciden: " + mdSeguro(x.dudas) : ""));
    });
    if (l.length > 8) bloques.push("*También*\n" + l.slice(8, 30).map(function(x) { return "· " + mdSeguro(x.t); }).join("\n"));
    await enviarBloques(bloques);
  }
  if (horas) return;
  var hoy = await redisGet("hoy_publicado", null);
  if (hoy && hoy.fecha === fechaMadrid() && Array.isArray(hoy.noticias) && hoy.noticias.length) await enviarNoticiasDelDia(hoy.noticias);
  else if ((await redisGet("hoy_fecha", "")) === fechaMadrid()) await tgTextoSeguro("🌍 Hoy no hay noticias del día guardadas. Puedes prepararlas con /hoy.");
  else {
    await redisSet("noche_pedida", fechaMadrid());
    await tgTextoSeguro("🌍 Las noticias del día se preparan a partir de las " + HORA_HOY + ":00. En cuanto estén, te las mando aquí redactadas.");
  }
}

async function procesarComando(texto) {
  var p = texto.trim().split(" ");
  var cmd = p[0].toLowerCase();
  if (cmd === "/estado") {
    var freq = await getFrecuencia();
    var segs = await getSeguimientos();
    var ult = await redisGet("ultimo_ciclo", 0);
    var ultEnv = await redisGet("ultimo_envio", 0);
    var historial = await getHistorialEnviadas();
    function hace(t) {
      if (!t) return "nunca";
      var m = Math.round((Date.now() - t) / 60000);
      return m < 60 ? m + " min" : Math.floor(m / 60) + "h " + (m % 60) + "min";
    }
    var avs = await redisGet("avisos_dia", null);
    await tgTexto("*Estado*\n🟢 ACTIVO\nVigilancia: " + ((await redisGet("vigilancia", "on")) === "off" ? "apagada" : "cada " + VIGILA_MIN + " min (ultima mirada: " + hace(ultimaMirada) + ")") +
      "\nAnalisis inmediatos hoy: " + (avs && avs.dia === fechaMadrid() ? avs.n : 0) + " de " + AVISOS_DIA +
      "\nSeleccion: " + ((await redisGet("modelo_seleccion", "haiku")) === "sonnet" ? "Sonnet" : "Haiku") +
      "\nRevision agrupada: cada " + freq + " min\nUltima revision: " + hace(ult) +
      "\nUltimo envio: " + hace(ultEnv) +
      (cicloEnCurso ? "\n⏳ Ciclo ejecutandose ahora" : "") +
      "\nNoticias en historial (72h): " + historial.length +
      "\nRadar de la web: " + (GV_WEB_URL && GV_RADAR_CLAVE ? "conectado a " + GV_WEB_URL.replace(/^https?:\/\//, "") : "sin configurar (faltan GV_WEB_URL o GV_RADAR_CLAVE en Render)") +
      "\n\n*Seguimientos:*\n" + segs.map(function(s) { return "• " + s; }).join("\n"));
  } else if (cmd === "/apagar") {
    await tgTexto("🔴 Suspendiendo servidor...");
    var ok = await suspenderServidor();
    if (!ok) await tgTexto("Error al suspender.");
  } else if (cmd === "/encender") {
    await tgTexto("🟢 Sistema *encendido*.");
    cicloEnCurso = false;
    await arrancarIntervalo();
    setTimeout(cicloActualizacion, 1000);
  } else if (cmd === "/frecuencia") {
    var mins = parseInt(p[1]);
    if (!mins || mins < 10 || mins > 360) { await tgTexto("Uso: /frecuencia [10-360]"); }
    else { await redisSet("frecuencia_min", mins); await arrancarIntervalo(); await tgTexto("Frecuencia: *" + mins + " min*"); }
  } else if (cmd === "/vigilancia") {
    var vg = (p[1] || "").toLowerCase();
    if (vg !== "on" && vg !== "off") { await tgTexto("Uso: /vigilancia on  o  /vigilancia off"); }
    else { await redisSet("vigilancia", vg); await tgTexto("Vigilancia continua: *" + (vg === "on" ? "encendida" : "apagada") + "*"); }
  } else if (cmd === "/seleccion") {
    var ms = (p[1] || "").toLowerCase();
    if (ms !== "haiku" && ms !== "sonnet") { await tgTexto("Uso: /seleccion haiku  o  /seleccion sonnet"); }
    else { await redisSet("modelo_seleccion", ms); await tgTexto("Las noticias las elige ahora: *" + ms + "*"); }
  } else if (cmd === "/seguimiento") {
    var accion = p[1] ? p[1].toLowerCase() : "";
    var nombre = p.slice(2).join(" ");
    var segs = await getSeguimientos();
    if (accion === "add" && nombre) {
      if (segs.indexOf(nombre) === -1) { segs.push(nombre); await redisSet("seguimientos", segs); await tgTexto("Añadido: *" + nombre + "*"); }
      else await tgTexto("Ya existe.");
    } else if (accion === "remove" && nombre) {
      var idx = segs.findIndex(function(s) { return s.toLowerCase() === nombre.toLowerCase(); });
      if (idx !== -1) { segs.splice(idx, 1); await redisSet("seguimientos", segs); await tgTexto("Eliminado: *" + nombre + "*"); }
      else await tgTexto("No encontrado.");
    } else if (accion === "list") {
      await tgTexto("*Seguimientos:*\n" + segs.map(function(s) { return "• " + s; }).join("\n"));
    } else { await tgTexto("/seguimiento list\n/seguimiento add [nombre]\n/seguimiento remove [nombre]"); }
  } else if (cmd === "/historial") {
    var historial = await getHistorialEnviadas();
    if (historial.length === 0) { await tgTexto("Historial vacio."); }
    else { await tgTexto("*Noticias enviadas (72h):*\n" + historial.map(function(h, i) { return (i+1) + ". " + h.tema; }).join("\n")); }
  } else if (cmd === "/embudo") {
    var e = await redisGet("embudo", null);
    if (!e) { await tgTexto("Aun no hay datos del embudo. Lanza /ahora y vuelve a probar."); }
    else {
      var mins = e.ts ? Math.round((Date.now() - e.ts) / 60000) : "?";
      await tgTexto("*" + (e.inmediato ? "Ultimo analisis inmediato" : "Ultima revision") + "* (hace " + mins + " min)\n" +
        "Feeds: " + (e.feedsOk || 0) + " ok / " + (e.feedsKo || 0) + " con error\n" +
        "Titulares recogidos: " + (e.recogidos || 0) + "\n" +
        "Analizados por Claude: " + (e.analizados || 0) + "\n" +
        "Candidatos: " + (e.candidatos || 0) + "\n" +
        "Tras deduplicacion: " + (e.trasDedup || 0) + "\n" +
        "Con fuente legible: " + (e.conFuentes || 0) +
        (e.sinFuentes ? " (" + e.sinFuentes + " caidas)" : "") + "\n" +
        "Redactadas: " + (e.redactadas || 0) + "\n" +
        "*Enviadas: " + (e.enviadas || 0) + "*" +
        (e.error ? "\n\n⚠️ El ciclo fallo: " + e.error : ""));
    }
  } else if (cmd === "/coste") {
    await guardarCoste();
    var hoy = await redisGet("coste_dia", 0);
    var dia = await redisGet("coste_dia_fecha", "");
    await tgTexto("*Coste API*\nAcumulado (" + (dia || "hoy") + "): *$" + Number(hoy).toFixed(3) + "*\n" +
      "Proyeccion mensual: ~$" + (Number(hoy) * 30).toFixed(1) + "\n\n" +
      "_El detalle por llamada esta en los logs de Render._");
  } else if (cmd === "/diag") {
    var lineas = [];
    var rawUrl = process.env.UPSTASH_REDIS_REST_URL || "";
    var rawTok = process.env.UPSTASH_REDIS_REST_TOKEN || "";
    lineas.push("URL definida: " + (rawUrl ? "SI" : "NO"));
    lineas.push("TOKEN definido: " + (rawTok ? "SI (" + rawTok.length + " chars)" : "NO"));
    lineas.push("Protocolo: " + (rawUrl.split("://")[0] || "ninguno"));
    lineas.push("Host: " + rawUrl.replace(/^[a-z]+:\/\//i, "").split("/")[0]);
    if (/\s/.test(rawUrl) || /\s/.test(rawTok)) lineas.push("OJO: hay espacios en URL o TOKEN");
    if (rawUrl.indexOf("https://") !== 0) lineas.push("OJO: la URL no empieza por https://");

    function detalle(e) {
      var c = e && e.cause;
      if (!c) return e.message;
      return e.message + " | causa: " + (c.code || c.message || String(c));
    }

    // Prueba directa contra el endpoint REST, sin pasar por el SDK
    try {
      var r = await axios.get(rawUrl.replace(/\/+$/, "") + "/get/diag_probe", {
        headers: { Authorization: "Bearer " + rawTok }, timeout: 8000
      });
      lineas.push("HTTP directo: " + r.status + " OK");
    } catch (e) {
      lineas.push("HTTP directo: " + (e.response ? "status " + e.response.status : detalle(e)));
    }

    try {
      var marca = "test_" + Date.now();
      await getRedis().set("diag_test", { marca: marca, ts: Date.now() }, { ex: 120 });
      var leido = await getRedis().get("diag_test");
      if (typeof leido === "string") { try { leido = JSON.parse(leido); } catch (e2) {} }
      lineas.push("SDK escritura/lectura: " + (leido && leido.marca === marca ? "OK" : "FALLA"));
    } catch (e) {
      lineas.push("SDK ERROR: " + detalle(e));
    }

    try {
      var bruto = await getRedis().get("historial_noticias");
      lineas.push("historial_noticias: " + (bruto === null || bruto === undefined
        ? "no existe"
        : typeof bruto + ", " + (Array.isArray(bruto) ? bruto.length + " items" : String(bruto).length + " chars")));
    } catch (e) {
      lineas.push("historial ERROR: " + detalle(e));
    }
    await tgTexto("*Diagnostico Redis*\n" + lineas.join("\n"));
  } else if (cmd === "/ahora") {
    await tgTexto("Lanzando analisis... Te aviso cuando termine (puede tardar unos minutos).");
    setTimeout(function() { cicloActualizacion(true); }, 500);
  } else if (cmd === "/videos") {
    await proponerVideos(p[1]);
  } else if (cmd === "/fuentes") {
    await tgTexto("Probando las fuentes...");
    var ok = [], mal = [];
    for (var fi = 0; fi < RSS_FEEDS.length; fi++) {
      var fd = RSS_FEEDS[fi], via = "";
      try {
        var px = null;
        try { px = await leerFeed(fd.url); } catch (e1) { if (!fd.alt) throw e1; }
        if (fd.alt && (!px || !(px.items || []).length)) { px = await leerFeed(fd.alt); via = " (vía alternativa)"; }
        var n = (px.items || []).filter(function(it) { var d = Date.parse(it.isoDate || it.pubDate || ""); return !d || Date.now() - d < 48 * 3600000; }).length;
        (n ? ok : mal).push(mdSeguro(fd.name) + ": " + (n ? n + " de las últimas 48 h" + via : "responde pero sin noticias recientes"));
      } catch (e) {
        mal.push(mdSeguro(fd.name) + ": " + mdSeguro(e.response ? "error " + e.response.status : e.message).slice(0, 60));
      }
    }
    await tgTexto("*Fuentes que fallan (" + mal.length + "):*\n" + (mal.join("\n") || "ninguna") +
      "\n\n*Funcionan (" + ok.length + "):*\n" + ok.join("\n"));
  } else if (cmd === "/noche") {
    var nh = parseInt(p[1], 10);
    await resumenNoche(nh > 0 ? Math.min(nh, 48) : 0);
  } else if (cmd === "/hoy") {
    await tgTexto("Preparando «Hoy en el mundo»...");
    publicarHoy(true).catch(function(e) { console.error("Hoy: " + e.message); });
  } else if (cmd === "/ayuda") {
    await tgTexto("*Comandos:*\n/estado\n/apagar\n/encender\n/frecuencia [min] - revision agrupada\n/vigilancia on/off\n/seleccion haiku/sonnet\n/seguimiento list/add/remove\n/historial\n/embudo\n/coste\n/diag\n/ahora\n/noche - resumen de la noche y noticias del día (/noche 10: últimas 10 horas)\n/videos [n] - propuestas de video para El Debate\n/hoy - rehace ahora «Hoy en el mundo»\n/fuentes - comprueba qué medios fallan\n/ayuda");
  }
}

// ── Webhook ───────────────────────────────────────────────────────────────────
app.post("/webhook", async function(req, res) {
  res.sendStatus(200);
  var body = req.body;
  if (!body) return;
  if (body.callback_query) {
    var cb = body.callback_query;
    await tgReq("answerCallbackQuery", { callback_query_id: cb.id });
    var chatId = cb.message && cb.message.chat && cb.message.chat.id;
    var msgId = cb.message && cb.message.message_id;
    if (String(chatId) !== String(TELEGRAM_CHAT_ID)) return;
    var data = cb.data || "";
    if (data.startsWith("ver_")) {
      var nid = data.replace("ver_", "");
      var noticia = noticiasCache[nid];
      if (noticia) { await expandirNoticia(noticia, chatId, msgId, nid); }
      else { await tgReq("answerCallbackQuery", { callback_query_id: cb.id, text: "Noticia no disponible. Usa /ahora.", show_alert: true }); }
    } else if (data.startsWith("cerrar_")) {
      var nid = data.replace("cerrar_", "");
      var noticia = noticiasCache[nid];
      if (noticia) await cerrarNoticia(noticia, chatId, msgId, nid);
    } else if (data.startsWith("del_")) {
      var nid = data.replace("del_", "");
      delete noticiasCache[nid];
      await tgReq("deleteMessage", { chat_id: chatId, message_id: msgId });
    } else if (data.startsWith("qr_")) {
      // Quita la señal de la web y borra el mensaje: para cuando algo ha salido mal.
      var ok = await quitarDelRadar(data.replace("qr_", ""));
      await olvidarSenalReciente(data.replace("qr_", ""));
      if (ok) { await tgReq("deleteMessage", { chat_id: chatId, message_id: msgId }); }
      else { await tgTexto("⚠️ No se pudo quitar la señal del radar de la web. Inténtalo de nuevo en un rato."); }
    }
    return;
  }
  var msg = body.message;
  if (!msg || !msg.text) return;
  if (String(msg.chat.id) !== String(TELEGRAM_CHAT_ID)) return;
  if (msg.text.startsWith("/")) procesarComando(msg.text).catch(function(e) { console.error("Cmd: " + e.message); });
});

// ── Que el radar no se duerma, y que avise si falla ───────────────────────────
// El plan gratuito de Render duerme el servicio a los 15 minutos sin visitas, y desde finales de 2026 a veces
// bloquea los avisos de Telegram que deberian despertarlo. Por eso el servidor se visita a si mismo.
var URL_PUBLICA = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
var VISITA_MIN = 5;
var ID_ARRANQUE = crypto.randomBytes(6).toString("hex");
var averias = {};   // tipo -> { seguidas, avisado }

// Avisa por Telegram cuando algo falla varias veces seguidas, una sola vez, y otra cuando se recupera.
async function anotarSalud(tipo, error, umbral) {
  var a = averias[tipo] || (averias[tipo] = { seguidas: 0, avisado: false });
  if (!error) {
    var estaba = a.avisado;
    a.seguidas = 0; a.avisado = false;
    if (estaba) await tgTextoSeguro("✅ Radar recuperado: " + tipo + " vuelve a funcionar.");
    return;
  }
  a.seguidas++;
  if (a.seguidas >= umbral && !a.avisado) {
    a.avisado = true;
    await tgTextoSeguro("⚠️ El radar tiene un problema y puede que no te lleguen noticias.\nFalla: " + tipo + "\nMotivo: " + String(error).slice(0, 200));
  }
}

async function visitarse() {
  if (!URL_PUBLICA) return;
  var fallo = null;
  try {
    var r = await axios.get(URL_PUBLICA + "/?vivo=" + Date.now(), { timeout: 30000 });
    if (!r.data || r.data.status !== "on") fallo = "respuesta inesperada de Render";
  } catch (e) { fallo = e.message; }
  if (fallo) console.warn("Visita propia: " + fallo);
  // Dos fallos seguidos son 10 minutos: queda margen antes de que Render lo duerma.
  await anotarSalud("mantener despierto el servidor", fallo && (fallo + ". Abre " + URL_PUBLICA + " en el navegador para mantenerlo activo."), 2);
}

async function latido() {
  await redisSet("latido", Date.now());
}

// Al arrancar: si ha estado parado, lo dice. Asi un paron nunca pasa desapercibido.
async function avisarSiEstuvoParado() {
  var ult = Number(await redisGet("latido", 0));
  await redisSet("arranque", ID_ARRANQUE);
  await latido();
  var min = Math.round((Date.now() - ult) / 60000);
  if (!ult || min < 20) return;
  var dur = min < 60 ? min + " min" : Math.floor(min / 60) + " h " + (min % 60) + " min";
  await tgTextoSeguro("⚠️ El radar ha estado parado " + dur + ". Ya funciona y estoy revisando lo publicado mientras tanto.");
}

// Render avisa antes de apagar el servidor. En una actualizacion ya hay otro en marcha y no se dice nada.
var apagandose = false;
process.on("SIGTERM", async function() {
  if (apagandose) return;
  apagandose = true;
  console.log("SIGTERM: Render apaga este servidor");
  setTimeout(function() { process.exit(0); }, 12000);
  try {
    if ((await redisGet("arranque", ID_ARRANQUE)) === ID_ARRANQUE) {
      await tgTextoSeguro("🔴 Render está apagando el radar: dejarás de recibir noticias.\nPara encenderlo, abre este enlace y espera un minuto: " + URL_PUBLICA);
    }
  } catch (e) { console.error("Aviso de apagado: " + e.message); }
  process.exit(0);
});

// ── Init ──────────────────────────────────────────────────────────────────────
async function init() {
  await new Promise(function(r) { setTimeout(r, 2000); });
  await avisarSiEstuvoParado();
  setInterval(visitarse, VISITA_MIN * 60000);
  setInterval(latido, 5 * 60000);
  await arrancarIntervalo();
  setTimeout(cicloActualizacion, 1000);
  setInterval(vigilar, VIGILA_MIN * 60000);
  // «Hoy en el mundo»: se comprueba cada minuto si toca publicarlo.
  setInterval(function() { comprobarHoy().catch(function(e) { console.error("Hoy: " + e.message); }); }, 60000);
}

init();

app.get("/", async function(req, res) {
  res.json({ status: "on", cicloEnCurso: cicloEnCurso });
});

var PORT = process.env.PORT || 3000;
var server = app.listen(PORT, function() {
  console.log("Server running on port " + PORT);
  axios.post(TELEGRAM_API + "/setWebhook", { url: process.env.RENDER_EXTERNAL_URL + "/webhook" })
    .then(function() { console.log("Webhook set"); })
    .catch(function(e) { console.warn("Webhook: " + e.message); });
});
server.on("error", function(err) {
  if (err.code === "EADDRINUSE") setTimeout(function() { server.listen(PORT); }, 5000);
});
