// AppCasque2 - detection en direct des murs, portes et fenetres (Quest, realite mixte).
// Lit la configuration de l'espace par WebXR (plane-detection) et colore, sur les vraies
// surfaces, les murs, les portes et les fenetres avec leurs dimensions. Rien n'est enregistre.
"use strict";

const $ = (id) => document.getElementById(id);
// lancee par l'icone de l'app installee : pas de page 2D, on entre tout de suite en realite
// mixte (le clic sur l'icone vaut geste de l'utilisateur)
const APP_MODE = new URLSearchParams(location.search).get("app") === "immersive";

// couleurs (r, g, b, opacite) du remplissage et du contour
const KINDS = {
  wall: { fill: [1, 1, 1, 0.12], line: [0.9, 0.9, 0.9, 1], lift: 0.003 },
  door: { fill: [0.2, 0.85, 0.4, 0.35], line: [0.2, 0.85, 0.4, 1], lift: 0.012 },
  window: { fill: [0.25, 0.6, 1.0, 0.35], line: [0.25, 0.6, 1.0, 1], lift: 0.012 },
};
const LABEL_HEIGHT = 0.07; // hauteur d'une ligne de cote dans la piece (m)
// sans aucune surface au bout de ce delai, le casque n'a pas de configuration de l'espace : on
// la propose (une seule fois par session). Les surfaces peuvent mettre quelques secondes a venir.
const ROOM_CAPTURE_DELAY_MS = 8000;

// seuls les murs (pas la decoration murale, ni les murs invisibles des pieces ouvertes),
// les portes et les fenetres
function kindOf(label) {
  const l = (label || "").toLowerCase();
  if (l.includes("door")) return "door";
  if (l.includes("window")) return "window";
  if (l === "wall" || l === "wall face") return "wall";
  return null;
}

const xr = {
  session: null, gl: null, refSpace: null, flat: null, tex: null, buf: null,
  labels: true, captureAsked: false, t0: 0, textures: new Map(), message: null, rescan: false,
};

// message flottant devant l'utilisateur pendant ms millisecondes
function say(lines, ms) {
  xr.message = { lines, until: performance.now() + ms };
}

// ------------------------------------------------------------------ surfaces detectees

function applyMatrix(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function collect(frame) {
  const out = [];
  for (const plane of frame.detectedPlanes || []) {
    const kind = kindOf(plane.semanticLabel);
    if (!kind) continue;
    const pose = frame.getPose(plane.planeSpace, xr.refSpace);
    if (!pose) continue;
    const m = pose.transform.matrix;
    const verts = plane.polygon.map((p) => applyMatrix(m, p.x, p.y, p.z));
    const n = [m[4], m[5], m[6]]; // axe y du plan = normale, tournee vers la piece
    const c = [0, 1, 2].map((k) => verts.reduce((a, v) => a + v[k], 0) / verts.length);
    out.push({ kind, verts, n, c });
  }
  return out;
}

// largeur (plus grande distance au sol entre deux sommets), hauteur, bas de la surface
function dims(s) {
  const ys = s.verts.map((v) => v[1]);
  let width = 0;
  for (const a of s.verts) for (const b of s.verts) width = Math.max(width, Math.hypot(a[0] - b[0], a[2] - b[2]));
  return { width, height: Math.max(...ys) - Math.min(...ys), bottom: Math.min(...ys) };
}

const cm = (v) => Math.round(v * 100);

function labelOf(s) {
  const d = dims(s);
  if (s.kind === "wall") return [`${d.width.toFixed(2).replace(".", ",")} m`];
  if (s.kind === "door") return [`Porte ${cm(d.width)} × ${cm(d.height)}`];
  return [`Fenêtre ${cm(d.width)} × ${cm(d.height)}`, `allège ${cm(Math.max(d.bottom, 0))}`];
}

// ------------------------------------------------------------------ rendu

const VS_FLAT = `attribute vec3 aPos; attribute vec4 aCol; uniform mat4 uProj; uniform mat4 uView;
varying vec4 vCol; void main() { vCol = aCol; gl_Position = uProj * uView * vec4(aPos, 1.0); }`;
// couleurs premultipliees : la couche WebXR est composee ainsi sur le passthrough
const FS_FLAT = `precision mediump float; varying vec4 vCol;
void main() { gl_FragColor = vec4(vCol.rgb * vCol.a, vCol.a); }`;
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
  xr.flat = program(gl, VS_FLAT, FS_FLAT, ["aPos", "aCol"]);
  xr.tex = program(gl, VS_TEX, FS_TEX, ["aPos", "aUV"]);
  xr.buf = gl.createBuffer();
}

// etiquette : texte blanc sur fond sombre arrondi, mise en cache par texte
function labelTexture(lines) {
  const key = lines.join("\n");
  if (xr.textures.has(key)) return xr.textures.get(key);
  const font = "600 56px system-ui, sans-serif";
  const canvas = document.createElement("canvas");
  const c = canvas.getContext("2d");
  c.font = font;
  const w = Math.ceil(Math.max(...lines.map((l) => c.measureText(l).width))) + 48;
  const h = 72 * lines.length + 24;
  canvas.width = w;
  canvas.height = h;
  c.fillStyle = "rgba(20, 24, 30, 0.78)";
  c.beginPath();
  c.roundRect(0, 0, w, h, 24);
  c.fill();
  c.font = font;
  c.fillStyle = "#fff";
  c.textAlign = "center";
  c.textBaseline = "middle";
  lines.forEach((l, i) => c.fillText(l, w / 2, 12 + 72 * i + 36));
  const gl = xr.gl;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const item = { tex, aspect: w / h, lines: lines.length };
  xr.textures.set(key, item);
  return item;
}

const lifted = (v, n, d) => [v[0] + n[0] * d, v[1] + n[1] * d, v[2] + n[2] * d];

function geometry(surfaces) {
  const tris = [], lines = [];
  // murs d'abord : portes et fenetres, posees dessus, passent devant
  for (const kind of ["wall", "door", "window"]) {
    for (const s of surfaces.filter((x) => x.kind === kind)) {
      const k = KINDS[kind];
      const v = s.verts.map((p) => lifted(p, s.n, k.lift));
      for (let i = 1; i + 1 < v.length; i++) tris.push(...v[0], ...k.fill, ...v[i], ...k.fill, ...v[i + 1], ...k.fill);
      for (let i = 0; i < v.length; i++) lines.push(...v[i], ...k.line, ...v[(i + 1) % v.length], ...k.line);
    }
  }
  return { tris: new Float32Array(tris), lines: new Float32Array(lines) };
}

// dessine pour chaque oeil
function eachView(gl, pose, layer, P, draw) {
  for (const view of pose.views) {
    const vp = layer.getViewport(view);
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    gl.uniformMatrix4fv(P.uProj, false, view.projectionMatrix);
    gl.uniformMatrix4fv(P.uView, false, view.transform.inverse.matrix);
    draw();
  }
}

function drawFlat(gl, pose, layer, data, mode) {
  if (!data.length) return;
  const P = xr.flat;
  gl.useProgram(P.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, xr.buf);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(P.aPos);
  gl.vertexAttribPointer(P.aPos, 3, gl.FLOAT, false, 28, 0);
  gl.enableVertexAttribArray(P.aCol);
  gl.vertexAttribPointer(P.aCol, 4, gl.FLOAT, false, 28, 12);
  eachView(gl, pose, layer, P, () => gl.drawArrays(mode, 0, data.length / 7));
  gl.disableVertexAttribArray(P.aCol);
}

// etiquettes ({lines, c} : texte et centre) tournees vers l'utilisateur
function drawLabels(gl, pose, layer, items) {
  const head = pose.transform.position;
  const P = xr.tex;
  gl.useProgram(P.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, xr.buf);
  gl.enableVertexAttribArray(P.aPos);
  gl.enableVertexAttribArray(P.aUV);
  for (const { lines, c } of items) {
    const t = labelTexture(lines);
    let vx = head.x - c[0], vz = head.z - c[2];
    const len = Math.hypot(vx, vz) || 1;
    vx /= len;
    vz /= len;
    const h = LABEL_HEIGHT * t.lines + 0.02, w = h * t.aspect;
    const r = [vz * w / 2, 0, -vx * w / 2]; // vers la droite de l'utilisateur
    const corner = (sx, sy) => [c[0] + r[0] * sx, c[1] + (sy * h) / 2, c[2] + r[2] * sx];
    const q = [
      ...corner(-1, 1), 0, 0, ...corner(-1, -1), 0, 1, ...corner(1, 1), 1, 0,
      ...corner(1, 1), 1, 0, ...corner(-1, -1), 0, 1, ...corner(1, -1), 1, 1,
    ];
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(q), gl.DYNAMIC_DRAW);
    gl.vertexAttribPointer(P.aPos, 3, gl.FLOAT, false, 20, 0);
    gl.vertexAttribPointer(P.aUV, 2, gl.FLOAT, false, 20, 12);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    eachView(gl, pose, layer, P, () => gl.drawArrays(gl.TRIANGLES, 0, 6));
  }
  gl.disableVertexAttribArray(P.aUV);
}

function onFrame(t, frame) {
  const session = frame.session;
  session.requestAnimationFrame(onFrame);
  const surfaces = collect(frame);
  if (!xr.captureAsked && performance.now() - xr.t0 > ROOM_CAPTURE_DELAY_MS && !(frame.detectedPlanes || new Set()).size) {
    roomCapture(session);
  }
  const gl = xr.gl;
  const layer = session.renderState.baseLayer;
  const pose = frame.getViewerPose(xr.refSpace);
  gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
  gl.clearColor(0, 0, 0, 0); // transparent : on voit le passthrough
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (!pose) return;
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const g = geometry(surfaces);
  drawFlat(gl, pose, layer, g.tris, gl.TRIANGLES);
  drawFlat(gl, pose, layer, g.lines, gl.LINES);
  // cotes a quelques centimetres devant leur surface ; un mur les cache
  if (xr.labels) drawLabels(gl, pose, layer, surfaces.map((s) => ({ lines: labelOf(s), c: lifted(s.c, s.n, 0.05) })));
  // message : 1,1 m devant l'utilisateur, un peu sous les yeux, jamais cache
  if (xr.message && performance.now() < xr.message.until) {
    const m = pose.transform.matrix, h = pose.transform.position;
    const len = Math.hypot(m[8], m[10]) || 1;
    const c = [h.x - (m[8] / len) * 1.1, h.y - 0.25, h.z - (m[10] / len) * 1.1];
    gl.disable(gl.DEPTH_TEST);
    drawLabels(gl, pose, layer, [{ lines: xr.message.lines, c }]);
  }
}

// ------------------------------------------------------------------ session

// scan de l'espace par le casque (configuration de l'espace) : murs, portes, fenetres a jour
function roomCapture(session) {
  xr.captureAsked = true;
  if (!session.initiateRoomCapture) {
    say(["Scan indisponible ici :", "Paramètres > Espace physique"], 5000);
    return;
  }
  say(["Scan de l'espace…"], 3000);
  session.initiateRoomCapture()
    .then(() => say(["Espace mis à jour"], 3000))
    .catch((err) => say(["Scan impossible", err.message], 5000));
}

// gachette : nouveau scan. Le Quest n'en autorise qu'un par session : la fois suivante, on
// ouvre une nouvelle session (le geste de la gachette l'autorise) qui scanne des son debut
function onSelect() {
  if (!xr.captureAsked) {
    roomCapture(xr.session);
    return;
  }
  xr.rescan = true;
  xr.session.end();
}

// premier lancement de l'app installee : le navigateur refuse la session pendant que le casque
// demande l'acces aux murs ; une fois l'autorisation donnee, on reessaie
const XR_RETRIES = 20;
let xrRetries = 0;

async function startXR(scan = false) {
  const btn = $("start");
  btn.disabled = true;
  try {
    const session = await navigator.xr.requestSession("immersive-ar", {
      requiredFeatures: ["plane-detection"],
      optionalFeatures: ["local-floor"],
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
    } catch {
      xr.refSpace = await session.requestReferenceSpace("local");
    }
    Object.assign(xr, { t0: performance.now(), captureAsked: false, labels: true });
    session.addEventListener("squeeze", () => { xr.labels = !xr.labels; }); // grip : cotes
    session.addEventListener("select", onSelect);
    session.addEventListener("end", () => {
      xr.session = null;
      btn.disabled = false;
      if (xr.rescan) {
        xr.rescan = false;
        startXR(true);
      }
    });
    session.requestAnimationFrame(onFrame);
    if (scan) setTimeout(() => roomCapture(session), 500);
    else say(["Gâchette : scanner l'espace", "Grip : afficher / masquer les cotes"], 6000);
    $("status").textContent = "";
  } catch (err) {
    btn.disabled = false;
    $("status").textContent = "Impossible de démarrer : " + err.message;
    if (APP_MODE && err.name === "NotSupportedError" && xrRetries++ < XR_RETRIES) setTimeout(startXR, 1500);
  }
}

async function initXR() {
  const el = $("support");
  if (!navigator.xr) {
    el.textContent = "WebXR indisponible : ouvrez cette page dans le navigateur du casque.";
    return;
  }
  const ok = await navigator.xr.isSessionSupported("immersive-ar").catch(() => false);
  el.textContent = ok ? "Casque prêt." : "Ce navigateur ne gère pas la réalité mixte WebXR.";
  $("start").disabled = !ok;
  if (ok && APP_MODE) startXR();
}

$("start").addEventListener("click", () => startXR());
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
initXR();
