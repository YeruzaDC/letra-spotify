(function(u,a,R,i,n,y,p){"use strict";
const React=a.React,ReactNative=a.ReactNative,FluxDispatcher=a.FluxDispatcher;
const findByProps=R.findByProps,findByName=R.findByName;
const patcher=n.patcher,logger=n.logger,storage=i.storage,vendetta=n;
const Forms=y.Forms,useProxy=p.useProxy;
if (storage.channelId === undefined) storage.channelId = "";
if (storage.link === undefined) storage.link = "";
if (storage.offset === undefined) storage.offset = "0";
storage.active = false;
storage.status = "Apagado";

const PLAIN_DELAY = 2; // segundos, solo si la letra no tiene tiempos
const MIN_GAP = 1100; // ms entre mensajes para no chocar con el limite de Discord
let timer = null, run = 0;

function getText(url, headers) {
  return fetch(url, { headers: headers || {} }).then(function (r) {
    if (!r.ok) throw new Error("Error " + r.status + " al consultar " + url.split("/")[2]);
    return r.text().then(function (t) { return { text: t, url: r.url || url }; });
  });
}

function trackId(text) {
  const m = String(text).match(/track[\/:]([A-Za-z0-9]{22})/);
  return m ? m[1] : null;
}

// Devuelve {title, artist, seconds} a partir del link de Spotify
function getTrack(link) {
  const id = trackId(link);
  if (!id) {
    if (!/spotify\.link\//.test(link)) return Promise.reject(new Error("Eso no es un link de cancion de Spotify"));
    return getText(link).then(function (r) {
      const found = trackId(r.url) || trackId(r.text);
      if (!found) throw new Error("No pude abrir ese link corto, copia el link largo");
      return getTrack("track/" + found);
    });
  }
  return getText("https://open.spotify.com/embed/track/" + id, { "User-Agent": "Mozilla/5.0" }).then(function (r) {
    const m = r.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    const e = m && JSON.parse(m[1]).props.pageProps.state.data.entity;
    if (!e || !e.name) throw new Error("No pude leer la cancion en Spotify");
    return { title: e.name, artist: e.artists && e.artists[0] ? e.artists[0].name : "",
      seconds: e.duration ? e.duration / 1000 : 0 };
  });
}

function norm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

// Devuelve [{t: segundo de la cancion, text}]
function toLines(item) {
  const lines = [];
  String(item.syncedLyrics || "").split("\n").forEach(function (row) {
    const text = row.replace(/\[[^\]]*\]/g, "").trim().slice(0, 2000);
    const re = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
    let m;
    while (text && (m = re.exec(row))) lines.push({ t: Number(m[1]) * 60 + Number(m[2]), text: text });
  });
  if (lines.length) {
    lines.sort(function (a, b) { return a.t - b.t; });
    lines.synced = true;
    return lines;
  }
  return String(item.plainLyrics || "").split("\n").map(function (l) { return l.trim().slice(0, 2000); })
    .filter(Boolean).map(function (text, i) { return { t: i * PLAIN_DELAY, text: text }; });
}

function search(params) {
  const query = Object.keys(params).map(function (k) { return k + "=" + encodeURIComponent(params[k]); }).join("&");
  return getText("https://lrclib.net/api/search?" + query).then(function (r) { return JSON.parse(r.text); });
}

function pick(list, track) {
  const good = list.filter(function (x) {
    const a = norm(x.artistName), b = norm(track.artist);
    return toLines(x).length && (!b || a.indexOf(b) !== -1 || (a && b.indexOf(a) !== -1));
  });
  const diff = function (x) { return track.seconds ? Math.abs((x.duration || 0) - track.seconds) : 0; };
  // primero las que traen tiempos y duran casi lo mismo que la cancion
  const rank = function (x) { return toLines(x).synced && diff(x) <= 5 ? 0 : 1; };
  good.sort(function (x, y) { return rank(x) - rank(y) || diff(x) - diff(y); });
  return good[0];
}

function getLyrics(track) {
  const clean = track.title.replace(/\s+-\s+.*$/, "").replace(/\s*[\(\[][^\)\]]*[\)\]]/g, "").trim() || track.title;
  return search({ track_name: track.title, artist_name: track.artist }).then(function (list) {
    const first = pick(list, track);
    if (first && toLines(first).synced) return first;
    return search({ q: clean + " " + track.artist }).then(function (more) {
      return pick(list.concat(more), track);
    });
  }).then(function (found) {
    if (!found) throw new Error("No encontre la letra de " + track.title + " - " + track.artist);
    return toLines(found);
  });
}

function send(channelId, content) {
  const rest = findByProps("get", "post", "put", "patch", "del");
  if (rest) return Promise.resolve(rest.post({ url: "/channels/" + channelId + "/messages",
    body: { content: content, allowed_mentions: { parse: [] } } }));
  const actions = findByProps("sendMessage", "editMessage");
  if (actions) return Promise.resolve(actions.sendMessage(channelId,
    { content: content, tts: false, invalidEmojis: [], validNonShortcutEmojis: [] }));
  return Promise.reject(new Error("No encontre la funcion para enviar mensajes"));
}

function stop(text) {
  run++;
  if (timer) clearTimeout(timer);
  timer = null;
  storage.active = false;
  storage.status = text;
}

// Manda cada linea en su momento, contando desde "start"
function play(mine, channelId, lines, i, name, start) {
  if (mine !== run) return;
  if (i >= lines.length) return stop("Completado: " + name);
  const wait = start + lines[i].t * 1000 - Date.now();
  timer = setTimeout(function () {
    if (mine !== run) return;
    const now = (Date.now() - start) / 1000;
    // si vamos atrasados, junta las lineas pendientes (y salta las de hace mas de 10 s)
    let end = i + 1;
    while (end < lines.length && lines[end].t <= now) end++;
    let from = i;
    while (from < end - 1 && now - lines[from].t > 10) from++;
    const content = lines.slice(from, end).map(function (l) { return l.text; }).join("\n").slice(0, 2000);
    deliver(mine, channelId, content, function () {
      storage.status = (lines.synced ? "Reproduciendo " : "Sin tiempos, cada 2 s: ") + name + " (" + end + "/" + lines.length + ")";
      const sent = Date.now();
      timer = setTimeout(function () { play(mine, channelId, lines, end, name, start); }, MIN_GAP - (Date.now() - sent));
    });
  }, Math.max(0, wait));
}

function deliver(mine, channelId, content, done) {
  send(channelId, content).then(function () {
    if (mine === run) done();
  }).catch(function (err) {
    if (mine !== run) return;
    if (err && err.status === 429) {
      const wait = Math.ceil(((err.body && err.body.retry_after) || 5) * 1000) + 500;
      storage.status = "Discord pidio esperar " + Math.ceil(wait / 1000) + "s";
      timer = setTimeout(function () { deliver(mine, channelId, content, done); }, wait);
      return;
    }
    const msg = (err && ((err.body && err.body.message) || err.message)) || "desconocido";
    logger.error("Letra Spotify: " + msg);
    stop("Error al enviar: " + msg);
  });
}

function toggle(v) {
  if (!v) return stop("Detenido");
  const channelId = String(storage.channelId).trim();
  if (!/^\d{17,20}$/.test(channelId)) return stop("ID de canal no valido");
  stop("Buscando la letra...");
  storage.active = true;
  const mine = run;
  getTrack(String(storage.link).trim()).then(function (track) {
    if (mine !== run) return;
    return getLyrics(track).then(function (lines) {
      const name = track.title + " - " + track.artist;
      const offset = parseFloat(String(storage.offset).replace(",", ".")) || 0;
      // el segundo 0 de la cancion es ahora (menos el ajuste)
      const start = Date.now() - offset * 1000;
      let i = 0;
      while (i < lines.length - 1 && lines[i + 1].t <= offset) i++;
      storage.status = (lines.synced ? "DALE PLAY AHORA: " : "Sin tiempos, cada 2 s: ") + name;
      play(mine, channelId, lines, i, name, start);
    });
  }).catch(function (err) {
    if (mine !== run) return;
    const msg = (err && err.message) || "Error desconocido";
    logger.error("Letra Spotify: " + msg);
    stop(msg);
  });
}

function Settings() {
  useProxy(storage);
  const h = React.createElement;
  const { FormInput, FormSwitchRow, FormSection, FormText } = Forms;
  return h(ReactNative.ScrollView, { style: { paddingBottom: 24 } },
    h(FormSection, { title: "Letra Spotify" },
      h(FormInput, { title: "ID del canal", placeholder: "123456789012345678",
        value: storage.channelId, keyboardType: "numeric",
        onChange: function (v) { storage.channelId = v; } }),
      h(FormInput, { title: "Link de la canción (Spotify)", placeholder: "https://open.spotify.com/track/...",
        value: storage.link,
        onChange: function (v) { storage.link = v; } }),
      h(FormInput, { title: "Ajuste en segundos (+ adelanta, - atrasa)", placeholder: "0",
        value: storage.offset,
        onChange: function (v) { storage.offset = v; } }),
      h(FormSwitchRow, { label: "Activar", value: !!storage.active, onValueChange: toggle }),
      h(FormText, { style: { margin: 16 } }, storage.status)));
}

function onLoad() {}

function onUnload() { stop("Apagado"); }
var g={onLoad:typeof onLoad==="function"?onLoad:undefined,onUnload:typeof onUnload==="function"?onUnload:undefined,settings:typeof Settings==="function"?Settings:undefined};
return u.default=g,Object.defineProperty(u,"__esModule",{value:!0}),u
})({},vendetta.metro.common,vendetta.metro,vendetta.plugin,vendetta,vendetta.ui.components,vendetta.storage);