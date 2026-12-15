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
const MESHES = "maillages"; // maillage 3D de la configuration de l'espace, un par etage

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "client_id" });
      if (!db.objectStoreNames.contains(MESHES)) db.createObjectStore(MESHES, { keyPath: "etage_id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbRun(mode, fn, store = STORE) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}

const dbAll = () => dbRun("readonly", (s) => s.getAll());
const dbGet = (id) => dbRun("readonly", (s) => s.get(id));
const dbPut = (rec) => dbRun("readwrite", (s) => s.put(rec));
const dbDelete = (id) => dbRun("readwrite", (s) => s.delete(id));
const meshAll = () => dbRun("readonly", (s) => s.getAll(), MESHES);
const meshPut = (m) => dbRun("readwrite", (s) => s.put(m), MESHES);
const meshDelete = (id) => dbRun("readwrite", (s) => s.delete(id), MESHES);

let records = [];
let meshes = [];
const pendingCount = () => records.filter((r) => !r.pc_id).length + meshes.filter((m) => !m.pc_sent).length;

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
  etage = null; // l'etage en cours appartient a l'ancien projet : ne pas le reprendre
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

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

function newProject() {
  setProject({ id: uuid(), name: nextProjectName() });
}

const inProject = (r) => (r.scan.project_id || "") === (project ? project.id : "");

// ------------------------------------------------------------------ etages du projet
// Un etage = toutes les pieces relevees ensemble (meme repere) : le PC en fait un seul plan.

const ETAGE_KEY = "archiscan-etage";
const ETAGE_NAMES = ["Sous-sol", "Rez-de-chaussée", "1er étage", "2e étage", "3e étage", "Combles"];
let etage = null; // { id, name } : etage en cours, dans le projet en cours

function loadEtage() {
  try {
    const e = JSON.parse(localStorage.getItem(ETAGE_KEY));
    etage = e && project && e.project_id === project.id ? { id: e.id, name: e.name } : null;
  } catch {
    etage = null;
  }
}

function setEtage(e) {
  etage = e ? { id: e.id, name: e.name } : null;
  // les noms donnes dans la session valent pour l'etage en cours
  Object.assign(xr, { roomNames: new Map(), namesMatched: false, currentRoom: null });
  try {
    localStorage.setItem(ETAGE_KEY, JSON.stringify(etage && { ...etage, project_id: project && project.id }));
  } catch {
    // stockage indisponible : l'etage vaut pour cette session seulement
  }
}

function etages() {
  const map = new Map();
  for (const r of records.filter(inProject)) {
    if (!r.scan.etage_id) continue;
    const e = map.get(r.scan.etage_id) || { id: r.scan.etage_id, name: r.scan.etage, count: 0, last: "" };
    e.count++;
    if (r.scan.captured_at > e.last) e.last = r.scan.captured_at;
    map.set(e.id, e);
  }
  if (etage && !map.has(etage.id)) map.set(etage.id, { ...etage, count: 0, last: "" });
  return [...map.values()].sort((a, b) => b.last.localeCompare(a.last));
}

// etage le plus recent du projet, sinon un rez-de-chaussee : pas d'etape avant le releve
function defaultEtage() {
  return etages()[0] || { id: uuid(), name: "Rez-de-chaussée" };
}

function chooseEtage(name) {
  setEtage(etages().find((e) => e.name === name) || { id: uuid(), name });
}

const inEtage = (r) => inProject(r) && !!etage && r.scan.etage_id === etage.id;

async function loadScans() {
  records = (await dbAll()).sort((a, b) => b.scan.captured_at.localeCompare(a.scan.captured_at));
  meshes = await meshAll();
  renderScans();
}

function countsText(c) {
  return `${c.wall} murs, ${c.door} p., ${c.window} f.`;
}

function renderScans() {
  const box = $("scans");
  if (!box) return;
  const pending = pendingCount();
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
    return `<tr><td><b>${esc(r.scan.name)}</b><br><span class="muted small">${esc(r.scan.project || "Sans projet")}${r.scan.etage ? " · " + esc(r.scan.etage) : ""} · ${when}</span></td>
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
  let sent3d = 0;
  for (const mesh of meshes.filter((m) => !m.pc_sent)) {
    setStatus(out, `Envoi du maillage 3D de « ${mesh.etage} »…`);
    try {
      await sendMesh(mesh);
      sent3d++;
    } catch (err) {
      setStatus(out, `Échec pour le maillage 3D : ${err.message}`, "err");
      await loadScans();
      return;
    }
  }
  setStatus(out, `${ok} relevé(s)${sent3d ? ` et ${sent3d} maillage(s) 3D` : ""} envoyé(s) au PC.`, "ok");
  await loadScans();
}

function base64(typed) {
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function sendMesh(mesh) {
  const r = await fetch(`${PC_URL}/api/etages/${encodeURIComponent(mesh.etage_id)}/maillage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project_id: mesh.project_id, project: mesh.project, etage: mesh.etage, captured_at: mesh.captured_at,
      vertices: base64(mesh.vertices), indices: base64(mesh.indices), parts: mesh.parts || null,
    }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${await r.text()}`);
  mesh.pc_sent = true;
  await meshPut(mesh);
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
  // un seul fichier pour tous les releves et maillages 3D : le navigateur bloque les
  // telechargements en rafale
  download(`archiscan-lot-${stampOf(new Date().toISOString())}.json`, {
    scans: records.map((r) => r.scan),
    maillages: meshes.map((m) => ({
      etage_id: m.etage_id, project_id: m.project_id, project: m.project, etage: m.etage, captured_at: m.captured_at,
      vertices: base64(m.vertices), indices: base64(m.indices), parts: m.parts || null,
    })),
  });
  for (const rec of records) {
    rec.file_saved = true;
    await dbPut(rec);
  }
  setStatus($("export-status"), `${records.length} relevé(s)${meshes.length ? ` et ${meshes.length} maillage(s) 3D` : ""} enregistré(s) dans Téléchargements.`, "ok");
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
  pendingCapture: null, saving: false, flashColor: null, flashUntil: 0, rays: [], texProg: null,
  rooms: [], roomNames: new Map(), currentRoom: null, namesMatched: false, frame: 0,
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

// ------------------------------------------------------------------ pieces de l'etage
// La configuration de l'espace du casque garde plusieurs pieces, toutes dans le repere de la
// session.

const OTHER_LEVEL = 1.0; // sol a plus de 1 m de celui de depart : un autre niveau, ignore
const SAME_AREA = 0.04; // d'un lancement a l'autre, une piece se reconnait a sa surface (4 %)

function insidePolygon(x, z, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function distToPolygon(x, z, poly) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, az] = poly[j], [bx, bz] = poly[i];
    const dx = bx - ax, dz = bz - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * dx, z - az - t * dz));
  }
  return best;
}

function polygonArea(poly) {
  let s = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) s += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
  return Math.abs(s) / 2;
}

function centerOf(plane) {
  const v = plane.vertices;
  return [0, 1, 2].map((k) => v.reduce((a, p) => a + p[k], 0) / v.length);
}

// Les murs d'une piece de la configuration de l'espace forment une boucle fermee dont les
// coins se touchent exactement ; ceux de la piece voisine sont de l'autre cote de la cloison.
// Chaque boucle est donc une piece. Son sol est celui dont le centre tombe dedans ; portes et
// fenetres suivent le mur qui les porte, plafonds et meubles la boucle qui les contient.
const CORNER = 0.03; // coins communs a moins de 3 cm

function wallBase(p) {
  const ymin = Math.min(...p.vertices.map((v) => v[1]));
  const pts = p.vertices.filter((v) => v[1] - ymin < 0.05).map((v) => [v[0], v[2]]);
  let best = [pts[0], pts[pts.length - 1]], d = -1;
  for (const a of pts) for (const b of pts) {
    const dd = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (dd > d) [best, d] = [[a, b], dd];
  }
  return best;
}

const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < CORNER;

// coins dans l'ordre en suivant les murs de proche en proche
function loopPolygon(segs) {
  const left = segs.slice(1);
  const poly = [segs[0][0]];
  let end = segs[0][1];
  while (left.length) {
    const k = left.findIndex((s) => near(s[0], end) || near(s[1], end));
    if (k < 0) return null; // boucle ouverte
    const [s] = left.splice(k, 1);
    poly.push(end);
    end = near(s[0], end) ? s[1] : s[0];
  }
  return near(end, segs[0][0]) && poly.length >= 3 ? poly : null;
}

function segmentRooms(planes) {
  const walls = planes.filter((p) => kindOf(p.label) === "wall").map((p) => ({ p, seg: wallBase(p) }));
  const parent = walls.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  walls.forEach((a, i) => walls.forEach((b, j) => {
    if (i < j && a.seg.some((x) => b.seg.some((y) => near(x, y)))) parent[find(i)] = find(j);
  }));
  const groups = new Map();
  walls.forEach((w, i) => {
    const g = groups.get(find(i)) || [];
    g.push(w);
    groups.set(find(i), g);
  });

  const floors = planes.filter((p) => kindOf(p.label) === "floor" && Math.abs(centerOf(p)[1]) < OTHER_LEVEL)
    .map((f) => ({ f, c: centerOf(f), area: polygonArea(f.vertices.map((v) => [v[0], v[2]])) }));
  const taken = new Set();
  const rooms = [];
  // les plus grandes boucles d'abord : chacune prend le sol de surface la plus proche
  const loops = [...groups.values()].map((g) => ({ g, loop: g.length >= 3 ? loopPolygon(g.map((w) => w.seg)) : null }))
    .sort((a, b) => (b.loop ? polygonArea(b.loop) : 0) - (a.loop ? polygonArea(a.loop) : 0));
  for (const { g, loop } of loops) {
    const cx = g.reduce((a, w) => a + w.seg[0][0] + w.seg[1][0], 0) / (2 * g.length);
    const cz = g.reduce((a, w) => a + w.seg[0][1] + w.seg[1][1], 0) / (2 * g.length);
    const area = loop ? polygonArea(loop) : 0;
    const match = floors
      .filter((x) => !taken.has(x.f.id) && (loop ? insidePolygon(x.c[0], x.c[2], loop) : Math.hypot(x.c[0] - cx, x.c[2] - cz) < 1.5))
      .sort((a, b) => Math.abs(a.area - area) - Math.abs(b.area - area))[0];
    const floor = match ? match.f : null;
    if (floor) taken.add(floor.id);
    if (!loop && !floor) continue; // quelques murs isoles : pas une piece
    const poly = loop || floor.vertices.map((v) => [v[0], v[2]]);
    rooms.push({
      id: floor ? floor.id : g[0].p.id, poly, area: polygonArea(poly),
      planes: [...(floor ? [floor] : []), ...g.map((w) => w.p)], walls: g,
    });
  }

  for (const p of planes) {
    const kind = kindOf(p.label);
    if (kind === "wall" || kind === "floor") continue;
    const c = centerOf(p);
    let room;
    if (kind === "door" || kind === "window") { // sur le mur le plus proche
      let best = 0.25;
      for (const r of rooms) for (const w of r.walls) {
        const [a, b] = w.seg;
        const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz) || 1;
        const t = ((c[0] - a[0]) * dx + (c[2] - a[1]) * dz) / (len * len);
        if (t < -0.05 || t > 1.05) continue;
        const d = Math.abs(((c[0] - a[0]) * dz - (c[2] - a[1]) * dx) / len);
        if (d < best) [best, room] = [d, r];
      }
    } else { // plafond, meubles : la plus petite piece qui le contient
      room = rooms.filter((r) => insidePolygon(c[0], c[2], r.poly)).sort((a, b) => a.area - b.area)[0]
        || rooms.map((r) => [distToPolygon(c[0], c[2], r.poly), r]).filter(([d]) => d < 0.5).sort((a, b) => a[0] - b[0]).map(([, r]) => r)[0];
    }
    if (room) room.planes.push(p);
  }
  for (const r of rooms) {
    delete r.walls;
    r.counts = { wall: 0, door: 0, window: 0 };
    for (const p of r.planes) {
      const k = kindOf(p.label);
      if (k in r.counts) r.counts[k]++;
    }
  }
  return rooms;
}

// au premier passage de la session : les pieces deja enregistrees de l'etage retrouvent leur nom
function matchSavedNames() {
  const saved = records.filter(inEtage).filter((r) => r.floor_area);
  for (const room of xr.rooms) {
    if (xr.roomNames.has(room.id)) continue;
    const hit = saved.find((r) => Math.abs(r.floor_area - room.area) / r.floor_area < SAME_AREA
      && ![...xr.roomNames.values()].includes(r.scan.name));
    if (hit) xr.roomNames.set(room.id, hit.scan.name);
  }
}

function roomName(room) {
  return xr.roomNames.get(room.id) || null;
}

// maillage 3D de la configuration de l'espace : l'apercu 3D du casque, tel quel, dans le
// repere des plans. Le casque en donne un par piece ; les boites a 8 sommets sont les volumes
// des meubles, laisses de cote. A lire pendant le rappel de l'image (XRFrame valide).
const MESH_MIN_VERTICES = 64;

function captureMesh(frame) {
  const found = [];
  for (const mesh of frame.detectedMeshes || []) {
    if (mesh.vertices.length / 3 < MESH_MIN_VERTICES) continue;
    const pose = frame.getPose(mesh.meshSpace, xr.refSpace);
    if (pose) found.push({ mesh, m: pose.transform.matrix });
  }
  if (!found.length) return null;
  const nv = found.reduce((a, f) => a + f.mesh.vertices.length, 0);
  const ni = found.reduce((a, f) => a + f.mesh.indices.length, 0);
  const vertices = new Float32Array(nv), indices = new Uint32Array(ni), parts = [];
  let vo = 0, io = 0;
  for (const { mesh, m } of found) {
    const src = mesh.vertices;
    for (let i = 0; i + 2 < src.length; i += 3) vertices.set(applyMatrix(m, src[i], src[i + 1], src[i + 2]), vo + i);
    for (let i = 0; i < mesh.indices.length; i++) indices[io + i] = mesh.indices[i] + vo / 3;
    parts.push(mesh.indices.length / 3); // triangles de chaque piece, dans l'ordre
    vo += src.length;
    io += mesh.indices.length;
  }
  return { vertices, indices, parts };
}

async function saveEtage(planes, frame) {
  const mesh = captureMesh(frame);
  const rooms = segmentRooms(planes);
  if (!rooms.length || !etage) {
    setStatus($("status"), "Aucune pièce détectée : configurez l'espace.", "err");
    flash(FLASH_ERR);
    return;
  }
  const at = new Date().toISOString(); // meme heure pour toutes : le PC sait qu'elles vont ensemble
  xr.saving = true;
  try {
    const kept = new Set();
    for (const room of rooms) {
      if (!roomName(room)) xr.roomNames.set(room.id, uniqueRoomName("Pièce"));
      const name = roomName(room);
      const rec = {
        client_id: `${etage.id}/${name}`,
        scan: {
          version: 1, name, project_id: project ? project.id : null, project: project ? project.name : null,
          etage_id: etage.id, etage: etage.name, source: "webxr", user_agent: navigator.userAgent,
          captured_at: at, reference_space: xr.refName, planes: room.planes, meshes: [],
        },
        counts: room.counts,
        floor_area: room.area,
        pc_id: null,
        file_saved: false,
      };
      await dbPut(rec);
      kept.add(rec.client_id);
    }
    // les pieces d'un enregistrement precedent de cet etage sont dans un autre repere : remplacees
    for (const old of records.filter(inEtage)) if (!kept.has(old.client_id)) await dbDelete(old.client_id);
    if (mesh) {
      await meshPut({
        etage_id: etage.id, etage: etage.name, project_id: project ? project.id : null, project: project ? project.name : null,
        captured_at: at, ...mesh, pc_sent: false,
      });
    }
    await loadScans();
    go("home");
    const msg = `${etage.name} enregistré : ${rooms.length} pièce(s)`
      + (mesh ? ` + maillage 3D (${Math.round(mesh.indices.length / 3)} triangles)` : " (pas de maillage 3D)");
    setStatus($("status"), msg, "ok");
    remoteLog(msg);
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
  buttons: [], hover: -1, dirty: true, liveKey: "", naming: null,
  canvas: null, ctx: null, tex: null, quadBuf: null, pos: null, right: null, normal: null,
};

function go(screen) {
  Object.assign(ui, { screen, confirm: false, msg: "", dirty: true });
}

// nom libre parmi les pieces de l'etage ("Chambre (2)"...) ; "Piece" donne "Piece 1", "Piece 2"...
function uniqueRoomName(base) {
  const taken = new Set([...xr.roomNames].filter(([id]) => id !== ui.naming).map(([, n]) => n));
  if (base === "Pièce") {
    for (let i = 1; ; i++) if (!taken.has(`Pièce ${i}`)) return `Pièce ${i}`;
  }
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
    uiText(`Projet : ${project ? project.name : "aucun"}`, 40, 125, 34, INK, "bold");
    uiButton("Changer", 784, 95, 200, 60, () => { ui.page = 0; go("projects"); }, { size: 28 });
    uiText(`Étage : ${etage ? etage.name : "à choisir"}`, 40, 192, 34, etage ? INK : RED, "bold");
    uiButton(etage ? "Changer" : "Choisir", 784, 162, 200, 60, () => { ui.page = 0; go("etages"); },
      { size: 28, primary: !etage });
    const cur = xr.rooms.find((r) => r.id === xr.currentRoom);
    const named = xr.rooms.filter((r) => roomName(r)).length;
    uiText(cur ? `Vous êtes dans : ${roomName(cur) || "pièce non nommée"} (${countsText(cur.counts)})`
      : xr.rooms.length ? "Vous êtes hors des pièces connues." : "Aucune pièce détectée : configurez l'espace.",
    40, 255, 28, cur && !roomName(cur) ? RED : INK, "600");
    const saved3d = etage && meshes.find((m) => m.etage_id === etage.id);
    uiText(`${xr.rooms.length} pièce(s) détectée(s), ${named} nommée(s)`
      + (saved3d ? ` · maillage 3D enregistré${saved3d.pc_sent ? " (sur le PC)" : ""}` : ""), 40, 292, 26, MUTED);
    const pending = pendingCount();
    uiButton("Nommer cette pièce", 40, 325, 460, 90, () => askName(cur.id), { enabled: !!cur });
    uiButton(`Enregistrer l'étage (${xr.rooms.length})`, 524, 325, 460, 90, () => { xr.pendingCapture = "menu"; },
      { primary: true, enabled: !!etage && xr.rooms.length > 0 });
    uiButton(`Pièces de l'étage (${records.filter(inEtage).length})`, 40, 430, 460, 90,
      () => { ui.page = 0; go("list"); }, { enabled: !!etage });
    uiButton(pending ? `Envoyer au PC (${pending})` : "Envoyer au PC", 524, 430, 460, 90,
      () => sendAll(), { enabled: pc.online && pending > 0 });
    uiButton("Configurer l'espace", 40, 535, 460, 90, roomCapture);
    uiButton("Enregistrer les fichiers", 524, 535, 460, 90, () => saveAll(), { enabled: records.length > 0 });
    uiText("Grip : afficher / cacher ce menu   ·   Quitter : bouton Meta, puis « Quitter »", 40, 665, 24, MUTED);
    if (!APP_MODE) uiButton("Quitter", 784, 636, 200, 60, () => xr.session.end(), { danger: true, size: 26 });
  },

  projects() {
    uiText("Projets", 40, 130, 38, INK, "bold");
    const all = projects();
    uiButton(`Nouveau : ${nextProjectName()}`, 284, 95, 340, 70, () => {
      newProject();
      setEtage(defaultEtage());
      go("home");
      setStatus($("status"), `Projet « ${project.name} » créé.`, "ok");
    }, { primary: true, size: 28 });
    confirmButton(`Supprimer « ${project ? project.name : ""} »`, 644, 95, 340, 70, deleteProject,
      { enabled: !!project, size: 26 });
    pagedRows(all, (p, y) => {
      const current = project && p.id === project.id;
      uiButton("", 40, y, 944, 90, () => {
        setProject({ id: p.id, name: p.name });
        setEtage(defaultEtage());
        go("home");
      });
      uiText((current ? "● " : "") + p.name, 70, y + 30, 32, INK, "600");
      uiText(`${p.count} pièce(s)` + (p.last && p.last !== "~" ? ` · dernier relevé ${whenOf({ scan: { captured_at: p.last } })}` : ""),
        70, y + 66, 24, MUTED);
    }, "Aucun projet : créez-en un.", () => go("home"));
  },

  etages() {
    uiText(`Étages : ${project ? project.name : ""}`, 40, 130, 38, INK, "bold");
    uiButton("Nouvel étage", 664, 95, 320, 70, () => go("etageNew"), { primary: true, size: 28 });
    pagedRows(etages(), (e, y) => {
      const current = etage && e.id === etage.id;
      uiButton("", 40, y, 944, 90, () => { setEtage({ id: e.id, name: e.name }); go("home"); });
      uiText((current ? "● " : "") + e.name, 70, y + 30, 32, INK, "600");
      uiText(e.count ? `${e.count} pièce(s) · ${whenOf({ scan: { captured_at: e.last } })}` : "pas encore enregistré",
        70, y + 66, 24, MUTED);
    }, "Aucun étage : créez-en un.", () => go("home"));
  },

  etageNew() {
    uiText("Quel étage allez-vous relever ?", 40, 130, 36, INK, "600");
    ETAGE_NAMES.forEach((n, i) => {
      uiButton(n, 40 + (i % 3) * 320, 180 + Math.floor(i / 3) * 110, 304, 95, () => {
        chooseEtage(n);
        go("home");
        setStatus($("status"), `Étage « ${n} » : parcourez ses pièces, puis « Enregistrer l'étage ».`, "ok");
      }, { size: 30 });
    });
    uiButton("Retour", 40, 600, 944, 90, () => go("etages"));
  },

  name() {
    const room = xr.rooms.find((r) => r.id === ui.naming);
    uiText("Nom de la pièce où vous êtes", 40, 125, 36, INK, "600");
    if (room) uiText(`${countsText(room.counts)}, ${room.area.toFixed(1)} m²`, 40, 160, 26, MUTED);
    const names = [...ROOM_NAMES, uniqueRoomName("Pièce")];
    names.forEach((n, i) => {
      const x = 40 + (i % 3) * 320, y = 190 + Math.floor(i / 3) * 86;
      uiButton(n, x, y, 304, 76, () => {
        const name = uniqueRoomName(n);
        xr.roomNames.set(ui.naming, name);
        go("home");
        setStatus($("status"), `Pièce nommée : ${name}`, "ok");
      }, { size: 30 });
    });
    uiButton("Retour", 40, 630, 944, 76, () => go("home"));
  },

  list() {
    uiText(`Pièces : ${etage ? etage.name : ""}`, 40, 130, 38, INK, "bold");
    confirmButton("Supprimer l'étage", 664, 95, 320, 70, deleteEtage,
      { enabled: records.some(inEtage), size: 28 });
    pagedRows(records.filter(inEtage), (r, y) => {
      uiButton("", 40, y, 944, 90, () => { ui.detail = r.client_id; go("detail"); });
      uiText(r.scan.name, 70, y + 30, 32, INK, "600");
      uiText(`${countsText(r.counts)} · ${whenOf(r)}${r.pc_id ? " · sur le PC" : ""}`, 70, y + 66, 24, MUTED);
    }, "Rien d'enregistré : « Enregistrer l'étage » depuis l'accueil.", () => go("home"));
  },

  detail() {
    const r = records.find((x) => x.client_id === ui.detail);
    if (!r) {
      ui.screen = "list";
      return SCREENS.list();
    }
    uiText(r.scan.name, 40, 130, 40, INK, "bold");
    uiText(`Relevé le ${whenOf(r)}`, 40, 195, 30, MUTED);
    uiText(countsText(r.counts) + (r.floor_area ? `, ${r.floor_area.toFixed(1)} m²` : ""), 40, 240, 30, INK);
    uiText(r.pc_id ? "Envoyé au PC." : "Pas encore envoyé au PC.", 40, 285, 30, r.pc_id ? GREEN : MUTED);
    uiText("Pour la relever à nouveau : « Enregistrer l'étage » refait toutes les pièces.", 40, 340, 26, MUTED);
    confirmButton("Supprimer cette pièce", 40, 460, 460, 100, async () => {
      await dbDelete(r.client_id);
      await loadScans();
      go("list");
      setStatus($("status"), `« ${r.scan.name} » supprimé du casque.`, "ok");
    });
    uiButton("Retour", 524, 460, 460, 100, () => go("list"));
  },
};

// liste paginee (4 lignes) avec Retour et fleches
function pagedRows(items, drawRow, empty, back) {
  const per = 4;
  const pages = Math.max(1, Math.ceil(items.length / per));
  ui.page = Math.min(ui.page, pages - 1);
  if (pages > 1) uiText(`page ${ui.page + 1} / ${pages}`, 40, 165, 24, MUTED);
  if (!items.length) uiText(empty, 40, 230, 30, MUTED);
  items.slice(ui.page * per, ui.page * per + per).forEach((it, i) => drawRow(it, 185 + i * 100));
  uiButton("◀", 40, 600, 200, 90, () => { ui.page--; ui.dirty = true; }, { enabled: ui.page > 0 });
  uiButton("Retour", 260, 600, 504, 90, back);
  uiButton("▶", 784, 600, 200, 90, () => { ui.page++; ui.dirty = true; }, { enabled: ui.page < pages - 1 });
}

// bouton rouge en deux temps : "Supprimer", puis "Confirmer ?"
function confirmButton(label, x, y, w, h, action, opts = {}) {
  uiButton(ui.confirm ? "Confirmer ?" : label, x, y, w, h, () => {
    if (!ui.confirm) {
      ui.confirm = true;
      ui.dirty = true;
      return;
    }
    return action();
  }, { ...opts, danger: true });
}

async function deleteRecords(keep) {
  const gone = records.filter((r) => !keep(r));
  for (const r of gone) await dbDelete(r.client_id);
  await loadScans();
  return gone.length;
}

async function deleteEtage() {
  const name = etage.name;
  await meshDelete(etage.id);
  const n = await deleteRecords((r) => !inEtage(r));
  go("home");
  setStatus($("status"), `${name} supprimé du casque (${n} pièce(s)).`, "ok");
}

async function deleteProject() {
  const name = project.name;
  for (const m of meshes) if ((m.project_id || "") === project.id) await meshDelete(m.etage_id);
  const n = await deleteRecords((r) => !inProject(r));
  const next = projects()[0];
  if (next && next.id) setProject({ id: next.id, name: next.name });
  else newProject();
  setEtage(defaultEtage());
  go("projects");
  setStatus($("status"), `Projet « ${name} » supprimé du casque (${n} pièce(s)).`, "ok");
}

function askName(roomId) {
  ui.naming = roomId;
  go("name");
}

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

// pieces vues par le casque et piece ou se tient l'utilisateur (affichee dans le menu ;
// rien n'est demande en passant d'une piece a l'autre)
function updateRooms(frame, planes) {
  xr.rooms = segmentRooms(planes);
  if (xr.rooms.length && !xr.namesMatched) {
    matchSavedNames();
    xr.namesMatched = true;
  }
  const pose = frame.getViewerPose(xr.refSpace);
  const here = pose && xr.rooms.find((r) => insidePolygon(pose.transform.position.x, pose.transform.position.z, r.poly));
  const id = here ? here.id : null;
  const key = `${id}|${xr.rooms.map((r) => `${r.id}:${roomName(r)}:${r.counts.wall}`).join(",")}`;
  if (key !== ui.liveKey) {
    ui.liveKey = key;
    if (ui.screen === "home") ui.dirty = true;
  }
  xr.currentRoom = id;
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
  if (xr.frame++ % 20 === 0) updateRooms(frame, planes);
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
    xr.pendingCapture = null;
    saveEtage(planes, frame);
  }
  if (ui.dirty && ui.visible) renderPanel();
  draw(frame, planes, now);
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
    Object.assign(xr, {
      t0: performance.now(), firstPlanesAt: 0, pendingCapture: null, rays: [], frame: 0,
      rooms: [], roomNames: new Map(), currentRoom: null, namesMatched: false,
    });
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
  loadEtage();
  if (!etage) setEtage(defaultEtage());
  initXR(); // apres le chargement : le menu connait les releves deja faits
});
checkPC();
setInterval(checkPC, 5000);
