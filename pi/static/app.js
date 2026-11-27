"use strict";
/* Disc Image Studio · Pi web front end. Plain ES2020, no build step. */

const $ = (id) => document.getElementById(id);
const S = {
  token: "", status: null, presets: { builtIn: [], user: [] }, files: null, calibs: [],
  jobs: [], selectedJob: null, waiters: new Map(), lastJobStatus: new Map(),
};

// ------------------------------------------------------------------ utilities
function toast(message, isError = false) {
  const el = $("toast");
  el.textContent = message;
  el.className = isError ? "err" : "";
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), isError ? 9000 : 3500);
}

async function api(method, path, body) {
  const init = { method, headers: { "X-Token": S.token } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch("/api/" + path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`);
  return data;
}

async function uploadBlob(path, blob) {
  const response = await fetch("/api/" + path, { method: "POST", headers: { "X-Token": S.token }, body: blob });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`);
  return data;
}

const fileUrl = (rel) => `/files/${rel.split("/").map(encodeURIComponent).join("/")}?token=${encodeURIComponent(S.token)}&t=${Date.now()}`;
const safeName = (name) => name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 100) || "file";
const bytes = (n) => n > 1e9 ? (n / 1e9).toFixed(2) + " GB" : n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : (n / 1e3).toFixed(0) + " kB";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const option = (value, label, selected = false) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;

function guard(fn) {
  return async (...args) => {
    try { await fn(...args); } catch (error) { toast(error.message, true); console.error(error); }
  };
}

function whenJobDone(job, callback) { S.waiters.set(job.id, callback); }

// ------------------------------------------------------------------ geometry forms
const GEOM_FIELDS = [
  ["totalSectors", "Total sectors", 1],
  ["usableSectors", "Usable sectors", 1],
  ["innerRadiusMm", "Inner radius mm", "any"],
  ["outerRadiusMm", "Outer radius mm", "any"],
  ["channelBitLengthNm", "Channel bit nm", "any"],
  ["pitchLinear", "Pitch c1", "any"],
  ["pitchQuadratic", "Pitch c2", "any"],
  ["pitchCubic", "Pitch c3", "any"],
];

function buildGeometry(container) {
  container.innerHTML = GEOM_FIELDS.map(([key, label, step]) =>
    `<label>${label}<input type="number" step="${step}" data-key="${key}"></label>`).join("");
}

function setGeometry(container, preset) {
  for (const input of container.querySelectorAll("input")) {
    const key = input.dataset.key;
    let value = preset?.[key];
    if (value === undefined && key === "pitchLinear") value = 0;
    if (value === undefined && key === "pitchQuadratic") value = 0;
    if (value === undefined && key === "pitchCubic") value = 0;
    if (value === undefined && key === "usableSectors") value = preset?.totalSectors;
    if (value === undefined && key === "channelBitLengthNm") value = 133.3;
    input.value = value ?? "";
  }
}

function readGeometry(container) {
  const g = {};
  for (const input of container.querySelectorAll("input")) {
    if (input.value === "") throw new Error(`Fill in ${input.parentElement.textContent.trim()}.`);
    g[input.dataset.key] = Number(input.value);
  }
  return g;
}

function allPresets() {
  return [
    ...S.presets.user.map((p) => ({ ...p, label: `★ ${p.displayName || p.id}` })),
    ...S.presets.builtIn.map((p) => ({ ...p, label: p.displayName || p.id })),
  ];
}

function fillPresetSelect(select, preferred) {
  const list = allPresets();
  const current = select.value || preferred;
  select.innerHTML = list.map((p) => option(p.id, p.label, p.id === current)).join("");
  return list;
}

function presetById(id) { return allPresets().find((p) => p.id === id); }

// ------------------------------------------------------------------ tabs, status, jobs
function showTab(name) {
  for (const button of document.querySelectorAll("#tabs button")) button.classList.toggle("active", button.dataset.tab === name);
  for (const tab of document.querySelectorAll(".tab")) tab.classList.toggle("hidden", tab.id !== "tab-" + name);
  if (name === "calibrate") requestAnimationFrame(() => Calib.resize());
}

async function refreshStatus() {
  S.status = await api("GET", "status");
  const s = S.status;
  const missing = Object.entries(s.tools).filter(([, ok]) => !ok).map(([name]) => name);
  $("statusline").innerHTML =
    `${s.cliFound ? "" : '<span class="bad">CLI not found: ' + esc(s.cli) + " · </span>"}` +
    `drives: ${s.drives.length ? esc(s.drives.join(", ")) : '<span class="bad">none</span>'}` +
    (missing.length ? ` · <span class="warn">missing: ${esc(missing.join(", "))}</span>` : "") +
    (s.burning ? ' · <b class="warn">burning</b>' : "");
  const devices = s.drives.length ? s.drives : [s.device];
  $("deviceSelect").innerHTML = devices.map((d) => option(d, d, d === s.device)).join("");
  $("burnBackend").value = s.backend;
}

async function refreshJobs() {
  S.jobs = await api("GET", "jobs");
  for (const job of S.jobs) {
    const previous = S.lastJobStatus.get(job.id);
    if (previous && previous !== job.status && ["done", "failed", "cancelled"].includes(job.status)) {
      toast(`${job.title}: ${job.status}${job.error ? " — " + job.error : ""}`, job.status === "failed");
      const waiter = S.waiters.get(job.id);
      S.waiters.delete(job.id);
      if (waiter) guard(waiter)(job);
      refreshFiles().catch(() => {});
    }
    S.lastJobStatus.set(job.id, job.status);
  }
  renderJobs();
  if (S.selectedJob) {
    const full = await api("GET", "jobs/" + S.selectedJob).catch(() => null);
    $("jobLog").textContent = full ? full.log.join("\n") : "";
  }
}

function renderJobs() {
  $("jobList").innerHTML = S.jobs.slice(0, 25).map((job) => {
    const running = job.status === "running";
    const pct = job.progress == null ? 0 : job.progress;
    const bar = running || job.status === "queued"
      ? `<div class="bar ${job.progress == null ? "indet" : ""}"><i style="width:${pct}%"></i></div>` : "";
    const cls = job.status === "failed" ? "bad" : job.status === "done" ? "good" : "";
    const cancel = (job.status === "queued" || (running && job.kind !== "burn"))
      ? ` <button class="ghost" data-cancel="${job.id}">Cancel</button>` : "";
    return `<div class="job" data-job="${job.id}"><div class="title">${esc(job.title)}</div>
      <div class="meta"><span class="${cls}">${esc(job.status)}</span>${job.step ? " · " + esc(job.step) : ""}${job.progress != null && running ? " · " + pct.toFixed(1) + "%" : ""}${cancel}</div>
      ${bar}${job.error ? `<div class="bad meta">${esc(job.error)}</div>` : ""}</div>`;
  }).join("") || '<p class="muted">No jobs yet.</p>';
  $("jobLog").classList.toggle("hidden", !S.selectedJob);
}

// ------------------------------------------------------------------ files & presets
async function refreshFiles() {
  S.files = await api("GET", "files");
  S.calibs = await api("GET", "calib");
  const f = S.files;
  const images = f.uploads.filter((u) => /\.(png|jpe?g|bmp|gif|tga|psd|hdr)$/i.test(u.name));
  const currentImage = $("imageSelect").value;
  $("imageSelect").innerHTML = option("", "—") + images.map((u) => option(u.name, u.name, u.name === currentImage)).join("");
  $("genDataDir").innerHTML = f.data.map((d) => option(d, d)).join("") || option("", "(create a folder in <work>/data)");

  const burnable = [
    ...f.isos.map((i) => ({ path: i.path, label: `${i.name} (${bytes(i.size)})` })),
    ...S.calibs.filter((c) => c.hasTarget).map((c) => ({ path: `calib/${c.name}/target.iso`, label: `Calibration target: ${c.name}` })),
  ];
  const currentIso = $("burnIso").value;
  $("burnIso").innerHTML = burnable.map((b) => option(b.path, b.label, b.path === currentIso)).join("") || option("", "(no images yet)");

  $("isoTable").innerHTML = f.isos.map((i) => `<tr><td>${esc(i.name)}</td><td class="num">${bytes(i.size)}</td>
      <td><button class="ghost" data-burn="${esc(i.path)}">Burn…</button> <a href="${fileUrl(i.path)}" download>Download</a>
      <button class="ghost danger" data-del="${esc(i.path)}">Delete</button></td></tr>`).join("")
    || '<tr><td class="muted">No ISOs yet.</td></tr>';
  $("uploadTable").innerHTML = [...f.uploads, ...f.previews].map((u) => `<tr><td><a href="${fileUrl(u.path)}" target="_blank">${esc(u.path)}</a></td>
      <td class="num">${bytes(u.size)}</td><td><button class="ghost danger" data-del="${esc(u.path)}">Delete</button></td></tr>`).join("")
    || '<tr><td class="muted">Nothing uploaded.</td></tr>';
  $("statusline").dataset.free = f.freeBytes;
  Calib.refreshList();
}

async function refreshPresets() {
  S.presets = await api("GET", "presets");
  fillPresetSelect($("genPreset"), "dvd-5-120mm");
  fillPresetSelect($("calibPreset"), "ritek-dvd-r-e-series");
  if (!$("genGeometry").dataset.touched) setGeometry($("genGeometry"), presetById($("genPreset").value));
  setGeometry($("calibGeometry"), presetById($("calibPreset").value));
  $("presetTable").innerHTML = allPresets().map((p) => `<tr><td>${esc(p.label)}</td>
      <td class="num">${p.innerRadiusMm?.toFixed(3)}–${p.outerRadiusMm?.toFixed(3)} mm</td>
      <td class="num">${p.totalSectors}</td>
      <td>${p.builtIn ? "" : `<button class="ghost danger" data-delpreset="${esc(p.id)}">Delete</button>`}</td></tr>`).join("");
}

// ------------------------------------------------------------------ burn tab
async function checkMedia() {
  $("mediaInfo").innerHTML = '<dt>…</dt><dd>reading disc</dd>';
  const info = await api("POST", "media", { device: $("deviceSelect").value });
  const rows = [
    ["Drive", info.drive], ["Media", info.media_type], ["Media ID", info.media_id],
    ["Status", info.disc_status + (info.blank ? " ✓" : "")], ["Free blocks", info.free_blocks],
    ["Write speeds", (info.write_speeds || []).join(", ")],
  ];
  $("mediaInfo").innerHTML = (info.ok ? "" : `<dt class="bad">Error</dt><dd class="bad">${esc(info.error)}</dd>`)
    + rows.filter(([, v]) => v !== "" && v != null).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  $("mediaRaw").textContent = info.raw || "";
  if (info.media_id) $("calibMediaId").value ||= info.media_id;
  return info;
}

async function startBurn() {
  const iso = $("burnIso").value;
  if (!iso) throw new Error("Pick an image to burn.");
  const dry = $("burnDry").checked;
  const speed = Number($("burnSpeed").value);
  if (!dry && !confirm(`Burn ${iso} at ${speed}× to the disc in ${$("deviceSelect").value}?\nDVD-R is write-once.`)) return;
  const job = await api("POST", "jobs", {
    type: "burn", iso, speed, dryRun: dry, device: $("deviceSelect").value,
    backend: $("burnBackend").value, notes: $("burnNotes").value,
  });
  S.selectedJob = job.id;
  toast("Burn queued. The disc is checked again right before writing.");
  refreshJobs();
}

// ------------------------------------------------------------------ generate tab
async function rasterizeSvg(file, size = 2048) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error("Could not read the SVG.")); img.src = url; });
    const canvas = document.createElement("canvas");
    const ratio = (img.naturalWidth || size) / (img.naturalHeight || size);
    canvas.width = ratio >= 1 ? size : Math.round(size * ratio);
    canvas.height = ratio >= 1 ? Math.round(size / ratio) : size;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  } finally { URL.revokeObjectURL(url); }
}

async function uploadImage() {
  const file = $("imageFile").files[0];
  if (!file) return;
  let blob = file;
  let name = safeName(file.name);
  if (/\.svg$/i.test(file.name) || file.type === "image/svg+xml") {
    blob = await rasterizeSvg(file);
    name = name.replace(/\.svg$/i, "") + ".png";
  }
  const result = await uploadBlob(`upload?kind=image&name=${encodeURIComponent(name)}`, blob);
  await refreshFiles();
  $("imageSelect").value = result.name;
  showImagePreview();
  if (!$("genOutput").value) $("genOutput").value = result.name.replace(/\.[^.]+$/, "");
  toast(`Uploaded ${result.name}`);
}

function showImagePreview() {
  const name = $("imageSelect").value;
  $("imagePreview").src = name ? fileUrl("uploads/" + name) : "";
}

function generateBody() {
  const image = $("imageSelect").value;
  if (!image) throw new Error("Upload or pick a picture first.");
  return {
    image,
    presetId: $("genPreset").value,
    ...readGeometry($("genGeometry")),
    tone: { dither: Number($("genDither").value), brightness: Number($("genBright").value) },
    startAngleDeg: Number($("genAngle").value),
  };
}

async function projectionPreview() {
  const job = await api("POST", "jobs", { type: "preview", ...generateBody() });
  whenJobDone(job, (done) => { if (done.status === "done") $("projImg").src = fileUrl(done.result.preview); });
  refreshJobs();
}

async function generateIso() {
  const body = generateBody();
  const output = safeName($("genOutput").value || body.image.replace(/\.[^.]+$/, ""));
  const mode = document.querySelector("input[name=genMode]:checked").value;
  Object.assign(body, { type: "generate", output, mode, readbackPreview: true });
  if (mode === "hybrid") Object.assign(body, {
    dataDir: $("genDataDir").value, filePosition: $("genFilePos").value, volumeLabel: $("genLabel").value,
  });
  const job = await api("POST", "jobs", body);
  S.selectedJob = job.id;
  whenJobDone(job, (done) => {
    if (done.status !== "done") return;
    if (done.result.readback) $("readbackImg").src = fileUrl(done.result.readback);
    $("burnIso").value = done.result.iso;
  });
  toast("Generation queued. A full disc can take a while on a Pi.");
  refreshJobs();
}

// ------------------------------------------------------------------ calibration editor
const Calib = (() => {
  const RECT_RADIUS_MM = 62;   // rectified canvas half-width
  const RECT_SIZE = 1400;      // rectified canvas pixels
  const HIT_PX = 9;
  let session = null;          // entry from /api/calib
  let photo = null;            // HTMLImageElement
  let source = null;           // ImageData of the photo
  let rectCanvas = null;       // offscreen rectified photo
  let matrix = null, inverse = null; // disc mm -> photo px and back
  let pts = { outer: [], hole: [], curve: [] };  // outer/hole in photo px, curve in disc mm
  let fit = null, selected = 0;
  let view = { scale: 1, ox: 0, oy: 0 };
  let drag = null;
  const canvas = $("calibCanvas");
  const ctx = canvas.getContext("2d");

  const mode = () => document.querySelector("input[name=calibMode]:checked").value;
  const rectified = () => $("showRect").checked && rectCanvas;

  function hom(m, x, y) {
    const d = m[6] * x + m[7] * y + m[8];
    return [(m[0] * x + m[1] * y + m[2]) / d, (m[3] * x + m[4] * y + m[5]) / d];
  }

  function invert(m) {
    const r = [
      m[4] * m[8] - m[5] * m[7], m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4],
      m[5] * m[6] - m[3] * m[8], m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5],
      m[3] * m[7] - m[4] * m[6], m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3],
    ];
    const det = m[0] * r[0] + m[1] * r[3] + m[2] * r[6];
    return r.map((v) => v / det);
  }

  // Image-space of the current view: photo pixels, or rectified pixels.
  const step = (2 * RECT_RADIUS_MM) / RECT_SIZE;
  const mmToRect = ([x, y]) => [(x + RECT_RADIUS_MM) / step - 0.5, (y + RECT_RADIUS_MM) / step - 0.5];
  const rectToMm = ([x, y]) => [(x + 0.5) * step - RECT_RADIUS_MM, (y + 0.5) * step - RECT_RADIUS_MM];
  const photoToView = (p) => rectified() ? mmToRect(hom(inverse, p[0], p[1])) : p;
  const mmToView = (p) => rectified() ? mmToRect(p) : hom(matrix, p[0], p[1]);
  const viewToPhoto = (p) => rectified() ? hom(matrix, ...rectToMm(p)) : p;
  const viewToMm = (p) => rectified() ? rectToMm(p) : hom(inverse, p[0], p[1]);
  const toScreen = ([x, y]) => [view.ox + x * view.scale, view.oy + y * view.scale];
  const toImage = (sx, sy) => [(sx - view.ox) / view.scale, (sy - view.oy) / view.scale];

  function resize() {
    const ratio = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (!view.fitted) fitView();
    draw();
  }

  function fitView() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const iw = rectified() ? RECT_SIZE : photo?.naturalWidth || 1000;
    const ih = rectified() ? RECT_SIZE : photo?.naturalHeight || 1000;
    view.scale = Math.min(w / iw, h / ih) * 0.96;
    view.ox = (w - iw * view.scale) / 2;
    view.oy = (h - ih * view.scale) / 2;
    view.fitted = true;
    draw();
  }

  function dot(p, color, r = 4, ring = false) {
    const [x, y] = toScreen(p);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    if (ring) { ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke(); }
    else { ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = "#000"; ctx.lineWidth = 1; ctx.stroke(); }
  }

  function polyline(points, color, width = 2, dash = []) {
    if (points.length < 2) return;
    ctx.beginPath();
    points.forEach((p, i) => { const [x, y] = toScreen(p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash); ctx.stroke(); ctx.setLineDash([]);
  }

  function circleMm(radius) {
    const out = [];
    for (let i = 0; i <= 180; i++) {
      const a = (i / 180) * Math.PI * 2;
      out.push(mmToView([radius * Math.cos(a), radius * Math.sin(a)]));
    }
    return out;
  }

  function draw() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    if (!photo) {
      ctx.fillStyle = "#888"; ctx.font = "14px system-ui"; ctx.fillText("Upload a photo of the burned target.", 20, 30);
      return;
    }
    ctx.imageSmoothingEnabled = view.scale < 2;
    const img = rectified() ? rectCanvas : photo;
    const size = rectified() ? [RECT_SIZE, RECT_SIZE] : [photo.naturalWidth, photo.naturalHeight];
    ctx.drawImage(img, view.ox, view.oy, size[0] * view.scale, size[1] * view.scale);

    if (matrix) {
      polyline(circleMm(60), "rgba(255,255,255,.55)", 1, [4, 4]);
      polyline(circleMm(7.5), "rgba(255,255,255,.55)", 1, [4, 4]);
    }
    const editing = mode();
    for (const p of pts.outer) dot(photoToViewSafe(p), "#ffd400", editing === "outer" ? 5 : 3);
    for (const p of pts.hole) dot(photoToViewSafe(p), "#ff4fd8", editing === "hole" ? 5 : 3);
    const candidate = fit?.candidates?.[selected];
    if (matrix && candidate?.outline?.length) polyline(candidate.outline.map(mmToView), "#ff7a00", 2, [6, 4]);
    if (matrix) {
      const outliers = new Set(candidate?.outlierIndices || []);
      sortedCurve().forEach((p, i) => dot(mmToView(p), outliers.has(i) ? "#ff3b30" : "#00c8f0", editing === "curve" ? 4.5 : 3));
    }
  }

  function photoToViewSafe(p) {
    try { return photoToView(p); } catch { return p; }
  }

  const radius = (p) => Math.hypot(p[0], p[1]);
  const sortedCurve = () => [...pts.curve].sort((a, b) => radius(a) - radius(b));

  function nearest(sx, sy) {
    const m = mode();
    const list = pts[m];
    let best = -1, bestD = HIT_PX;
    list.forEach((p, i) => {
      if (m === "curve" && !matrix) return;
      const [x, y] = toScreen(m === "curve" ? mmToView(p) : photoToViewSafe(p));
      const d = Math.hypot(x - sx, y - sy);
      if (d < bestD) { best = i; bestD = d; }
    });
    return best;
  }

  function counts() {
    $("nOuter").textContent = pts.outer.length;
    $("nHole").textContent = pts.hole.length;
    $("nCurve").textContent = pts.curve.length;
    $("fitBtn").disabled = !matrix || pts.curve.length < 12;
    const needOuter = Math.max(0, 5 - pts.outer.length), needHole = Math.max(0, 5 - pts.hole.length);
    const edgesReady = !!photo && !needOuter && !needHole;
    const rectifyButton = $("rectifyBtn");
    rectifyButton.disabled = !edgesReady;
    rectifyButton.textContent = edgesReady ? (matrix ? "Rectify again" : "Rectify")
      : `Rectify (needs ${[needOuter && `${needOuter} more outer`, needHole && `${needHole} more hole`].filter(Boolean).join(", ")})`;
    const m = mode();
    $("calibHint").textContent = !photo ? "Step 1: upload a photo of the burned target (file picker above)."
      : m === "outer" ? `Step 2 · Outer edge: click 8–16 points spread all the way around the disc's physical outer edge (not the burned area or a shadow).${needOuter ? ` ${needOuter} more needed.` : " Enough — switch to Centre hole."}`
      : m === "hole" ? `Step 3 · Centre hole: click 6–12 points around the edge of the hole itself (not the printed or clear hub ring).${needHole ? ` ${needHole} more needed.` : " Enough — press Rectify."}`
      : !matrix ? `Curve points come after rectifying. First select Outer edge and Centre hole above and place at least 5 points on each (now ${pts.outer.length} and ${pts.hole.length}), then press Rectify.`
      : "Step 5 · Click along ONE crosshair arm from the inside out — at least 12 points, covering inner, middle and outer parts (60 % of the ring or more). Then press Reverse-infer parameters below.";
    renderSteps();
  }

  let saveTimer = null;
  function changed({ invalidateRect = false } = {}) {
    if (invalidateRect && matrix) {
      const wasRectified = !!rectified();
      matrix = inverse = null; rectCanvas = null; fit = null;
      $("showRect").checked = false; $("showRect").disabled = true;
      $("candidates").innerHTML = ""; $("rectifyInfo").textContent = "Edges changed — rectify again.";
      $("savePreset").classList.add("hidden");
      if (wasRectified) { view.fitted = false; fitView(); }
    }
    counts();
    draw();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (session) api("POST", `calib/${session.name}/editor`, { ...pts, matrix }).catch(() => {});
    }, 800);
  }

  function onPointerDown(event) {
    if (!photo) return;
    canvas.setPointerCapture(event.pointerId);
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left, sy = event.clientY - rect.top;
    const hit = event.shiftKey || event.button !== 0 ? -1 : nearest(sx, sy);
    drag = { sx, sy, hit, moved: false, ox: view.ox, oy: view.oy, pan: hit < 0 };
  }

  function onPointerMove(event) {
    if (!drag) return;
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left, sy = event.clientY - rect.top;
    if (Math.hypot(sx - drag.sx, sy - drag.sy) > 4) drag.moved = true;
    if (!drag.moved) return;
    if (drag.pan) {
      view.ox = drag.ox + (sx - drag.sx);
      view.oy = drag.oy + (sy - drag.sy);
      draw();
      return;
    }
    const m = mode();
    const p = toImage(sx, sy);
    if (m === "curve") pts.curve[drag.hit] = viewToMm(p);
    else pts[m][drag.hit] = viewToPhoto(p);
    draw();
  }

  function onPointerUp(event) {
    if (!drag) return;
    const d = drag;
    drag = null;
    const m = mode();
    if (d.moved) {
      if (!d.pan) changed({ invalidateRect: m !== "curve" });
      return;
    }
    if (event.shiftKey || event.button !== 0) return;
    const p = toImage(d.sx, d.sy);
    if (m === "curve") {
      if (!matrix) { toast("Rectify the photo first.", true); return; }
      const mm = viewToMm(p);
      if (radius(mm) < 15 || radius(mm) > 61) { toast("That point is outside the recordable ring.", true); return; }
      pts.curve.push(mm);
      changed();
    } else {
      const [x, y] = viewToPhoto(p);
      if (x < 0 || y < 0 || x > photo.naturalWidth || y > photo.naturalHeight) return;
      pts[m].push([x, y]);
      changed({ invalidateRect: true });
    }
  }

  function onWheel(event) {
    if (!photo) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left, sy = event.clientY - rect.top;
    const factor = Math.exp(-event.deltaY * 0.0015);
    const next = Math.min(40, Math.max(0.02, view.scale * factor));
    view.ox = sx - ((sx - view.ox) * next) / view.scale;
    view.oy = sy - ((sy - view.oy) * next) / view.scale;
    view.scale = next;
    draw();
  }

  async function loadImage(url) {
    const img = new Image();
    img.decoding = "async";
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error("Could not load the photo.")); img.src = url; });
    return img;
  }

  function readPixels(img) {
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    return g.getImageData(0, 0, c.width, c.height);
  }

  function buildRectified() {
    const out = new ImageData(RECT_SIZE, RECT_SIZE);
    const { width, height, data } = source;
    const m = matrix;
    for (let y = 0; y < RECT_SIZE; y++) {
      const ym = (y + 0.5) * step - RECT_RADIUS_MM;
      for (let x = 0; x < RECT_SIZE; x++) {
        const xm = (x + 0.5) * step - RECT_RADIUS_MM;
        const di = (y * RECT_SIZE + x) * 4;
        const d = m[6] * xm + m[7] * ym + m[8];
        const sx = (m[0] * xm + m[1] * ym + m[2]) / d;
        const sy = (m[3] * xm + m[4] * ym + m[5]) / d;
        if (xm * xm + ym * ym > RECT_RADIUS_MM * RECT_RADIUS_MM || !(sx >= 0 && sy >= 0 && sx <= width - 1 && sy <= height - 1)) {
          out.data[di] = out.data[di + 1] = out.data[di + 2] = 24; out.data[di + 3] = 255;
          continue;
        }
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const x1 = Math.min(x0 + 1, width - 1), y1 = Math.min(y0 + 1, height - 1);
        const fx = sx - x0, fy = sy - y0;
        const a = (y0 * width + x0) * 4, b = (y0 * width + x1) * 4, c = (y1 * width + x0) * 4, e = (y1 * width + x1) * 4;
        for (let k = 0; k < 4; k++) {
          out.data[di + k] = data[a + k] * (1 - fx) * (1 - fy) + data[b + k] * fx * (1 - fy)
            + data[c + k] * (1 - fx) * fy + data[e + k] * fx * fy;
        }
      }
    }
    rectCanvas = document.createElement("canvas");
    rectCanvas.width = rectCanvas.height = RECT_SIZE;
    rectCanvas.getContext("2d").putImageData(out, 0, 0);
  }

  function setMatrix(m) {
    matrix = m;
    inverse = m ? invert(m) : null;
    if (m && source) buildRectified();
    $("showRect").disabled = !m;
  }

  async function open(entry) {
    session = entry;
    photo = source = rectCanvas = null;
    pts = { outer: [], hole: [], curve: [] };
    fit = null; selected = 0;
    matrix = inverse = null;
    $("candidates").innerHTML = ""; $("fitInfo").textContent = ""; $("rectifyInfo").textContent = "";
    $("savePreset").classList.add("hidden");
    $("calibWork").classList.toggle("hidden", !entry);
    if (!entry) return renderSteps();
    if (entry.editor) {
      pts = { outer: entry.editor.outer || [], hole: entry.editor.hole || [], curve: entry.editor.curve || [] };
    }
    if (entry.photo) {
      photo = await loadImage(fileUrl(entry.photo));
      source = readPixels(photo);
      const m = entry.editor?.matrix || (entry.rectify?.succeeded ? entry.rectify.discToSourceMatrix9 : null);
      if (m) setMatrix(m);
      if (entry.rectify) showRectifyInfo(entry.rectify);
    }
    if (entry.fit) showFit(entry.fit);
    view.fitted = false;
    resize();
    counts();
  }

  async function uploadPhoto(file, mirror) {
    if (!session) throw new Error("Pick or create a calibration session first.");
    const img = await loadImage(URL.createObjectURL(file));
    const scale = Math.min(1, 3000 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    const g = c.getContext("2d");
    if (mirror) { g.translate(c.width, 0); g.scale(-1, 1); }
    g.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((resolve) => c.toBlob(resolve, "image/jpeg", 0.93));
    await uploadBlob(`calib/${session.name}/photo?name=photo.jpg`, blob);
    await refreshFiles();
    await open(S.calibs.find((x) => x.name === session.name));
    toast("Photo uploaded. Mark the outer edge and the centre hole.");
  }

  function showRectifyInfo(r) {
    $("rectifyInfo").innerHTML = r.succeeded
      ? `<span class="good">Rectified</span> · outer edge ${r.outerRmsPixels.toFixed(1)} px · hole ${r.holeRmsPixels.toFixed(1)} px rms`
      : `<span class="bad">${esc(r.message || "Rectification failed")}</span>`;
  }

  async function rectify() {
    if (pts.outer.length < 5 || pts.hole.length < 5) throw new Error("Need at least 5 outer-edge and 5 centre-hole points.");
    const result = await api("POST", `calib/${session.name}/rectify`, { outer: pts.outer, hole: pts.hole, discRadiusMm: 60 });
    showRectifyInfo(result);
    if (!result.succeeded) throw new Error(result.message || "Rectification failed.");
    setMatrix(result.discToSourceMatrix9);
    $("showRect").checked = true;
    document.querySelector("input[name=calibMode][value=curve]").checked = true;
    view.fitted = false;
    resize();
    changed();
  }

  function showFit(result) {
    fit = result;
    selected = Math.max(0, (result.candidates || []).findIndex((c) => c.best));
    const warnings = (result.warnings || []).map((w) => `<div class="warn">${esc(w)}</div>`).join("");
    $("fitInfo").innerHTML = (result.succeeded ? '<span class="good">Fit passed</span>' : '<span class="bad">Fit did not pass</span>')
      + ` · ${result.pointCount} points · search ±${result.radiusRangeMm} mm${result.boundaryLimited ? " (hit the boundary)" : ""}`;
    $("candidates").innerHTML = warnings + (result.candidates || []).map((c, i) => {
      const p = c.parameters;
      return `<div class="cand${i === selected ? " sel" : ""}" data-cand="${i}">
        <b>#${i + 1}${c.best ? " (best)" : ""}</b>
        <span class="${c.residualAccepted ? "good" : "bad"}">mean ${c.rmsErrorMm.toFixed(3)} mm · max ${c.maxErrorMm.toFixed(3)} mm</span>
        <span>${p.innerRadiusMm.toFixed(4)}–${p.outerRadiusMm.toFixed(4)} mm</span>
        <span class="muted">c1 ${p.pitchLinear.toExponential(2)} · c2 ${p.pitchQuadratic.toExponential(2)} · c3 ${p.pitchCubic.toExponential(2)}</span>
        ${c.outlierIndices.length ? `<span class="warn">${c.outlierIndices.length} off-curve points</span>` : ""}</div>`;
    }).join("");
    $("savePreset").classList.toggle("hidden", !(result.candidates || []).length);
    draw();
    renderSteps();
  }

  async function runFit() {
    $("fitInfo").textContent = "Fitting… (can take a minute on a Pi)";
    $("fitBtn").disabled = true;
    try {
      const result = await api("POST", `calib/${session.name}/fit`, { points: sortedCurve(), fitPitch: $("fitPitch").checked });
      showFit(result);
    } finally { counts(); }
  }

  async function savePreset() {
    const candidate = fit?.candidates?.[selected];
    if (!candidate) throw new Error("Run the fit first.");
    if (!candidate.residualAccepted && !confirm("This candidate is above the 0.35 mm mean / 0.8 mm max limits. Save anyway?")) return;
    const p = candidate.parameters;
    const id = safeName($("presetId").value || session.name);
    const preset = await api("POST", "presets", {
      id, displayName: $("presetName").value || id, mediaId: session.state?.mediaId || "",
      burnSpeed: Number($("presetSpeed").value),
      description: `Calibrated on the Pi from session ${session.name}; mean ${candidate.rmsErrorMm.toFixed(3)} mm, max ${candidate.maxErrorMm.toFixed(3)} mm.`,
      totalSectors: p.totalSectors, usableSectors: p.usableSectors ?? p.totalSectors,
      innerRadiusMm: p.innerRadiusMm, outerRadiusMm: p.outerRadiusMm, channelBitLengthNm: p.channelBitNm,
      pitchLinear: p.pitchLinear, pitchQuadratic: p.pitchQuadratic, pitchCubic: p.pitchCubic,
    });
    await refreshPresets();
    $("genPreset").value = preset.id;
    setGeometry($("genGeometry"), preset);
    toast(`Saved preset ${preset.id}. It is selected on the Generate tab.`);
  }

  function renderSteps() {
    const s = session;
    const items = [
      ["Generate the target ISO", !!s?.hasTarget],
      ["Burn it at your chosen speed (Burn tab)", !!s?.photo || !!photo],
      ["Photograph the data side and upload the photo", !!photo],
      ["Mark ≥5 outer-edge and ≥5 hole points, then Rectify", !!matrix],
      ["Click ≥12 points along one crosshair arm, then Reverse-infer", !!fit],
      ["Check the orange prediction follows the cyan points; save as preset", false],
    ];
    $("calibSteps").innerHTML = s ? items.map(([t, ok]) => `<li class="${ok ? "done" : ""}">${ok ? "✓ " : ""}${t}</li>`).join("") : "";
  }

  function refreshList() {
    const select = $("calibSelect");
    const current = session?.name || select.value;
    select.innerHTML = option("", "—") + S.calibs.map((c) => option(c.name, c.name + (c.hasTarget ? "" : " (target pending)"), c.name === current)).join("");
    if (session) {
      const updated = S.calibs.find((c) => c.name === session.name);
      if (updated) { session.hasTarget = updated.hasTarget; session.state = updated.state; renderSteps(); }
    }
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", () => { drag = null; });
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("resize", () => resize());
  for (const radio of document.querySelectorAll("input[name=calibMode]")) radio.addEventListener("change", () => { counts(); draw(); });
  $("showRect").addEventListener("change", () => { view.fitted = false; fitView(); });
  $("zoomFit").addEventListener("click", () => fitView());
  $("undoPt").addEventListener("click", () => {
    const m = mode();
    if (!pts[m].length) return;
    pts[m].pop();
    changed({ invalidateRect: m !== "curve" });
  });
  $("clearPts").addEventListener("click", () => {
    const m = mode();
    if (pts[m].length && !confirm(`Remove all ${pts[m].length} ${m} points?`)) return;
    pts[m] = [];
    changed({ invalidateRect: m !== "curve" });
  });
  $("candidates").addEventListener("click", (event) => {
    const el = event.target.closest("[data-cand]");
    if (!el || !fit) return;
    selected = Number(el.dataset.cand);
    showFit(fit);
  });

  return {
    open, uploadPhoto, rectify, runFit, savePreset, refreshList, resize,
    get session() { return session; },
  };
})();

async function createCalibration() {
  const name = safeName($("calibName").value);
  if (!$("calibName").value) throw new Error("Give the session a name, e.g. imation-ritek-g05.");
  const job = await api("POST", "jobs", {
    type: "calib-target", name, mediaId: $("calibMediaId").value, ...readGeometry($("calibGeometry")),
  });
  $("calibNew").classList.add("hidden");
  S.selectedJob = job.id;
  whenJobDone(job, async (done) => {
    await refreshFiles();
    if (done.status === "done") {
      $("burnIso").value = done.result.iso;
      toast("Target ready. Burn it on the Burn tab, then photograph it.");
    }
  });
  await refreshFiles();
  $("calibSelect").value = name;
  await Calib.open(S.calibs.find((c) => c.name === name));
  refreshJobs();
}

// ------------------------------------------------------------------ wiring
function wire() {
  for (const button of document.querySelectorAll("#tabs button")) button.addEventListener("click", () => showTab(button.dataset.tab));
  $("checkMedia").addEventListener("click", guard(checkMedia));
  $("ejectBtn").addEventListener("click", guard(() => api("POST", "eject", { device: $("deviceSelect").value })));
  $("burnBtn").addEventListener("click", guard(startBurn));
  $("imageFile").addEventListener("change", guard(uploadImage));
  $("imageSelect").addEventListener("change", showImagePreview);
  $("genPreset").addEventListener("change", () => { setGeometry($("genGeometry"), presetById($("genPreset").value)); delete $("genGeometry").dataset.touched; });
  $("genGeometry").addEventListener("input", () => { $("genGeometry").dataset.touched = "1"; });
  $("calibPreset").addEventListener("change", () => setGeometry($("calibGeometry"), presetById($("calibPreset").value)));
  for (const radio of document.querySelectorAll("input[name=genMode]"))
    radio.addEventListener("change", () => $("hybridOpts").classList.toggle("hidden", radio.value !== "hybrid" || !radio.checked));
  $("previewBtn").addEventListener("click", guard(projectionPreview));
  $("generateBtn").addEventListener("click", guard(generateIso));
  $("calibNewBtn").addEventListener("click", () => $("calibNew").classList.toggle("hidden"));
  $("calibCreateBtn").addEventListener("click", guard(createCalibration));
  $("calibSelect").addEventListener("change", guard(() => Calib.open(S.calibs.find((c) => c.name === $("calibSelect").value) || null)));
  $("calibPhoto").addEventListener("change", guard(async () => {
    const file = $("calibPhoto").files[0];
    if (file) await Calib.uploadPhoto(file, $("calibMirror").checked);
    $("calibPhoto").value = "";
  }));
  $("rectifyBtn").addEventListener("click", guard(() => Calib.rectify()));
  $("fitBtn").addEventListener("click", guard(() => Calib.runFit()));
  $("presetSaveBtn").addEventListener("click", guard(() => Calib.savePreset()));
  $("isoUpload").addEventListener("change", guard(async () => {
    const file = $("isoUpload").files[0];
    if (!file) return;
    toast(`Uploading ${file.name}…`);
    await uploadBlob(`upload?kind=iso&name=${encodeURIComponent(safeName(file.name))}`, file);
    $("isoUpload").value = "";
    await refreshFiles();
    toast("ISO uploaded.");
  }));
  $("selftestBtn").addEventListener("click", guard(async () => { const job = await api("POST", "selftest"); S.selectedJob = job.id; refreshJobs(); }));

  document.body.addEventListener("click", guard(async (event) => {
    const del = event.target.closest("[data-del]");
    if (del) {
      if (!confirm(`Delete ${del.dataset.del}?`)) return;
      await api("DELETE", "files/" + del.dataset.del);
      return refreshFiles();
    }
    const burn = event.target.closest("[data-burn]");
    if (burn) { await refreshFiles(); $("burnIso").value = burn.dataset.burn; return showTab("burn"); }
    const delPreset = event.target.closest("[data-delpreset]");
    if (delPreset) {
      if (!confirm(`Delete preset ${delPreset.dataset.delpreset}?`)) return;
      await api("DELETE", "presets/" + delPreset.dataset.delpreset);
      return refreshPresets();
    }
    const cancel = event.target.closest("[data-cancel]");
    if (cancel) { event.stopPropagation(); await api("POST", `jobs/${cancel.dataset.cancel}/cancel`); return refreshJobs(); }
    const job = event.target.closest("[data-job]");
    if (job) { S.selectedJob = S.selectedJob === job.dataset.job ? null : job.dataset.job; return refreshJobs(); }
  }));
}

async function start() {
  try {
    await refreshStatus();
  } catch (error) {
    $("login").classList.remove("hidden");
    $("app").classList.add("hidden");
    if (S.token) toast(error.message, true);
    return;
  }
  $("login").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("burnLog").href = fileUrl("logs/burns.jsonl");
  buildGeometry($("genGeometry"));
  buildGeometry($("calibGeometry"));
  await Promise.all([refreshPresets(), refreshFiles(), refreshJobs()]);
  setInterval(() => refreshJobs().catch(() => {}), 2000);
  setInterval(() => refreshStatus().catch(() => {}), 15000);
}

(function boot() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("token")) {
    localStorage.setItem("dis-token", hash.get("token"));
    history.replaceState(null, "", location.pathname);
  }
  try { S.token = localStorage.getItem("dis-token") || ""; } catch { S.token = ""; }
  $("loginForm").addEventListener("submit", (event) => {
    event.preventDefault();
    S.token = $("tokenInput").value.trim();
    try { localStorage.setItem("dis-token", S.token); } catch { /* private mode */ }
    start();
  });
  wire();
  start();
})();
