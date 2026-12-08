// ArchiScan - application du casque (navigateur du Quest), utilisable sans cable.
// Lit les plans de la configuration de l'espace par WebXR (plane-detection) et garde
// chaque releve dans le casque (IndexedDB). Plus tard, cable branche : envoi au PC,
// ou fichiers JSON dans Telechargements que le PC recupere par adb.
"use strict";

const $ = (id) => document.getElementById(id);

function setStatus(el, msg, kind = "") {
  el.textContent = msg;
  el.className = "status " + kind;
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
    return `<tr><td><b>${esc(r.scan.name)}</b><br><span class="muted small">${when}</span></td>
      <td>${countsText(r.counts)}<br>${tags}</td>
      <td class="actions">
        <button class="small secondary" data-act="save" data-id="${r.client_id}">Fichier</button>
        <button class="small danger" data-act="delete" data-id="${r.client_id}">Supprimer</button>
      </td></tr>`;
  });
  box.innerHTML = `<table>${rows.join("")}</table>`;
}

function defaultName() {
  return `Pièce ${records.length + 1}`;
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
  roomCaptureAsked: false, autoSaved: false, pendingCapture: null, saving: false,
  flashColor: null, flashUntil: 0, record: null,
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
    const msg = `« ${rec.scan.name} » enregistré (${reason}) : ${countsText(rec.counts)}`;
    remoteLog(msg);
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

// --- rendu minimal : contours des plans en lignes -----------------------------

const VS = `attribute vec3 aPos; attribute vec3 aCol; uniform mat4 uProj; uniform mat4 uView;
varying vec3 vCol; void main() { vCol = aCol; gl_Position = uProj * uView * vec4(aPos, 1.0); }`;
const FS = `precision mediump float; varying vec3 vCol; void main() { gl_FragColor = vec4(vCol, 1.0); }`;

function setupGL(gl) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  xr.prog = {
    p: prog, aPos: gl.getAttribLocation(prog, "aPos"), aCol: gl.getAttribLocation(prog, "aCol"),
    uProj: gl.getUniformLocation(prog, "uProj"), uView: gl.getUniformLocation(prog, "uView"),
  };
  xr.buf = gl.createBuffer();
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
  return new Float32Array(data);
}

function draw(frame, planes, now) {
  const gl = xr.gl;
  const layer = xr.session.renderState.baseLayer;
  const pose = frame.getViewerPose(xr.refSpace);
  gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
  gl.clearColor(0, 0, 0, 0); // transparent : on voit le passthrough
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (!pose) return;
  const lines = buildLines(planes, now);
  if (!lines.length) return;
  const P = xr.prog;
  gl.useProgram(P.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, xr.buf);
  gl.bufferData(gl.ARRAY_BUFFER, lines, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(P.aPos);
  gl.vertexAttribPointer(P.aPos, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(P.aCol);
  gl.vertexAttribPointer(P.aCol, 3, gl.FLOAT, false, 24, 12);
  for (const view of pose.views) {
    const vp = layer.getViewport(view);
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    gl.uniformMatrix4fv(P.uProj, false, view.projectionMatrix);
    gl.uniformMatrix4fv(P.uView, false, view.transform.inverse.matrix);
    gl.drawArrays(gl.LINES, 0, lines.length / 6);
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
  // pas de configuration de l'espace : on la propose une fois
  if (!planes.length && !xr.roomCaptureAsked && now - xr.t0 > 3000) {
    xr.roomCaptureAsked = true;
    if (session.initiateRoomCapture) {
      remoteLog("Aucun plan : lancement de la configuration de l'espace.");
      session.initiateRoomCapture().catch((e) => remoteLog("initiateRoomCapture : " + e, "warn"));
    } else {
      remoteLog("Aucun plan et initiateRoomCapture indisponible.", "warn");
    }
  }
  if (!xr.autoSaved && xr.firstPlanesAt && now - xr.firstPlanesAt > 2000) {
    xr.autoSaved = true;
    xr.pendingCapture = "auto";
  }
  // le XRFrame n'est valide que pendant ce rappel : la capture se fait ici
  if (xr.pendingCapture && !xr.saving) {
    const reason = xr.pendingCapture;
    xr.pendingCapture = null;
    saveScan(frame, reason);
  }
  draw(frame, planes, now);
}

function newRecord() {
  const name = $("room-name").value.trim() || defaultName();
  return {
    client_id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    scan: { version: 1, name, source: "webxr", user_agent: navigator.userAgent, planes: [], meshes: [] },
    counts: { wall: 0, door: 0, window: 0 },
    pc_id: null,
    file_saved: false,
  };
}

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
      t0: performance.now(), firstPlanesAt: 0, roomCaptureAsked: false, autoSaved: false,
      pendingCapture: null, record: newRecord(),
    });
    session.addEventListener("select", () => { xr.pendingCapture = "gachette"; });
    session.addEventListener("squeeze", () => session.end());
    session.addEventListener("end", async () => {
      xr.session = null;
      btn.disabled = false;
      await loadScans();
      $("room-name").value = defaultName();
      if (APP_MODE) {
        await checkPC();
        if (pc.online) await sendAll(); // cable branche et ArchiScan lance : envoi direct
      }
    });
    remoteLog(`Session immersive-ar demarree (repere ${xr.refName}).`);
    session.requestAnimationFrame(onFrame);
  } catch (err) {
    btn.disabled = false;
    setStatus($("status"), "Impossible de démarrer : " + err.message, "err");
    remoteLog("requestSession : " + err, "error");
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
loadScans().then(() => {
  $("room-name").value = defaultName();
  initXR(); // apres le chargement : le nom par defaut tient compte des releves deja faits
});
checkPC();
setInterval(() => { if (!xr.session) checkPC(); }, 5000);
