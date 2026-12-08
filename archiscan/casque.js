// ArchiScan - application du casque (navigateur du Quest), utilisable sans cable.
// Lit les plans de la configuration de l'espace par WebXR (plane-detection) et garde
// chaque releve dans le casque (IndexedDB). Plus tard, cable branche : envoi au PC,
// ou fichiers JSON dans Telechargements que le PC recupere par adb.
"use strict";

const $ = (id) => document.getElementById(id);

function setStatus(el, msg, kind = "") {
  el.textContent = msg;
  el.className = "status " + kind;
  if (xr.session) Object.assign(ui, { msg, kind, dirty: true }); // en realite mixte : sur le menu
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ------------------------------------------------------------------ PC (optionnel)

// Servie par le PC (http://localhost:8000/casque/), l'application parle a son origine ;
// installee depuis GitHub Pages (APK), elle joint le PC par le cable (adb reverse).
const PC_URL = location.port === "8000" ? "" : "http://localhost:8000";
// lancee par l'icone de l'app installee (mode immersif) : pas de page 2D, on entre tout de suite
// en realite mixte (le clic sur l'icone vaut geste de l'utilisateur)
const APP_MODE = new URLSearchParams(location.search).get("app") === "immersive";
const pc = { online: false };

async function checkPC() {
  const was = pc.online;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const r = await fetch(PC_URL + "/api/ping", { signal: ctrl.signal, cache: "no-store" });
    pc.online = r.ok;
  } catch {
    pc.online = false;
  } finally {
    clearTimeout(timer);
  }
  if (was !== pc.online) ui.dirty = true;
  const el = $("pc");
  el.textContent = pc.online ? "PC connecté" : "PC non connecté : les relevés restent dans le casque";
  el.className = "pill " + (pc.online ? "on" : "off");
  renderScans();
}

function remoteLog(msg, level = "info") {
  // le casque n'a pas de console visible : quand le PC est la, les messages vont dans son journal
  if (!pc.online) return;
  fetch(PC_URL + "/api/log", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ level, msg: String(msg) }),
  }).catch(() => {});
}
window.addEventListener("error", (e) => remoteLog(`Erreur JS : ${e.message} (${e.filename}:${e.lineno})`, "error"));

// ------------------------------------------------------------------ stockage dans le casque

const DB_NAME = "archiscan";
const STORE = "scans";

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "client_id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbRun(mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}

const dbAll = () => dbRun("readonly", (s) => s.getAll());
const dbGet = (id) => dbRun("readonly", (s) => s.get(id));
const dbPut = (rec) => dbRun("readwrite", (s) => s.put(rec));
const dbDelete = (id) => dbRun("readwrite", (s) => s.delete(id));

let records = [];

// ------------------------------------------------------------------ projets (un par client)
// Le casque ne permet pas de taper un nom : les projets s'appellent "Client 1", "Client 2"...
// et se renomment ensuite sur le PC (ArchiScan Bureau), qui garde le lien par project_id.

const PROJECT_KEY = "archiscan-projet";
let project = null; // { id, name } : projet en cours

function loadProject() {
  try {
    project = JSON.parse(localStorage.getItem(PROJECT_KEY)) || null;
  } catch {
    project = null;
  }
}

function setProject(p) {
  project = p;
  try {
    localStorage.setItem(PROJECT_KEY, JSON.stringify(p));
  } catch {
    // stockage indisponible : le projet vaut pour cette session seulement
  }
}

function projects() {
  const map = new Map();
  for (const r of records) {
    const id = r.scan.project_id || "";
    const p = map.get(id) || { id, name: r.scan.project || "Sans projet", count: 0, last: "" };
    p.count++;
    if (r.scan.captured_at > p.last) p.last = r.scan.captured_at;
    map.set(id, p);
  }
  if (project && !map.has(project.id)) map.set(project.id, { ...project, count: 0, last: "~" });
  return [...map.values()].sort((a, b) => b.last.localeCompare(a.last));
}

function nextProjectName() {
  const nums = projects().map((p) => Number((/^Client (\d+)$/.exec(p.name) || [])[1] || 0));
  return `Client ${Math.max(0, ...nums) + 1}`;
}

function newProject() {
  const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  setProject({ id, name: nextProjectName() });
}

const inProject = (r) => (r.scan.project_id || "") === (project ? project.id : "");

async function loadScans() {
  records = (await dbAll()).sort((a, b) => b.scan.captured_at.localeCompare(a.scan.captured_at));
  renderScans();
}

function countsText(c) {
  return `${c.wall} murs, ${c.door} p., ${c.window} f.`;
}

function renderScans() {
  const box = $("scans");
  if (!box) return;
  const pending = records.filter((r) => !r.pc_id).length;
  $("send-all").disabled = !pc.online || !pending;
  $("send-all").textContent = pending ? `Envoyer au PC (${pending})` : "Envoyer au PC";
  $("save-all").disabled = !records.length;
  if (!records.length) {
    box.textContent = "Aucun relevé pour l'instant.";
    return;
  }
  const rows = records.map((r) => {
    const d = new Date(r.scan.captured_at);
    const when = d.toLocaleDateString("fr-FR") + " " + d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    const tags = [
      r.pc_id ? '<span class="tag ok">sur le PC</span>' : "",
      r.file_saved ? '<span class="tag">fichier</span>' : "",
    ].join(" ");
    return `<tr><td><b>${esc(r.scan.name)}</b><br><span class="muted small">${esc(r.scan.project || "Sans projet")} · ${when}</span></td>
      <td>${countsText(r.counts)}<br>${tags}</td>
      <td class="actions">
        <button class="small secondary" data-act="save" data-id="${r.client_id}">Fichier</button>
        <button class="small danger" data-act="delete" data-id="${r.client_id}">Supprimer</button>
      </td></tr>`;
  });
  box.innerHTML = `<table>${rows.join("")}</table>`;
}

// ------------------------------------------------------------------ export

async function sendToPC(rec) {
  const r = await fetch(PC_URL + "/api/scans", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(rec.scan),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${await r.text()}`);
  const res = await r.json();
  rec.pc_id = res.id;
  await dbPut(rec);
  return res;
}

async function sendAll() {
  const out = $("export-status");
  const todo = records.filter((r) => !r.pc_id);
  let ok = 0;
  for (const rec of todo) {
    setStatus(out, `Envoi de « ${rec.scan.name} »…`);
    try {
      await sendToPC(rec);
      ok++;
    } catch (err) {
      setStatus(out, `Échec pour « ${rec.scan.name} » : ${err.message}`, "err");
      await loadScans();
      return;
    }
  }
  setStatus(out, `${ok} relevé(s) envoyé(s) au PC.`, "ok");
  await loadScans();
}

function slug(text) {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "piece";
}

const stampOf = (iso) => iso.replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

function download(filename, data) {
  // le navigateur du Quest range les telechargements dans /sdcard/Download, que le PC lit par adb
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function saveFile(rec) {
  download(`archiscan-${stampOf(rec.scan.captured_at)}-${slug(rec.scan.name)}.json`, rec.scan);
  rec.file_saved = true;
  await dbPut(rec);
}

async function saveAll() {
  // un seul fichier pour tous les releves : le navigateur bloque les telechargements en rafale
  download(`archiscan-lot-${stampOf(new Date().toISOString())}.json`, records.map((r) => r.scan));
  for (const rec of records) {
    rec.file_saved = true;
    await dbPut(rec);
  }
  setStatus($("export-status"), `${records.length} relevé(s) enregistré(s) dans Téléchargements.`, "ok");
  await loadScans();
}

// ------------------------------------------------------------------ WebXR

const COLORS = {
  wall: [0.85, 0.85, 0.85], door: [0.2, 0.85, 0.4], window: [0.25, 0.6, 1.0],
  floor: [0.5, 0.5, 0.5], ceiling: [0.5, 0.5, 0.5], other: [1.0, 0.6, 0.1],
};
const FLASH_OK = [1.0, 0.95, 0.2];
const FLASH_ERR = [1.0, 0.2, 0.2];

function kindOf(label) {
  const l = (label || "").toLowerCase();
  if (l.includes("door")) return "door";
  if (l.includes("window")) return "window";
  if (l.includes("art")) return "other";
  if (l.includes("wall")) return "wall";
  if (l.includes("floor")) return "floor";
  if (l.includes("ceiling")) return "ceiling";
  return "other";
}

const xr = {
  session: null, gl: null, refSpace: null, refName: "", prog: null, buf: null,
  ids: new Map(), nextId: 0, t0: 0, firstPlanesAt: 0,
  pendingCapture: null, saving: false, flashColor: null, flashUntil: 0, record: null, rays: [],
  texProg: null,
};

function idFor(obj, prefix) {
  if (!xr.ids.has(obj)) xr.ids.set(obj, prefix + xr.nextId++);
  return xr.ids.get(obj);
}

function applyMatrix(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

const r4 = (v) => Math.round(v * 10000) / 10000;

function collectPlanes(frame) {
  const planes = [];
  const set = frame.detectedPlanes;
  if (!set) return planes;
  for (const plane of set) {
    const pose = frame.getPose(plane.planeSpace, xr.refSpace);
    if (!pose) continue;
    const m = pose.transform.matrix;
    planes.push({
      id: idFor(plane, "plane-"),
      label: plane.semanticLabel || "",
      orientation: plane.orientation || null,
      vertices: plane.polygon.map((p) => applyMatrix(m, p.x, p.y, p.z).map(r4)),
      normal: [r4(m[4]), r4(m[5]), r4(m[6])], // axe y du plan = normale
      matrix: Array.from(m, r4),
    });
  }
  return planes;
}

function collectMeshes(frame) {
  const meshes = [];
  const set = frame.detectedMeshes;
  if (!set) return meshes;
  for (const mesh of set) {
    const label = mesh.semanticLabel || "";
    if (label === "global mesh") continue; // maillage complet de la piece : trop lourd ici
    const pose = frame.getPose(mesh.meshSpace, xr.refSpace);
    if (!pose) continue;
    const m = pose.transform.matrix;
    const v = mesh.vertices;
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 2 < v.length; i += 3) {
      const p = applyMatrix(m, v[i], v[i + 1], v[i + 2]);
      for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], p[k]); mx[k] = Math.max(mx[k], p[k]); }
    }
    if (!isFinite(mn[0])) continue;
    meshes.push({ id: idFor(mesh, "mesh-"), label, bbox_min: mn.map(r4), bbox_max: mx.map(r4), vertex_count: v.length / 3 });
  }
  return meshes;
}

async function saveScan(frame, reason) {
  if (!xr.record) return;
  const planes = collectPlanes(frame);
  if (!planes.length) {
    remoteLog("Capture demandee mais aucun plan detecte.", "warn");
    flash(FLASH_ERR);
    return;
  }
  // une session = un releve ; la gachette le remplace par une nouvelle lecture
  const rec = xr.record;
  rec.scan = {
    ...rec.scan,
    captured_at: new Date().toISOString(),
    reference_space: xr.refName,
    planes,
    meshes: collectMeshes(frame),
  };
  rec.counts = { wall: 0, door: 0, window: 0 };
  for (const p of planes) {
    const k = kindOf(p.label);
    if (k in rec.counts) rec.counts[k]++;
  }
  rec.pc_id = null;
  rec.file_saved = false;
  xr.saving = true;
  try {
    await dbPut(rec);
    await loadScans();
    const msg = `« ${rec.scan.name} » enregistré : ${countsText(rec.counts)}`;
    remoteLog(`${msg} (${reason})`);
    go("home");
    setStatus($("status"), msg, "ok");
    flash(FLASH_OK);
  } catch (err) {
    remoteLog("Enregistrement impossible : " + err, "error");
    setStatus($("status"), "Enregistrement impossible : " + err, "err");
    flash(FLASH_ERR);
  } finally {
    xr.saving = false;
  }
}

function flash(color) {
  xr.flashColor = color;
  xr.flashUntil = performance.now() + 1200;
  for (const src of xr.session ? xr.session.inputSources : []) {
    const h = src.gamepad && src.gamepad.hapticActuators && src.gamepad.hapticActuators[0];
    if (h && h.pulse) h.pulse(0.6, 120).catch(() => {});
  }
}

// --- rendu : contours des plans en lignes, menu flottant en texture --------------

const VS = `attribute vec3 aPos; attribute vec3 aCol; uniform mat4 uProj; uniform mat4 uView;
varying vec3 vCol; void main() { vCol = aCol; gl_Position = uProj * uView * vec4(aPos, 1.0); }`;
const FS = `precision mediump float; varying vec3 vCol; void main() { gl_FragColor = vec4(vCol, 1.0); }`;
const VS_TEX = `attribute vec3 aPos; attribute vec2 aUV; uniform mat4 uProj; uniform mat4 uView;
varying vec2 vUV; void main() { vUV = aUV; gl_Position = uProj * uView * vec4(aPos, 1.0); }`;
const FS_TEX = `precision mediump float; varying vec2 vUV; uniform sampler2D uTex;
void main() { gl_FragColor = texture2D(uTex, vUV); }`;

function program(gl, vs, fs, attribs) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const out = { p: prog, uProj: gl.getUniformLocation(prog, "uProj"), uView: gl.getUniformLocation(prog, "uView") };
  for (const a of attribs) out[a] = gl.getAttribLocation(prog, a);
  return out;
}

function setupGL(gl) {
  xr.prog = program(gl, VS, FS, ["aPos", "aCol"]);
  xr.texProg = program(gl, VS_TEX, FS_TEX, ["aPos", "aUV"]);
  xr.buf = gl.createBuffer();
  ui.quadBuf = gl.createBuffer();
  ui.tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, ui.tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  ui.canvas = document.createElement("canvas");
  ui.canvas.width = PANEL.CW;
  ui.canvas.height = PANEL.CH;
  ui.ctx = ui.canvas.getContext("2d");
}

function buildLines(planes, now) {
  const data = [];
  const flashing = xr.flashColor && now < xr.flashUntil;
  for (const pl of planes) {
    const col = flashing ? xr.flashColor : COLORS[kindOf(pl.label)];
    const v = pl.vertices;
    for (let i = 0; i < v.length; i++) {
      const a = v[i], b = v[(i + 1) % v.length];
      data.push(a[0], a[1], a[2], col[0], col[1], col[2], b[0], b[1], b[2], col[0], col[1], col[2]);
    }
  }
  return data;
}

function buildRays() {
  const data = [];
  const seg = (a, b, c) => data.push(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  for (const [o, end, onPanel] of xr.rays) {
    const c = onPanel ? [0.3, 0.6, 1.0] : [0.85, 0.85, 0.85];
    seg(o, end, c);
    if (onPanel) { // curseur
      const s = 0.012;
      seg([end[0] - s, end[1], end[2]], [end[0] + s, end[1], end[2]], c);
      seg([end[0], end[1] - s, end[2]], [end[0], end[1] + s, end[2]], c);
    }
  }
  return data;
}

function drawLines(gl, pose, layer, data) {
  if (!data.length) return;
  const P = xr.prog;
  gl.useProgram(P.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, xr.buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(P.aPos);
  gl.vertexAttribPointer(P.aPos, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(P.aCol);
  gl.vertexAttribPointer(P.aCol, 3, gl.FLOAT, false, 24, 12);
  for (const view of pose.views) {
    const vp = layer.getViewport(view);
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    gl.uniformMatrix4fv(P.uProj, false, view.projectionMatrix);
    gl.uniformMatrix4fv(P.uView, false, view.transform.inverse.matrix);
    gl.drawArrays(gl.LINES, 0, data.length / 6);
  }
  gl.disableVertexAttribArray(P.aCol);
}

function drawPanel(gl, pose, layer) {
  const P = xr.texProg;
  gl.useProgram(P.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, ui.quadBuf);
  gl.enableVertexAttribArray(P.aPos);
  gl.vertexAttribPointer(P.aPos, 3, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(P.aUV);
  gl.vertexAttribPointer(P.aUV, 2, gl.FLOAT, false, 20, 12);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, ui.tex);
  for (const view of pose.views) {
    const vp = layer.getViewport(view);
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    gl.uniformMatrix4fv(P.uProj, false, view.projectionMatrix);
    gl.uniformMatrix4fv(P.uView, false, view.transform.inverse.matrix);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
  gl.disableVertexAttribArray(P.aUV);
}

function draw(frame, planes, now) {
  const gl = xr.gl;
  const layer = xr.session.renderState.baseLayer;
  const pose = frame.getViewerPose(xr.refSpace);
  gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
  gl.clearColor(0, 0, 0, 0); // transparent : on voit le passthrough
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (!pose) return;
  drawLines(gl, pose, layer, buildLines(planes, now));
  if (ui.visible && ui.pos) drawPanel(gl, pose, layer);
  drawLines(gl, pose, layer, buildRays());
}

// ------------------------------------------------------------------ menu dans le casque
// En realite mixte la page n'est pas visible : un panneau flottant la remplace. On le vise
// avec la manette (ou la main), gachette (ou pincement) = cliquer, grip = afficher / cacher.

const PANEL = { W: 0.8, H: 0.625, CW: 1024, CH: 800 };
const ROOM_NAMES = [
  "Salon", "Séjour", "Cuisine", "Chambre", "Chambre 2", "Chambre 3", "Salle de bain",
  "WC", "Bureau", "Entrée", "Couloir", "Buanderie", "Cellier", "Garage",
];
const INK = "#1b1f24", MUTED = "#5b6470", RED = "#b42318", GREEN = "#1a7f37";

const ui = {
  visible: true, needPlace: true, screen: "home", msg: "", kind: "", page: 0, detail: null, confirm: false,
  buttons: [], hover: -1, dirty: true, live: null, liveKey: "",
  canvas: null, ctx: null, tex: null, quadBuf: null, pos: null, right: null, normal: null,
};

function go(screen) {
  Object.assign(ui, { screen, confirm: false, msg: "", dirty: true });
}

function uniqueName(base) {
  const taken = new Set(records.filter(inProject).map((r) => r.scan.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} (${i})`)) return `${base} (${i})`;
}

function whenOf(rec) {
  const d = new Date(rec.scan.captured_at);
  return d.toLocaleDateString("fr-FR") + " " + d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function uiText(text, x, y, size = 32, color = INK, weight = "") {
  const c = ui.ctx;
  c.fillStyle = color;
  c.font = `${weight} ${size}px system-ui, sans-serif`;
  c.textAlign = "left";
  c.textBaseline = "middle";
  c.fillText(text, x, y, PANEL.CW - x - 30);
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function uiButton(label, x, y, w, h, action, opts = {}) {
  const enabled = opts.enabled !== false;
  const hover = enabled && ui.hover === ui.buttons.length;
  ui.buttons.push({ x, y, w, h, action: enabled ? action : null });
  const c = ui.ctx;
  const filled = opts.primary || opts.danger;
  c.fillStyle = !enabled ? "#dde1e7"
    : opts.primary ? (hover ? "#1558c0" : "#1f6feb")
    : opts.danger ? (hover ? "#9b1c13" : "#d92d20")
    : hover ? "#c9dcff" : "#e8eefb";
  roundRect(c, x, y, w, h, 14);
  c.fill();
  if (hover) {
    c.lineWidth = 4;
    c.strokeStyle = "#0b3d91";
    c.stroke();
  }
  if (!label) return;
  c.fillStyle = !enabled ? "#8a929c" : filled ? "#fff" : "#10233f";
  c.font = `600 ${opts.size || 32}px system-ui, sans-serif`;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText(label, x + w / 2, y + h / 2, w - 24);
}

const SCREENS = {
  home() {
    uiText(`Projet : ${project ? project.name : "aucun"}`, 40, 130, 36, INK, "bold");
    uiButton("Changer de projet", 664, 95, 320, 70, () => { ui.page = 0; go("projects"); }, { size: 28 });
    const cur = xr.record && xr.record.scan.captured_at ? xr.record : null;
    const mine = records.filter(inProject);
    uiText(cur ? `Pièce en cours : ${cur.scan.name} (${countsText(cur.counts)})`
      : `${mine.length} pièce(s) dans ce projet. Commencez par « Nouvelle pièce ».`, 40, 200, 28, MUTED);
    const pending = records.filter((r) => !r.pc_id).length;
    uiButton("Nouvelle pièce", 40, 240, 460, 95, () => go("name"), { primary: true, size: 36, enabled: !!project });
    uiButton(cur ? `Relire « ${cur.scan.name} »` : "Relire la pièce", 524, 240, 460, 95,
      () => go("check"), { enabled: !!cur });
    uiButton(`Pièces du projet (${mine.length})`, 40, 350, 460, 95, () => { ui.page = 0; go("list"); });
    uiButton(pending ? `Envoyer au PC (${pending})` : "Envoyer au PC", 524, 350, 460, 95,
      () => sendAll(), { enabled: pc.online && pending > 0 });
    uiButton("Enregistrer les fichiers", 40, 460, 460, 95, () => saveAll(), { enabled: records.length > 0 });
    if (APP_MODE) {
      // fermer la page laisse l'app vide a la relance : on quitte par le menu du casque
      uiText("Pour quitter : bouton Meta,", 524, 490, 26, MUTED);
      uiText("puis « Quitter ».", 524, 525, 26, MUTED);
    } else {
      uiButton("Quitter", 524, 460, 460, 95, () => xr.session.end(), { danger: true });
    }
    uiText("Viser + gâchette : choisir   ·   Grip : afficher / cacher ce menu", 40, 610, 26, MUTED);
    uiText(pc.online ? "Câble branché et ArchiScan lancé sur le PC : l'envoi est possible."
      : "Sans PC, les relevés restent dans le casque. Envoyez-les plus tard.", 40, 650, 26, MUTED);
  },

  projects() {
    uiText("Projets", 40, 130, 38, INK, "bold");
    const all = projects();
    uiButton(`Nouveau projet : ${nextProjectName()}`, 524, 95, 460, 70, () => {
      newProject();
      xr.record = null;
      go("home");
      setStatus($("status"), `Projet « ${project.name} » créé.`, "ok");
    }, { primary: true, size: 28 });
    const per = 4;
    const pages = Math.max(1, Math.ceil(all.length / per));
    ui.page = Math.min(ui.page, pages - 1);
    const items = all.slice(ui.page * per, ui.page * per + per);
    if (!items.length) uiText("Aucun projet : créez-en un.", 40, 220, 30, MUTED);
    items.forEach((p, i) => {
      const y = 185 + i * 100;
      const current = project && p.id === project.id;
      uiButton("", 40, y, 944, 90, () => {
        setProject({ id: p.id, name: p.name });
        xr.record = null;
        go("home");
      });
      uiText((current ? "● " : "") + p.name, 70, y + 30, 32, INK, "600");
      uiText(`${p.count} pièce(s)` + (p.last && p.last !== "~" ? ` · dernier relevé ${whenOf({ scan: { captured_at: p.last } })}` : ""),
        70, y + 66, 24, MUTED);
    });
    uiButton("◀", 40, 600, 200, 90, () => { ui.page--; ui.dirty = true; }, { enabled: ui.page > 0 });
    uiButton("Retour", 260, 600, 504, 90, () => go("home"));
    uiButton("▶", 784, 600, 200, 90, () => { ui.page++; ui.dirty = true; }, { enabled: ui.page < pages - 1 });
  },

  name() {
    uiText("Quelle pièce allez-vous relever ?", 40, 130, 36, INK, "600");
    const names = [...ROOM_NAMES, `Pièce ${records.length + 1}`];
    names.forEach((n, i) => {
      const x = 40 + (i % 3) * 320, y = 165 + Math.floor(i / 3) * 90;
      uiButton(n, x, y, 304, 80, () => {
        xr.record = newRecord(uniqueName(n));
        go("check");
      }, { size: 30 });
    });
    uiButton("Retour", 40, 630, 944, 80, () => go("home"));
  },

  check() {
    const rec = xr.record;
    const L = ui.live;
    uiText(`Relevé : ${rec.scan.name}`, 40, 130, 38, INK, "bold");
    if (!L || !L.total) {
      uiText("Aucun mur détecté ici.", 40, 190, 32, RED, "600");
      uiText("Configurez l'espace de cette pièce avec le bouton ci-dessous.", 40, 235, 28, MUTED);
    } else {
      uiText(`Détecté : ${countsText(L)}`, 40, 190, 32, INK, "600");
      if (L.inside === false) uiText("Vous êtes hors de l'espace configuré : configurez cette pièce.", 40, 235, 28, RED, "600");
      else if (L.inside) uiText("Vous êtes dans l'espace configuré.", 40, 235, 28, GREEN, "600");
      uiText("Vérifiez que les contours colorés suivent bien les murs.", 40, 280, 28, MUTED);
    }
    uiButton("Enregistrer cette pièce", 40, 325, 944, 110, () => { xr.pendingCapture = "menu"; },
      { primary: true, enabled: !!(L && L.total), size: 38 });
    uiButton("Configurer l'espace (scanner la pièce)", 40, 455, 944, 100, roomCapture);
    uiButton("Retour", 40, 575, 944, 90, () => go("home"));
  },

  list() {
    const mine = records.filter(inProject);
    uiText(`Pièces : ${project ? project.name : "sans projet"}`, 40, 130, 38, INK, "bold");
    const per = 4;
    const pages = Math.max(1, Math.ceil(mine.length / per));
    ui.page = Math.min(ui.page, pages - 1);
    if (pages > 1) uiText(`page ${ui.page + 1} / ${pages}`, 800, 130, 26, MUTED);
    const items = mine.slice(ui.page * per, ui.page * per + per);
    if (!items.length) uiText("Aucun relevé pour l'instant.", 40, 220, 30, MUTED);
    items.forEach((r, i) => {
      const y = 170 + i * 105;
      uiButton("", 40, y, 944, 95, () => { ui.detail = r.client_id; go("detail"); });
      uiText(r.scan.name, 70, y + 32, 32, INK, "600");
      uiText(`${countsText(r.counts)} · ${whenOf(r)}${r.pc_id ? " · sur le PC" : ""}`, 70, y + 70, 24, MUTED);
    });
    uiButton("◀", 40, 600, 200, 90, () => { ui.page--; ui.dirty = true; }, { enabled: ui.page > 0 });
    uiButton("Retour", 260, 600, 504, 90, () => go("home"));
    uiButton("▶", 784, 600, 200, 90, () => { ui.page++; ui.dirty = true; }, { enabled: ui.page < pages - 1 });
  },

  detail() {
    const r = records.find((x) => x.client_id === ui.detail);
    if (!r) {
      ui.screen = "list";
      return SCREENS.list();
    }
    uiText(r.scan.name, 40, 130, 40, INK, "bold");
    uiText(`Relevé le ${whenOf(r)}`, 40, 195, 30, MUTED);
    uiText(countsText(r.counts), 40, 240, 30, INK);
    uiText(r.pc_id ? "Envoyé au PC." : "Pas encore envoyé au PC.", 40, 285, 30, r.pc_id ? GREEN : MUTED);
    uiButton("Relire cette pièce (remplace le relevé)", 40, 340, 944, 100, () => { xr.record = r; go("check"); });
    uiButton(ui.confirm ? "Confirmer la suppression" : "Supprimer", 40, 460, 460, 100, async () => {
      if (!ui.confirm) {
        ui.confirm = true;
        ui.dirty = true;
        return;
      }
      await dbDelete(r.client_id);
      if (xr.record && xr.record.client_id === r.client_id) xr.record = null;
      await loadScans();
      go("list");
      setStatus($("status"), `« ${r.scan.name} » supprimé.`, "ok");
    }, { danger: true });
    uiButton("Retour", 524, 460, 460, 100, () => go("list"));
  },
};

function renderPanel() {
  const c = ui.ctx;
  ui.buttons = [];
  c.fillStyle = "#faf8f4";
  c.fillRect(0, 0, PANEL.CW, PANEL.CH);
  c.fillStyle = "#1f6feb";
  c.fillRect(0, 0, PANEL.CW, 80);
  uiText("ArchiScan", 36, 40, 42, "#fff", "bold");
  c.fillStyle = "#fff";
  c.font = "600 26px system-ui, sans-serif";
  c.textAlign = "right";
  c.fillText(pc.online ? "● PC connecté" : "○ PC non connecté", PANEL.CW - 36, 40);
  SCREENS[ui.screen]();
  if (ui.msg) {
    c.fillStyle = ui.kind === "err" ? "#fdecea" : ui.kind === "ok" ? "#e3f4e8" : "#eef2f8";
    c.fillRect(0, 720, PANEL.CW, 80);
    uiText(ui.msg, 36, 760, 28, ui.kind === "err" ? RED : ui.kind === "ok" ? GREEN : INK, "600");
  }
  const gl = xr.gl;
  gl.bindTexture(gl.TEXTURE_2D, ui.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ui.canvas);
  ui.dirty = false;
}

// le panneau se pose face a l'utilisateur, un peu sous les yeux
function placePanel(frame) {
  const pose = frame.getViewerPose(xr.refSpace);
  if (!pose) return;
  const m = pose.transform.matrix;
  let fx = -m[8], fz = -m[10];
  const len = Math.hypot(fx, fz) || 1;
  fx /= len;
  fz /= len;
  const h = pose.transform.position;
  ui.pos = [h.x + fx * 0.85, h.y - 0.12, h.z + fz * 0.85];
  ui.right = [-fz, 0, fx];
  ui.normal = [-fx, 0, -fz]; // vers l'utilisateur
  const { W, H } = PANEL, p = ui.pos, r = ui.right;
  const corner = (sx, sy) => [p[0] + (r[0] * sx * W) / 2, p[1] + (sy * H) / 2, p[2] + (r[2] * sx * W) / 2];
  const tl = corner(-1, 1), tr = corner(1, 1), bl = corner(-1, -1), br = corner(1, -1);
  const v = [...tl, 0, 0, ...bl, 0, 1, ...tr, 1, 0, ...tr, 1, 0, ...bl, 0, 1, ...br, 1, 1];
  const gl = xr.gl;
  gl.bindBuffer(gl.ARRAY_BUFFER, ui.quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
  ui.needPlace = false;
}

// rayon de la manette contre le panneau : point touche, en pixels du panneau
function hitPanel(pose) {
  if (!ui.visible || !ui.pos) return null;
  const m = pose.transform.matrix;
  const o = [m[12], m[13], m[14]], d = [-m[8], -m[9], -m[10]], n = ui.normal;
  const den = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
  if (den > -1e-4) return null;
  const t = ((ui.pos[0] - o[0]) * n[0] + (ui.pos[1] - o[1]) * n[1] + (ui.pos[2] - o[2]) * n[2]) / den;
  if (t <= 0) return null;
  const h = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
  const x = (h[0] - ui.pos[0]) * ui.right[0] + (h[2] - ui.pos[2]) * ui.right[2];
  const y = h[1] - ui.pos[1];
  if (Math.abs(x) > PANEL.W / 2 || Math.abs(y) > PANEL.H / 2) return null;
  return { o, h, px: (x / PANEL.W + 0.5) * PANEL.CW, py: (0.5 - y / PANEL.H) * PANEL.CH };
}

function buttonAt(hit) {
  if (!hit) return -1;
  return ui.buttons.findIndex((b) => b.action && hit.px >= b.x && hit.px <= b.x + b.w && hit.py >= b.y && hit.py <= b.y + b.h);
}

function onSelect(e) {
  const pose = e.frame.getPose(e.inputSource.targetRaySpace, xr.refSpace);
  const b = buttonAt(pose && hitPanel(pose));
  if (b < 0) return;
  Promise.resolve()
    .then(ui.buttons[b].action)
    .catch((err) => setStatus($("status"), String((err && err.message) || err), "err"));
}

function roomCapture() {
  if (!xr.session.initiateRoomCapture) {
    setStatus($("status"), "Indisponible ici : faites la configuration de l'espace dans les paramètres du casque.", "err");
    return;
  }
  setStatus($("status"), "Configuration de l'espace en cours…");
  xr.session.initiateRoomCapture()
    .then(() => setStatus($("status"), "Espace configuré : vérifiez les contours.", "ok"))
    // le Quest ne l'autorise qu'une fois par session
    .catch((err) => setStatus($("status"), "Déjà faite pour ce lancement : quittez (bouton Meta) et relancez l'app.", "err"));
}

function insidePolygon(x, z, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, , zi] = pts[i], [xj, , zj] = pts[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

// ce que le casque voit maintenant (affiche sur l'ecran de verification)
function updateLive(frame, planes) {
  const live = { wall: 0, door: 0, window: 0, total: planes.length, inside: null };
  for (const p of planes) {
    const k = kindOf(p.label);
    if (k in live) live[k]++;
  }
  const floor = planes.find((p) => kindOf(p.label) === "floor");
  const pose = frame.getViewerPose(xr.refSpace);
  if (floor && pose) live.inside = insidePolygon(pose.transform.position.x, pose.transform.position.z, floor.vertices);
  const key = JSON.stringify(live);
  if (key !== ui.liveKey) {
    ui.liveKey = key;
    ui.live = live;
    if (ui.screen === "check") ui.dirty = true;
  }
}

function onFrame(t, frame) {
  const session = frame.session;
  session.requestAnimationFrame(onFrame);
  const now = performance.now();
  const planes = collectPlanes(frame);

  if (planes.length && !xr.firstPlanesAt) {
    xr.firstPlanesAt = now;
    remoteLog(`${planes.length} plans detectes : ` + planes.map((p) => p.label || "?").join(", "));
  }
  updateLive(frame, planes);
  if (ui.needPlace) placePanel(frame);

  xr.rays = [];
  let hover = -1;
  if (ui.visible) {
    for (const src of session.inputSources) {
      if (src.targetRayMode !== "tracked-pointer") continue;
      const pose = frame.getPose(src.targetRaySpace, xr.refSpace);
      if (!pose) continue;
      const hit = hitPanel(pose);
      if (hit) {
        xr.rays.push([hit.o, hit.h, true]);
        const b = buttonAt(hit);
        if (b >= 0) hover = b;
      } else {
        const m = pose.transform.matrix;
        const o = [m[12], m[13], m[14]];
        xr.rays.push([o, [o[0] - m[8] * 1.5, o[1] - m[9] * 1.5, o[2] - m[10] * 1.5], false]);
      }
    }
  }
  if (hover !== ui.hover) {
    ui.hover = hover;
    ui.dirty = true;
  }
  // le XRFrame n'est valide que pendant ce rappel : la capture se fait ici
  if (xr.pendingCapture && !xr.saving) {
    const reason = xr.pendingCapture;
    xr.pendingCapture = null;
    saveScan(frame, reason);
  }
  if (ui.dirty && ui.visible) renderPanel();
  draw(frame, planes, now);
}

function newRecord(name) {
  return {
    client_id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    scan: {
      version: 1, name, project_id: project ? project.id : null, project: project ? project.name : null,
      source: "webxr", user_agent: navigator.userAgent, planes: [], meshes: [],
    },
    counts: { wall: 0, door: 0, window: 0 },
    pc_id: null,
    file_saved: false,
  };
}

// premier lancement de l'app installee : le navigateur refuse la session pendant que le casque
// demande l'acces aux murs ; une fois l'autorisation donnee, on reessaie
const XR_RETRIES = 20;
let xrRetries = 0;

async function startXR() {
  const btn = $("start");
  btn.disabled = true;
  try {
    const session = await navigator.xr.requestSession("immersive-ar", {
      requiredFeatures: ["plane-detection"],
      optionalFeatures: ["local-floor", "mesh-detection"],
    });
    xr.session = session;
    if (!xr.gl) {
      const canvas = document.createElement("canvas");
      xr.gl = canvas.getContext("webgl2", { xrCompatible: true }) || canvas.getContext("webgl", { xrCompatible: true });
      setupGL(xr.gl);
    } else {
      await xr.gl.makeXRCompatible();
    }
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, xr.gl) });
    try {
      xr.refSpace = await session.requestReferenceSpace("local-floor");
      xr.refName = "local-floor";
    } catch {
      xr.refSpace = await session.requestReferenceSpace("local");
      xr.refName = "local";
    }
    Object.assign(xr, { t0: performance.now(), firstPlanesAt: 0, pendingCapture: null, record: null, rays: [] });
    go("home");
    Object.assign(ui, { visible: true, needPlace: true, hover: -1 });
    session.addEventListener("select", onSelect);
    session.addEventListener("squeeze", () => {
      ui.visible = !ui.visible;
      if (ui.visible) Object.assign(ui, { needPlace: true, dirty: true });
    });
    session.addEventListener("end", async () => {
      xr.session = null;
      btn.disabled = false;
      await loadScans();
      // (pas de window.close() : l'app installee resterait vide a la relance)
    });
    remoteLog(`Session immersive-ar demarree (repere ${xr.refName}).`);
    session.requestAnimationFrame(onFrame);
  } catch (err) {
    btn.disabled = false;
    setStatus($("status"), "Impossible de démarrer : " + err.message, "err");
    remoteLog("requestSession : " + err, "error");
    if (APP_MODE && err.name === "NotSupportedError" && xrRetries++ < XR_RETRIES) setTimeout(startXR, 1500);
  }
}

async function initXR() {
  const el = $("xr-support");
  if (!window.isSecureContext) {
    el.textContent = "Page non sécurisée : ouvrez l'application ArchiScan ou http://localhost:8000/casque/.";
    return;
  }
  if (!navigator.xr) {
    el.textContent = "WebXR indisponible ici : ouvrez cette page dans le navigateur du casque.";
    return;
  }
  const ok = await navigator.xr.isSessionSupported("immersive-ar").catch(() => false);
  el.textContent = ok ? "Casque prêt pour le relevé." : "Ce navigateur ne gère pas la réalité mixte WebXR.";
  $("start").disabled = !ok;
  if (ok && APP_MODE) startXR();
}

// ------------------------------------------------------------------ demarrage

async function initStorage() {
  const el = $("storage");
  if (!navigator.storage || !navigator.storage.persist) return;
  // sans "persistance", le navigateur peut effacer les releves s'il manque de place
  const kept = (await navigator.storage.persisted()) || (await navigator.storage.persist());
  el.textContent = kept
    ? "Relevés conservés durablement dans le casque."
    : "Attention : le navigateur pourrait effacer les relevés s'il manque de place. Enregistrez les fichiers.";
}

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const rec = await dbGet(b.dataset.id);
  if (!rec) return;
  if (b.dataset.act === "save") {
    await saveFile(rec);
    setStatus($("export-status"), `Fichier de « ${rec.scan.name} » enregistré dans Téléchargements.`, "ok");
  }
  if (b.dataset.act === "delete" && confirm(`Supprimer « ${rec.scan.name} » du casque ?`)) {
    await dbDelete(rec.client_id);
  }
  await loadScans();
});

$("start").addEventListener("click", startXR);
$("send-all").addEventListener("click", sendAll);
$("save-all").addEventListener("click", saveAll);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch((err) => setStatus($("status"), "Mode hors ligne indisponible : " + err, "err"));
}
initStorage();
loadProject();
loadScans().then(() => {
  if (!project) {
    // premier lancement (ou relevés d'avant les projets) : on reprend le plus recent, sinon Client 1
    const last = projects()[0];
    if (last && last.id) setProject({ id: last.id, name: last.name });
    else newProject();
  }
  initXR(); // apres le chargement : le menu connait les releves deja faits
});
checkPC();
setInterval(checkPC, 5000);
