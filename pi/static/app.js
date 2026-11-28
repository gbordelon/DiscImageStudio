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
const GEOM_FIELDS = {
  dvd: [
    ["totalSectors", "Total sectors", 1],
    ["usableSectors", "Usable sectors", 1],
    ["innerRadiusMm", "Inner radius mm", "any"],
    ["outerRadiusMm", "Outer radius mm", "any"],
    ["channelBitLengthNm", "Channel bit nm", "any"],
    ["pitchLinear", "Pitch c1", "any"],
    ["pitchQuadratic", "Pitch c2", "any"],
    ["pitchCubic", "Pitch c3", "any"],
  ],
  cd: [
    ["totalSectors", "Total sectors", 1],
    ["usableSectors", "Usable sectors", 1],
    ["innerRadiusMm", "Inner radius mm", "any"],
    ["outerRadiusMm", "Outer radius mm", "any"],
    ["velocityMmPerSecond", "Scan velocity mm/s", "any"],
    ["pitchLinear", "Pitch c1", "any"],
    ["pitchQuadratic", "Pitch c2", "any"],
    ["pitchCubic", "Pitch c3", "any"],
  ],
};

function buildGeometry(container, family = "dvd") {
  container.dataset.family = family;
  container.innerHTML = GEOM_FIELDS[family].map(([key, label, step]) =>
    `<label>${label}<input type="number" step="${step}" data-key="${key}"></label>`).join("");
}

const radioValue = (name) => document.querySelector(`input[name=${name}]:checked`).value;

function setGeometry(container, preset) {
  for (const input of container.querySelectorAll("input")) {
    const key = input.dataset.key;
    let value = preset?.[key];
    if (value === undefined && key === "pitchLinear") value = 0;
    if (value === undefined && key === "pitchQuadratic") value = 0;
    if (value === undefined && key === "pitchCubic") value = 0;
    if (value === undefined && key === "usableSectors") value = preset?.totalSectors;
    if (value === undefined && key === "channelBitLengthNm") value = 133.3;
    if (value === undefined && key === "velocityMmPerSecond") value = 1200;
    input.value = value ?? "";
  }
}

function readGeometry(container) {
  const g = { family: container.dataset.family || "dvd" };
  for (const input of container.querySelectorAll("input")) {
    if (input.value === "") throw new Error(`Fill in ${input.parentElement.textContent.trim()}.`);
    g[input.dataset.key] = Number(input.value);
  }
  return g;
}

function allPresets(family = null) {
  return [
    ...S.presets.user.map((p) => ({ ...p, label: `★ ${p.displayName || p.id}` })),
    ...S.presets.builtIn.map((p) => ({ ...p, label: p.displayName || p.id })),
  ].filter((p) => !family || (p.family || "dvd") === family);
}

const DEFAULT_PRESET = { dvd: "dvd-5-120mm", cd: "cd-80" };

function fillPresetSelect(select, family, preferred) {
  const list = allPresets(family);
  const current = list.some((p) => p.id === select.value) ? select.value : (preferred || DEFAULT_PRESET[family]);
  select.innerHTML = list.map((p) => option(p.id, p.label, p.id === current)).join("");
  return list;
}

// Rebuild a geometry form for a disc family and load the selected preset into it.
function applyFamily(family, select, container, keepValues = false) {
  fillPresetSelect(select, family);
  if (container.dataset.family !== family) { buildGeometry(container, family); keepValues = false; }
  if (!keepValues) setGeometry(container, presetById(select.value));
  if (container.id === "genGeometry" && typeof Editor !== "undefined") Editor.refresh();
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
      <div class="meta"><span class="${cls}">${esc(job.status)}</span>${job.step ? " · " + esc(job.step) : ""}${job.progress != null && running ? " · " + pct.toFixed(1) + "%" : ""}${job.meta?.actualSpeed ? ` · drive writing at ${job.meta.actualSpeed}× (asked ${job.meta.speed}×)` : ""}${cancel}</div>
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
    ...f.isos.map((i) => ({ path: i.path, label: `${i.name} · ${(i.family || "dvd").toUpperCase()} (${bytes(i.size)})` })),
    ...S.calibs.filter((c) => c.hasTarget && c.targetImage).map((c) => ({
      path: c.targetImage, label: `Calibration target: ${c.name} · ${(c.state?.family || "dvd").toUpperCase()}` })),
  ];
  const currentIso = $("burnIso").value;
  $("burnIso").innerHTML = burnable.map((b) => option(b.path, b.label, b.path === currentIso)).join("") || option("", "(no images yet)");

  $("isoTable").innerHTML = f.isos.map((i) => `<tr><td>${esc(i.name)}</td><td>${(i.family || "dvd").toUpperCase()}</td><td class="num">${bytes(i.size)}</td>
      <td><button class="ghost" data-burn="${esc(i.path)}">Burn…</button> <a href="${fileUrl(i.path)}" download>Download</a>
      <button class="ghost danger" data-del="${esc(i.path)}">Delete</button></td></tr>`).join("")
    || '<tr><td class="muted">No disc images yet.</td></tr>';
  $("uploadTable").innerHTML = [...f.uploads, ...f.previews].map((u) => `<tr><td><a href="${fileUrl(u.path)}" target="_blank">${esc(u.path)}</a></td>
      <td class="num">${bytes(u.size)}</td><td><button class="ghost danger" data-del="${esc(u.path)}">Delete</button></td></tr>`).join("")
    || '<tr><td class="muted">Nothing uploaded.</td></tr>';
  $("statusline").dataset.free = f.freeBytes;
  Calib.refreshList();
}

async function refreshPresets() {
  S.presets = await api("GET", "presets");
  applyFamily(radioValue("genFamily"), $("genPreset"), $("genGeometry"), !!$("genGeometry").dataset.touched);
  applyFamily(radioValue("calibFamily"), $("calibPreset"), $("calibGeometry"));
  $("presetTable").innerHTML = allPresets().map((p) => `<tr><td>${esc(p.label)}</td><td>${(p.family || "dvd").toUpperCase()}</td>
      <td class="num">${p.innerRadiusMm?.toFixed(3)}–${p.outerRadiusMm?.toFixed(3)} mm</td>
      <td class="num">${p.totalSectors}</td>
      <td>${p.builtIn ? "" : `<button class="ghost danger" data-delpreset="${esc(p.id)}">Delete</button>`}</td></tr>`).join("");
}

// ------------------------------------------------------------------ burn tab
async function checkMedia() {
  $("mediaInfo").innerHTML = '<dt>…</dt><dd>reading disc</dd>';
  const info = await api("POST", "media", { device: $("deviceSelect").value });
  const rows = [
    ["Drive", info.drive], ["Disc type", (info.family || "").toUpperCase()], ["Media", info.media_type],
    ["Media ID", info.media_id], ["Manufacturer", info.manufacturer !== info.media_id ? info.manufacturer : ""],
    ["Status", info.disc_status + (info.blank ? " ✓" : "")], ["Free sectors", info.free_blocks],
    ["Write speeds (drive)", (info.write_speeds || []).join(", ")],
  ];
  $("mediaInfo").innerHTML = (info.ok ? "" : `<dt class="bad">Error</dt><dd class="bad">${esc(info.error)}</dd>`)
    + rows.filter(([, v]) => v !== "" && v != null).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  $("mediaRaw").textContent = info.raw || "";
  markDriveSpeeds(info.write_speeds || []);
  if (info.media_id) $("calibMediaId").value ||= info.media_id;
  const capacity = info.family === "cd" ? info.capacity_blocks : info.free_blocks;
  if (info.ok && capacity && info.family) {
    // CD presets keep 2 sectors below the ATIP lead-out; DVD usable counts come from presets.
    const sectors = info.family === "cd" ? { totalSectors: capacity, usableSectors: capacity - 2 } : { totalSectors: capacity };
    $("mediaInfo").insertAdjacentHTML("beforeend", `<dt></dt><dd><button class="ghost" id="useCapacity">
      Use ${sectors.totalSectors}${sectors.usableSectors ? ` / ${sectors.usableSectors}` : ""} sectors on the Generate and Calibrate forms</button></dd>`);
    $("useCapacity").addEventListener("click", () => {
      for (const [radio, select, form] of [["genFamily", "genPreset", "genGeometry"], ["calibFamily", "calibPreset", "calibGeometry"]]) {
        if (radioValue(radio) !== info.family) {
          document.querySelector(`input[name=${radio}][value=${info.family}]`).checked = true;
          applyFamily(info.family, $(select), $(form));
        }
        for (const [key, value] of Object.entries(sectors)) {
          const input = $(form).querySelector(`input[data-key=${key}]`);
          if (input) input.value = value;
        }
      }
      $("genGeometry").dataset.touched = "1";
      updateFamilyHint();
      toast(`${info.family.toUpperCase()} sector counts copied. Radii still come from the preset or calibration.`);
    });
  }
  return info;
}

// Label the speed menu with the speeds the drive reports for this disc. Other values
// still work: the drive picks the nearest speed it supports.
function markDriveSpeeds(speeds) {
  const offered = new Set(speeds.map((s) => Math.round(parseFloat(s))).filter((n) => n > 0));
  for (const opt of $("burnSpeed").options) {
    const n = Number(opt.value || opt.textContent.replace(/\D.*/, ""));
    opt.value = String(n);
    opt.textContent = offered.has(n) ? `${n} ✓` : String(n);
  }
  $("burnSpeedHint").textContent = offered.size
    ? `✓ = speeds this drive reports for the loaded disc. Others are rounded by the drive to one it supports.`
    : "";
}

async function startBurn() {
  const iso = $("burnIso").value;
  if (!iso) throw new Error("Pick an image to burn.");
  const dry = $("burnDry").checked;
  const speed = Number($("burnSpeed").value);
  if (!dry && !confirm(`Burn ${iso} at ${speed}× to the disc in ${$("deviceSelect").value}?\nRecordable discs are write-once.`)) return;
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
  guard(() => Editor.load($("imageSelect").value))();
}

function generateBody() {
  const image = $("imageSelect").value;
  if (!image) throw new Error("Upload or pick a picture first.");
  return {
    image,
    presetId: $("genPreset").value,
    ...readGeometry($("genGeometry")),
    tone: {
      dither: Number($("genDither").value), brightness: Number($("genBright").value),
      levels: $("genGeometry").dataset.family === "cd" ? Number($("genLevels").value) : 2,
    },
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
  toast(body.family === "cd" ? "Generation queued. A CD takes a few minutes on a Pi."
    : "Generation queued. A full DVD can take a while on a Pi.");
  refreshJobs();
}

// ------------------------------------------------------------------ picture editor
// Client-side composition on the disc. "Save edited picture" bakes rotation, zoom, offset,
// mirror, inversion and background into a square PNG laid out the way the engines map a
// picture: the square spans ±R mm around the disc centre, where R is the DVD outer radius,
// or for CD the radius where the usable sectors end. Tone (levels, dither, brightness) is
// not baked in: the engine applies it, and the "Disc preview" here only approximates it.
const Editor = (() => {
  const canvas = $("editCanvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const VIEW_R = 61;           // mm shown from the centre to the canvas edge
  let img = null, inverted = null, name = "";
  let st = defaults();
  let drag = null, pending = 0;

  function defaults() { return { rot: 0, zoomLog: 0, x: 0, y: 0, mirror: false, invert: false, bg: $("editBg").value || "#ffffff" }; }
  const zoom = () => Math.pow(2, st.zoomLog);

  function geometry() {
    const form = $("genGeometry");
    const get = (key) => Number(form.querySelector(`input[data-key=${key}]`)?.value);
    const family = form.dataset.family || "dvd";
    const ri = get("innerRadiusMm") || 24, ro = get("outerRadiusMm") || 58;
    const total = get("totalSectors") || 1, usable = get("usableSectors") || total;
    // Constant-pitch approximation of where the written area ends.
    const end = Math.sqrt(ri * ri + (ro * ro - ri * ri) * Math.min(1, usable / total));
    return { family, ri, end, imageR: family === "cd" ? end : ro };
  }

  function source() {
    if (!img) return null;
    if (!st.invert) return img;
    if (!inverted) {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      const data = g.getImageData(0, 0, c.width, c.height);
      for (let i = 0; i < data.data.length; i += 4) {
        data.data[i] = 255 - data.data[i]; data.data[i + 1] = 255 - data.data[i + 1]; data.data[i + 2] = 255 - data.data[i + 2];
      }
      g.putImageData(data, 0, 0);
      inverted = c;
    }
    return inverted;
  }

  // Draw background + transformed picture into a square of n px spanning ±r mm.
  function drawPicture(g2, n, r, geo) {
    g2.save();
    g2.fillStyle = st.bg;
    g2.fillRect(0, 0, n, n);
    const pic = source();
    if (pic) {
      const s = n / (2 * r);
      g2.translate(n / 2 + st.x * s, n / 2 + st.y * s);
      g2.rotate(st.rot * Math.PI / 180);
      g2.scale(st.mirror ? -1 : 1, 1);
      const w = pic.naturalWidth || pic.width, h = pic.naturalHeight || pic.height;
      const fit = (2 * geo.imageR * s) / Math.min(w, h) * zoom();
      g2.scale(fit, fit);
      g2.imageSmoothingEnabled = true;
      g2.imageSmoothingQuality = "high";
      g2.drawImage(pic, -w / 2, -h / 2);
    }
    g2.restore();
  }

  // Deterministic per-pixel phase in [0,1), standing in for the engine's per-byte dither phase.
  const phase = (x, y) => {
    let h = (x * 374761393 + y * 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };

  function render() {
    pending = 0;
    const n = canvas.width, geo = geometry();
    drawPicture(ctx, n, VIEW_R, geo);
    const tone = radioValue("editView") === "tone";
    const data = ctx.getImageData(0, 0, n, n), px = data.data;
    const levels = geo.family === "cd" ? Number($("genLevels").value) : 2;
    const dither = Math.min(1, Math.max(0, Number($("genDither").value) || 0));
    const bright = Number($("genBright").value) || 0;
    const mmPerPx = (2 * VIEW_R) / n, c = n / 2;
    for (let y = 0; y < n; y++) {
      const ym = (y + 0.5 - c) * mmPerPx;
      for (let x = 0; x < n; x++) {
        const xm = (x + 0.5 - c) * mmPerPx, r = Math.hypot(xm, ym), i = (y * n + x) * 4;
        const inRing = r >= geo.ri && r <= geo.end;
        if (tone && inRing) {
          const gray = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
          const adj = Math.min(255, Math.max(0, gray + bright));
          let out;
          if (levels === 4) {
            const level = Math.min(3, Math.max(0, Math.floor(adj / 85 + 0.5 + dither * (phase(x, y) - 0.5))));
            out = level * 85;
          } else {
            out = adj >= 128 + dither * 255 * (phase(x, y) - 0.5) ? 255 : 0;
          }
          px[i] = px[i + 1] = px[i + 2] = out;
        } else if (!inRing) {
          // Not written: show the picture faintly so its placement stays visible.
          const k = r > 60 || r < 7.5 ? 0.12 : 0.3;
          px[i] = px[i] * k + 20 * (1 - k); px[i + 1] = px[i + 1] * k + 20 * (1 - k); px[i + 2] = px[i + 2] * k + 22 * (1 - k);
        }
      }
    }
    ctx.putImageData(data, 0, 0);
    const ring = (radius, color, dash) => {
      ctx.beginPath(); ctx.arc(c, c, radius / mmPerPx, 0, Math.PI * 2);
      ctx.strokeStyle = color; ctx.setLineDash(dash); ctx.lineWidth = 1; ctx.stroke(); ctx.setLineDash([]);
    };
    ring(60, "rgba(255,255,255,.5)", [4, 4]); ring(7.5, "rgba(255,255,255,.5)", [4, 4]);
    ring(geo.ri, "rgba(80,200,255,.8)", []); ring(geo.end, "rgba(80,200,255,.8)", []);
    if (!img) {
      ctx.fillStyle = "#aaa"; ctx.font = "15px system-ui"; ctx.textAlign = "center";
      ctx.fillText("Upload or pick a picture", c, c);
      ctx.textAlign = "start";
    }
    $("rotVal").textContent = `${st.rot}°`;
    $("zoomVal").textContent = `${Math.round(zoom() * 100)}%`;
    $("brightVal").textContent = String(bright);
    $("editInfo").textContent = `Written ring ${geo.ri.toFixed(1)}–${geo.end.toFixed(1)} mm (blue). The picture's shorter side spans ±${geo.imageR.toFixed(1)} mm at 100% zoom. Drag to move · wheel to zoom.`;
  }

  const schedule = () => { if (!pending) pending = requestAnimationFrame(render); };

  function syncInputs() {
    $("editRot").value = st.rot; $("editZoom").value = st.zoomLog;
    $("editX").value = +st.x.toFixed(2); $("editY").value = +st.y.toFixed(2);
    $("editMirror").checked = st.mirror; $("editInvert").checked = st.invert; $("editBg").value = st.bg;
  }

  async function load(fileName) {
    name = fileName || "";
    inverted = null;
    st = defaults();
    syncInputs();
    $("editSaved").textContent = "";
    if (!name) { img = null; schedule(); return; }
    const next = new Image();
    await new Promise((resolve, reject) => { next.onload = resolve; next.onerror = () => reject(new Error("Could not load the picture.")); next.src = fileUrl("uploads/" + name); });
    if (name !== fileName) return;   // a newer selection won
    img = next;
    schedule();
  }

  async function save() {
    if (!img) throw new Error("Upload or pick a picture first.");
    const geo = geometry(), n = 2048;
    const out = document.createElement("canvas");
    out.width = out.height = n;
    drawPicture(out.getContext("2d"), n, geo.imageR, geo);
    const blob = await new Promise((resolve) => out.toBlob(resolve, "image/png"));
    const taken = new Set([...$("imageSelect").options].map((o) => o.value));
    const base = name.replace(/\.[^.]+$/, "").replace(/-edit(-\d+)?$/, "");
    let fileName = `${base}-edit.png`, k = 2;
    while (taken.has(fileName)) fileName = `${base}-edit-${k++}.png`;
    const result = await uploadBlob(`upload?kind=image&name=${encodeURIComponent(fileName)}`, blob);
    await refreshFiles();
    $("imageSelect").value = result.name;
    await load(result.name);
    $("editSaved").textContent = `Saved as ${result.name} and selected for generation. It is laid out for a ${geo.family.toUpperCase()} with these disc settings (picture radius ${geo.imageR.toFixed(1)} mm).`;
    toast(`Saved ${result.name}`);
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (!img) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, sx: st.x, sy: st.y };
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const mmPerScreenPx = (2 * VIEW_R) / canvas.getBoundingClientRect().width;
    st.x = drag.sx + (e.clientX - drag.x) * mmPerScreenPx;
    st.y = drag.sy + (e.clientY - drag.y) * mmPerScreenPx;
    $("editX").value = +st.x.toFixed(2); $("editY").value = +st.y.toFixed(2);
    schedule();
  });
  const endDrag = () => { drag = null; };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("wheel", (e) => {
    if (!img) return;
    e.preventDefault();
    st.zoomLog = Math.min(2, Math.max(-2, st.zoomLog - e.deltaY * 0.0015));
    $("editZoom").value = st.zoomLog;
    schedule();
  }, { passive: false });

  $("editRot").addEventListener("input", () => { st.rot = Number($("editRot").value); schedule(); });
  for (const button of document.querySelectorAll("[data-rot]")) button.addEventListener("click", () => {
    st.rot = ((st.rot + Number(button.dataset.rot) + 540) % 360) - 180;
    $("editRot").value = st.rot; schedule();
  });
  $("editZoom").addEventListener("input", () => { st.zoomLog = Number($("editZoom").value); schedule(); });
  $("editX").addEventListener("input", () => { st.x = Number($("editX").value) || 0; schedule(); });
  $("editY").addEventListener("input", () => { st.y = Number($("editY").value) || 0; schedule(); });
  $("editMirror").addEventListener("change", () => { st.mirror = $("editMirror").checked; schedule(); });
  $("editInvert").addEventListener("change", () => { st.invert = $("editInvert").checked; schedule(); });
  $("editBg").addEventListener("change", () => { st.bg = $("editBg").value; schedule(); });
  $("editReset").addEventListener("click", () => { st = defaults(); syncInputs(); schedule(); });
  $("editSave").addEventListener("click", guard(save));
  for (const id of ["genLevels", "genDither", "genBright"]) $(id).addEventListener("input", schedule);
  for (const radio of document.querySelectorAll("input[name=editView]")) radio.addEventListener("change", schedule);
  $("genGeometry").addEventListener("input", schedule);

  return { load, refresh: schedule };
})();

// ------------------------------------------------------------------ calibration editor
const STAGE_LABEL = { coarse: "Coarse", boundary: "Boundary", fine: "Fine" };

// Fitted engine parameters (calib-* output) -> preset-shaped geometry for forms and presets.
function presetFromParameters(p) {
  const family = p.kind === "cd" ? "cd" : "dvd";
  const g = {
    family, totalSectors: p.totalSectors, usableSectors: p.usableSectors ?? p.totalSectors,
    innerRadiusMm: p.innerRadiusMm, outerRadiusMm: p.outerRadiusMm,
    pitchLinear: p.pitchLinear, pitchQuadratic: p.pitchQuadratic, pitchCubic: p.pitchCubic,
  };
  if (family === "cd") g.velocityMmPerSecond = p.velocityMmPerSecond ?? p.linearDensity ?? 1200;
  else g.channelBitLengthNm = p.channelBitNm ?? p.linearDensity ?? 133.3;
  return g;
}

function updateFamilyHint() {
  const cd = radioValue("genFamily") === "cd";
  $("genLevels").disabled = !cd;
  if (!cd) $("genLevels").value = "2";
  $("genFamilyHint").textContent = cd
    ? "Picture only → CD audio track (.raw); with files → Mode 1 data CD. 4 tone levels allowed."
    : "Picture only, or files + picture. 2 tone levels (use dither for greys).";
}

const Calib = (() => {
  const RECT_RADIUS_MM = 62;   // rectified canvas half-width
  const RECT_SIZE = 1400;      // rectified canvas pixels
  const HIT_PX = 9;
  const BAND_LABELS = ["1 inner", "1 outer", "2 inner", "2 outer", "3 inner", "3 outer"];
  let session = null;          // entry from /api/calib
  let stage = "fine";
  let photo = null;            // HTMLImageElement
  let source = null;           // ImageData of the photo
  let rectCanvas = null;       // offscreen rectified photo
  let matrix = null, inverse = null; // disc mm -> photo px and back
  // outer/hole in photo px; bands, curve and boundary segments in disc mm (Y down)
  let pts = emptyPoints();
  let currentSegment = 0;
  let fit = null, coarse = null, selected = 0;
  let guides = null;           // expected radii (mm) of the six coarse band edges, start geometry
  let offEdges = new Set();    // coarse clicks flagged by the last estimate
  let view = { scale: 1, ox: 0, oy: 0 };
  let drag = null;
  const canvas = $("calibCanvas");
  const ctx = canvas.getContext("2d");

  function emptyPoints() { return { outer: [], hole: [], bands: [], curve: [], segments: [[]] }; }
  const mode = () => document.querySelector("input[name=calibMode]:checked").value;
  const rectified = () => $("showRect").checked && rectCanvas;
  const mmModes = new Set(["bands", "curve", "boundary"]);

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
  const radius = (p) => Math.hypot(p[0], p[1]);
  const bearing = (p) => Math.atan2(p[1], p[0]) * 180 / Math.PI;
  const sortedCurve = () => [...pts.curve].sort((a, b) => radius(a) - radius(b));
  const segmentsForFit = () => pts.segments.filter((s) => s.length > 0);
  const boundaryCount = () => pts.segments.reduce((n, s) => n + s.length, 0);

  function photoToViewSafe(p) {
    try { return photoToView(p); } catch { return p; }
  }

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

  function dot(p, color, r = 4) {
    const [x, y] = toScreen(p);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = "#000"; ctx.lineWidth = 1; ctx.stroke();
  }

  function label(p, text, color) {
    const [x, y] = toScreen(p);
    ctx.font = "bold 12px system-ui";
    ctx.lineWidth = 3; ctx.strokeStyle = "#000"; ctx.strokeText(text, x + 7, y - 6);
    ctx.fillStyle = color; ctx.fillText(text, x + 7, y - 6);
  }

  function polyline(points, color, width = 2, dash = []) {
    if (points.length < 2) return;
    ctx.beginPath();
    points.forEach((p, i) => { const [x, y] = toScreen(p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash); ctx.stroke(); ctx.setLineDash([]);
  }

  function circleMm(r) {
    const out = [];
    for (let i = 0; i <= 180; i++) {
      const a = (i / 180) * Math.PI * 2;
      out.push(mmToView([r * Math.cos(a), r * Math.sin(a)]));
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
    if (!matrix) return;

    if (stage === "coarse") {
      // Ray of the current clicks (or a default direction) for labels and the next-edge marker.
      const ray = pts.bands.length ? Math.atan2(pts.bands[0][1], pts.bands[0][0]) : -Math.PI / 4;
      const onRay = (r) => [r * Math.cos(ray), r * Math.sin(ray)];
      if (guides) {
        guides.forEach((r, i) => {
          polyline(circleMm(r), "rgba(255,110,210,.75)", 1.2, [5, 5]);
          // Number each guide a little way round from the click line so labels do not overlap.
          const a = ray - 0.22;
          label(mmToView([r * Math.cos(a), r * Math.sin(a)]), `${i + 1}`, "#ff6ed2");
        });
        const next = pts.bands.length;
        if (next < 6) {
          const [x, y] = toScreen(mmToView(onRay(guides[next])));
          ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2);
          ctx.strokeStyle = "#ff6ed2"; ctx.lineWidth = 2; ctx.setLineDash([]); ctx.stroke();
        }
      }
      if (pts.bands.length) {
        polyline([[0, 0], onRay(61)].map(mmToView), "rgba(0,200,240,.45)", 1, [3, 3]);
      }
      pts.bands.forEach((p, i) => {
        const color = offEdges.has(i) ? "#ff3b30" : "#00c8f0";
        dot(mmToView(p), color, 4.5); label(mmToView(p), BAND_LABELS[i], color);
      });
      return;
    }
    const candidate = fit?.candidates?.[selected];
    const outlines = candidate?.outlines || (candidate?.outline ? [candidate.outline] : []);
    for (const outline of outlines) if (outline.length) polyline(outline.map(mmToView), "#ff7a00", 2, [6, 4]);
    const outliers = new Set(candidate?.outlierIndices || []);
    if (stage === "fine") {
      sortedCurve().forEach((p, i) => dot(mmToView(p), outliers.has(i) ? "#ff3b30" : "#00c8f0", editing === "curve" ? 4.5 : 3));
    } else {
      let flat = 0;
      const palette = ["#00c8f0", "#7cff6b", "#ffd400", "#c48bff", "#ff8fb1", "#6bd1ff"];
      pts.segments.forEach((segment, s) => {
        const color = palette[s % palette.length];
        polyline(segment.map(mmToView), color, s === currentSegment ? 2 : 1.2);
        segment.forEach((p) => { dot(mmToView(p), outliers.has(flat) ? "#ff3b30" : color, s === currentSegment ? 4.5 : 3); flat++; });
        if (segment.length) label(mmToView(segment[0]), `S${s + 1}`, color);
      });
    }
  }

  // Returns { list, index } of the nearest editable point in the current mode.
  function nearest(sx, sy) {
    const m = mode();
    if (mmModes.has(m) && !matrix) return null;
    const lists = m === "boundary" ? pts.segments : [pts[m]];
    let best = null, bestD = HIT_PX;
    lists.forEach((list) => list.forEach((p, i) => {
      const [x, y] = toScreen(mmModes.has(m) ? mmToView(p) : photoToViewSafe(p));
      const d = Math.hypot(x - sx, y - sy);
      if (d < bestD) { best = { list, index: i }; bestD = d; }
    }));
    return best;
  }

  function fitReady() {
    if (!matrix) return false;
    if (stage === "fine") return pts.curve.length >= 12;
    if (stage === "boundary") {
      const segs = segmentsForFit();
      return segs.length > 0 && segs.every((s) => s.length >= 3) && (segs.length >= 4 || segs.some((s) => s.length >= 6));
    }
    return false;
  }

  function counts() {
    $("nOuter").textContent = pts.outer.length;
    $("nHole").textContent = pts.hole.length;
    $("nBands").textContent = pts.bands.length;
    $("nCurve").textContent = pts.curve.length;
    $("nBoundary").textContent = `${boundaryCount()} pts · ${segmentsForFit().length} seg`;
    $("fitBtn").disabled = !fitReady();
    $("coarseBtn").disabled = !matrix || pts.bands.length !== 6;
    const needOuter = Math.max(0, 5 - pts.outer.length), needHole = Math.max(0, 5 - pts.hole.length);
    const edgesReady = !!photo && !needOuter && !needHole;
    const rectifyButton = $("rectifyBtn");
    rectifyButton.disabled = !edgesReady;
    rectifyButton.textContent = edgesReady ? (matrix ? "Rectify again" : "Rectify")
      : `Rectify (needs ${[needOuter && `${needOuter} more outer`, needHole && `${needHole} more hole`].filter(Boolean).join(", ")})`;
    $("calibHint").textContent = hint(needOuter, needHole);
    renderSteps();
  }

  function hint(needOuter, needHole) {
    const m = mode();
    if (!photo) return "Upload a photo of the burned target (file picker above).";
    if (m === "outer") return `Outer edge: click 8–16 points spread all the way around the disc's physical outer edge (not the burned area or a shadow).${needOuter ? ` ${needOuter} more needed.` : " Enough — switch to Centre hole."}`;
    if (m === "hole") return `Centre hole: click 6–12 points around the edge of the hole itself (not the printed or clear hub ring).${needHole ? ` ${needHole} more needed.` : " Enough — press Rectify."}`;
    if (!matrix) return `Rectify first: place at least 5 Outer edge and 5 Centre hole points (now ${pts.outer.length} and ${pts.hole.length}), then press Rectify.`;
    if (m === "bands") {
      const n = pts.bands.length;
      return n < 6
        ? `Coarse: the target has three dark bands (with fine stripes inside). Pick ONE direction from the centre where all three are clear, and click each band's inner and outer edge in turn, working outwards. ${guides ? "The dashed pink circles show where the six edges should be with this disc's starting values; the real edges are usually within about a millimetre of them. The pink ring marks the next one. " : ""}Next: band ${BAND_LABELS[n].replace(" ", ", ")} edge — where the whole band meets the light gap, not a stripe inside it.`
        : "All six edges marked. Press “Estimate radii and read angle marks”. Drag a point to adjust it.";
    }
    if (m === "boundary") return `Boundary: trace the edge between the light and dark regions, wherever it is clear — wiggles and turns included. Click points along it in order. Where it disappears (glare), press “New segment” and continue at another clear stretch. Need one continuous segment of 6+ points spanning 55 % of the band width, or 4+ segments of 3+ points. Current: segment ${currentSegment + 1}.`;
    return "Fine: click along ONE thin crosshair arm from the inside out, following its real curve — at least 12 points covering 60 % of the ring or more.";
  }

  // Editor state is snapshotted per session when it changes and written shortly after;
  // switching sessions or leaving the page writes any pending snapshot first.
  let saveTimer = null, pendingSave = null;
  function scheduleSave() {
    if (!session) return;
    pendingSave = { name: session.name, body: JSON.stringify({ ...pts, matrix }) };
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => flushSave(), 300);
  }
  function flushSave(keepalive = false) {
    clearTimeout(saveTimer);
    const save = pendingSave;
    pendingSave = null;
    if (!save) return Promise.resolve();
    return fetch(`/api/calib/${encodeURIComponent(save.name)}/editor`, {
      method: "POST", keepalive, body: save.body,
      headers: { "X-Token": S.token, "Content-Type": "application/json" },
    }).catch(() => {});
  }
  window.addEventListener("pagehide", () => flushSave(true));

  function changed({ invalidateRect = false } = {}) {
    if (invalidateRect && matrix) {
      const wasRectified = !!rectified();
      matrix = inverse = null; rectCanvas = null; fit = null; coarse = null;
      $("showRect").checked = false; $("showRect").disabled = true;
      $("candidates").innerHTML = ""; $("coarseResult").innerHTML = "";
      $("rectifyInfo").textContent = "Edges changed — rectify again.";
      $("savePreset").classList.add("hidden"); $("nextStage").classList.add("hidden");
      if (wasRectified) { view.fitted = false; fitView(); }
    }
    counts();
    draw();
    scheduleSave();
  }

  function onPointerDown(event) {
    if (!photo) return;
    canvas.setPointerCapture(event.pointerId);
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left, sy = event.clientY - rect.top;
    const hit = event.shiftKey || event.button !== 0 ? null : nearest(sx, sy);
    drag = { sx, sy, hit, moved: false, ox: view.ox, oy: view.oy, pan: !hit };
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
    const p = toImage(sx, sy);
    drag.hit.list[drag.hit.index] = mmModes.has(mode()) ? viewToMm(p) : viewToPhoto(p);
    draw();
  }

  function onPointerUp(event) {
    if (!drag) return;
    const d = drag;
    drag = null;
    const m = mode();
    if (d.moved) {
      if (!d.pan) changed({ invalidateRect: !mmModes.has(m) });
      return;
    }
    if (event.shiftKey || event.button !== 0) return;
    const p = toImage(d.sx, d.sy);
    if (!mmModes.has(m)) {
      const [x, y] = viewToPhoto(p);
      if (x < 0 || y < 0 || x > photo.naturalWidth || y > photo.naturalHeight) return;
      pts[m].push([x, y]);
      changed({ invalidateRect: true });
      return;
    }
    if (!matrix) { toast("Rectify the photo first.", true); return; }
    const mm = viewToMm(p);
    if (radius(mm) < 15 || radius(mm) > 61) { toast("That point is outside the recordable ring.", true); return; }
    if (m === "bands") {
      if (pts.bands.length >= 6) { toast("All six edges are marked. Drag one to adjust, or Undo.", true); return; }
      const last = pts.bands[pts.bands.length - 1];
      if (last && radius(mm) <= radius(last)) { toast(`Edge ${BAND_LABELS[pts.bands.length]} must be further out than ${BAND_LABELS[pts.bands.length - 1]}.`, true); return; }
      const first = pts.bands[0];
      if (first && Math.abs(((bearing(mm) - bearing(first) + 540) % 360) - 180) > 3) {
        toast("Keep all six edges on one line from the centre (within 3°). Follow the guide line.", true);
        return;
      }
      if (guides) {
        const miss = radius(mm) - guides[pts.bands.length];
        if (Math.abs(miss) > 1.5)
          toast(`Edge ${BAND_LABELS[pts.bands.length]} is ${Math.abs(miss).toFixed(1)} mm ${miss > 0 ? "outside" : "inside"} its guide circle — check it is that band's edge, not a stripe or another band.`, true);
      }
      pts.bands.push(mm);
      offEdges = new Set();
    } else if (m === "boundary") {
      pts.segments[currentSegment].push(mm);
    } else {
      pts.curve.push(mm);
    }
    changed();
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

  const stageMode = () => ({ coarse: "bands", boundary: "boundary", fine: "curve" }[stage]);

  function applyStageVisibility() {
    for (const el of document.querySelectorAll("#calibWork [data-stage]")) {
      el.classList.toggle("hidden", !el.dataset.stage.split(" ").includes(stage));
    }
    const current = mode();
    if (!["outer", "hole", stageMode()].includes(current)) document.querySelector("input[name=calibMode][value=outer]").checked = true;
  }

  async function open(entry) {
    await flushSave();
    session = entry;
    stage = entry?.state?.stage || "fine";
    photo = source = rectCanvas = null;
    pts = emptyPoints();
    currentSegment = 0;
    fit = coarse = null; selected = 0;
    guides = null; offEdges = new Set();
    matrix = inverse = null;
    $("showRect").checked = false; $("showRect").disabled = true;
    for (const id of ["candidates", "coarseResult"]) $(id).innerHTML = "";
    $("fitInfo").textContent = ""; $("rectifyInfo").textContent = "";
    $("savePreset").classList.add("hidden"); $("nextStage").classList.add("hidden");
    $("calibWork").classList.toggle("hidden", !entry);
    if (!entry) return renderSteps();
    applyStageVisibility();
    if (entry.editor) {
      const e = entry.editor;
      pts = { outer: e.outer || [], hole: e.hole || [], bands: e.bands || [], curve: e.curve || [],
              segments: e.segments?.length ? e.segments : [[]] };
      currentSegment = pts.segments.length - 1;
    }
    if (entry.photo) {
      photo = await loadImage(fileUrl(entry.photo));
      source = readPixels(photo);
      const m = entry.editor?.matrix || (entry.rectify?.succeeded ? entry.rectify.discToSourceMatrix9 : null);
      if (m) setMatrix(m);
      if (entry.rectify) showRectifyInfo(entry.rectify);
    }
    if (entry.fit && stage !== "coarse") showFit(entry.fit);
    if (entry.coarse && stage === "coarse") showCoarse(entry.coarse);
    if (stage === "coarse") loadGuides(entry);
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
    document.querySelector(`input[name=calibMode][value=${stageMode()}]`).checked = true;
    view.fitted = false;
    resize();
    changed();
  }

  // ---------------- coarse stage
  const radii = (p) => `${p.innerRadiusMm.toFixed(6)} / ${p.outerRadiusMm.toFixed(6)} mm`;

  function showCoarse(result) {
    coarse = result;
    const band = result.bandEstimate;
    const marks = result.angleMarks || {};
    if (result.expectedEdgesMm) guides = result.expectedEdgesMm;
    offEdges = new Set((result.edges || []).map((e, i) => Math.abs(e.deviationFromEndsMm ?? 0) > 0.4 ? i : -1).filter((i) => i >= 0));
    const edgeRows = (result.edges || []).map((e, i) => {
      const dev = e.deviationFromEndsMm;
      const bad = dev != null && Math.abs(dev) > 0.4;
      return `<tr><td>${BAND_LABELS[i]}</td><td class="num">${e.radiusMm.toFixed(2)}</td><td class="num">${e.expectedMm.toFixed(2)}</td>
        <td class="num ${bad ? "bad" : ""}">${dev == null ? "end point" : (dev > 0 ? "+" : "") + dev.toFixed(2)}</td></tr>`;
    }).join("");
    const edgeTable = edgeRows ? `<table class="edges"><tr><th>Edge</th><th>Clicked mm</th><th>Guide mm</th>
      <th>vs. edges 1 &amp; 6 (limit ±0.40)</th></tr>${edgeRows}</table>
      ${offEdges.size ? `<div class="warn">Red edges disagree with edges 1 and 6. Either that click, or edge 1 or 6 itself, is on the wrong boundary. Drag it onto the band edge and estimate again.</div>` : ""}` : "";
    const markText = marks.corrected
      ? `<span class="good">Angle marks read</span> (${marks.stationCount} stations, ${Number(marks.coverageDegrees).toFixed(0)}° coverage): <b>${radii(marks.corrected)}</b>`
      : `<span class="warn">Angle marks not used</span>: ${esc(marks.reason || ({ InsufficientEvidence: "the stripes were too weak to read — try the same disc with different lighting", ConflictingStations: "the readings disagreed — try different lighting or re-mark the edges" }[marks.status] || marks.status))}`;
    $("coarseResult").innerHTML = `<div class="sub">
      ${band ? `<div>Band-edge estimate: ${radii(band.parameters)} · <span class="${result.bandEstimateAccepted ? "good" : "bad"}">mean ${band.rmsErrorMm.toFixed(3)} · max ${band.maxErrorMm.toFixed(3)} mm</span></div>` : ""}
      <div>${markText}</div>
      ${(result.warnings || []).map((w) => `<div class="warn">${esc(w)}</div>`).join("")}
      ${edgeTable}
      ${result.next ? `<div>Next target: <b>${radii(result.next)}</b> (${result.nextSource === "angleMarks" ? "angle-corrected" : "band edges only — less precise"})</div>` : '<div class="bad">No usable estimate. Check that each click sits on a band edge, then try again.</div>'}
    </div>`;
    offerNext(result.next, result.next ? "Burn a new disc with these radii. Boundary is the usual next step; repeat Coarse if the angle marks could not be read." : "");
    renderSteps();
    draw();
  }

  async function loadGuides(entry) {
    guides = entry.expected?.expectedEdgesMm || entry.coarse?.expectedEdgesMm || null;
    if (guides || !entry.hasTarget) { draw(); return; }
    try {
      const result = await api("POST", `calib/${entry.name}/expected`);
      if (session?.name === entry.name) { guides = result.expectedEdgesMm || null; draw(); counts(); }
    } catch (error) {
      console.warn("guide radii unavailable:", error.message);
    }
  }

  async function runCoarse() {
    await flushSave();
    $("coarseResult").innerHTML = '<p class="muted">Estimating… reading the angle marks can take a minute on a Pi.</p>';
    $("coarseBtn").disabled = true;
    try {
      showCoarse(await api("POST", `calib/${session.name}/coarse`, { edges: pts.bands, discToSourceMatrix9: matrix }));
    } catch (error) {
      $("coarseResult").innerHTML = "";
      throw error;
    } finally { counts(); }
  }

  // ---------------- boundary + fine stages
  function showFit(result) {
    fit = result;
    selected = Math.max(0, (result.candidates || []).findIndex((c) => c.best));
    const warnings = (result.warnings || []).map((w) => `<div class="warn">${esc(w)}</div>`).join("");
    $("fitInfo").innerHTML = (result.succeeded ? '<span class="good">Fit passed</span>' : '<span class="bad">Fit did not pass</span>')
      + ` · ${result.pointCount} points · search ±${result.radiusRangeMm} mm${result.boundaryLimited ? " (hit the boundary)" : ""}`;
    $("candidates").innerHTML = warnings + (result.candidates || []).map((c, i) => {
      const p = c.parameters;
      return `<div class="cand${i === selected ? " sel" : ""}" data-cand="${i}">
        <b>#${i + 1}${c.best ? " (best)" : c.comparisonOnly ? " (comparison only)" : ""}</b>
        <span class="${c.residualAccepted ? "good" : "bad"}">mean ${c.rmsErrorMm.toFixed(3)} mm · max ${c.maxErrorMm.toFixed(3)} mm</span>
        <span>${p.innerRadiusMm.toFixed(6)}–${p.outerRadiusMm.toFixed(6)} mm</span>
        <span class="muted">c1 ${p.pitchLinear.toExponential(2)} · c2 ${p.pitchQuadratic.toExponential(2)} · c3 ${p.pitchCubic.toExponential(2)}</span>
        ${c.outlierIndices.length ? `<span class="warn">${c.outlierIndices.length} off-curve points</span>` : ""}</div>`;
    }).join("");
    const candidate = result.candidates?.[selected];
    $("savePreset").classList.toggle("hidden", !candidate || stage !== "fine");
    offerNext(candidate && !candidate.comparisonOnly ? candidate.parameters : null,
      stage === "boundary"
        ? "Check the orange prediction follows the visible boundary, then burn a Fine target with these radii."
        : "To refine further, burn another Fine target with these values.");
    draw();
    renderSteps();
  }

  async function runFit() {
    await flushSave();
    $("fitInfo").textContent = "Fitting… (can take a minute on a Pi)";
    $("fitBtn").disabled = true;
    try {
      const body = stage === "boundary" ? { segments: segmentsForFit() } : { points: sortedCurve(), fitPitch: $("fitPitch").checked };
      showFit(await api("POST", `calib/${session.name}/fit`, body));
    } finally { counts(); }
  }

  function offerNext(params, text) {
    nextParams = params;
    $("nextStage").classList.toggle("hidden", !params);
    $("nextStageText").textContent = text;
  }
  let nextParams = null;

  function startNext(nextStage) {
    if (!nextParams || !session) return;
    const geometry = presetFromParameters(nextParams);
    document.querySelector(`input[name=calibFamily][value=${geometry.family}]`).checked = true;
    applyFamily(geometry.family, $("calibPreset"), $("calibGeometry"), true);
    setGeometry($("calibGeometry"), geometry);
    $("calibStage").value = nextStage;
    const base = session.name.replace(/-(coarse|boundary|fine)(-\d+)?$/, "");
    let name = `${base}-${nextStage}`, n = 2;
    while (S.calibs.some((c) => c.name === name)) name = `${base}-${nextStage}-${n++}`;
    $("calibName").value = name;
    $("calibMediaId").value = session.state?.mediaId || $("calibMediaId").value;
    $("calibNew").dataset.previous = session.name;
    $("calibNew").classList.remove("hidden");
    $("calibNew").scrollIntoView({ behavior: "smooth", block: "start" });
    toast("Starting values filled in. Check them, then Generate target ISO.");
  }

  async function savePreset() {
    const candidate = fit?.candidates?.[selected];
    if (!candidate) throw new Error("Run the fit first.");
    if (!candidate.residualAccepted && !confirm("This candidate is above the 0.35 mm mean / 0.8 mm max limits. Save anyway?")) return;
    const id = safeName($("presetId").value || session.name);
    const preset = await api("POST", "presets", {
      id, displayName: $("presetName").value || id, mediaId: session.state?.mediaId || "",
      burnSpeed: Number($("presetSpeed").value),
      description: `Calibrated on the Pi from session ${session.name}; mean ${candidate.rmsErrorMm.toFixed(3)} mm, max ${candidate.maxErrorMm.toFixed(3)} mm.`,
      ...presetFromParameters(candidate.parameters),
    });
    await refreshPresets();
    document.querySelector(`input[name=genFamily][value=${preset.family}]`).checked = true;
    delete $("genGeometry").dataset.touched;
    applyFamily(preset.family, $("genPreset"), $("genGeometry"));
    $("genPreset").value = preset.id;
    setGeometry($("genGeometry"), preset);
    updateFamilyHint();
    toast(`Saved preset ${preset.id}. It is selected on the Generate tab.`);
  }

  function renderSteps() {
    const s = session;
    if (!s) { $("calibSteps").innerHTML = ""; return; }
    const measure = {
      coarse: ["Click the six band edges along one radius, then Estimate radii", !!coarse],
      boundary: ["Trace the light/dark boundary (one or more segments), then Reverse-infer", !!fit],
      fine: ["Click ≥12 points along one crosshair arm, then Reverse-infer", !!fit],
    }[stage];
    const finish = {
      coarse: "Use the result for the next disc (usually the Boundary stage)",
      boundary: "Check the prediction, then use the result for a Fine-stage disc",
      fine: "Check the prediction follows the arm; save as preset",
    }[stage];
    const items = [
      [`${STAGE_LABEL[stage]} stage: generate the target ISO`, !!s.hasTarget],
      ["Burn it at your chosen speed (Burn tab)", !!s.photo || !!photo],
      ["Photograph the data side and upload the photo", !!photo],
      ["Mark ≥5 outer-edge and ≥5 hole points, then Rectify", !!matrix],
      measure,
      [finish, false],
    ];
    $("calibSteps").innerHTML = items.map(([t, ok]) => `<li class="${ok ? "done" : ""}">${ok ? "✓ " : ""}${t}</li>`).join("");
  }

  function refreshList() {
    const select = $("calibSelect");
    const current = session?.name || select.value;
    select.innerHTML = option("", "—") + S.calibs.map((c) => option(c.name,
      `${c.name} · ${(c.state?.family || "dvd").toUpperCase()} · ${STAGE_LABEL[c.state?.stage || "fine"]}${c.hasTarget ? "" : " (target pending)"}`,
      c.name === current)).join("");
    if (session) {
      const updated = S.calibs.find((c) => c.name === session.name);
      if (updated) { session.hasTarget = updated.hasTarget; session.state = updated.state; renderSteps(); }
    }
  }

  function undo() {
    const m = mode();
    if (m === "boundary") {
      const segment = pts.segments[currentSegment];
      if (segment.length) segment.pop();
      else if (pts.segments.length > 1) { pts.segments.splice(currentSegment, 1); currentSegment = pts.segments.length - 1; }
      return changed();
    }
    if (!pts[m].length) return;
    pts[m].pop();
    changed({ invalidateRect: !mmModes.has(m) });
  }

  function clearMode() {
    const m = mode();
    const n = m === "boundary" ? boundaryCount() : pts[m].length;
    if (n && !confirm(`Remove all ${n} ${m} points?`)) return;
    if (m === "boundary") { pts.segments = [[]]; currentSegment = 0; } else pts[m] = [];
    changed({ invalidateRect: !mmModes.has(m) });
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
  $("undoPt").addEventListener("click", undo);
  $("clearPts").addEventListener("click", clearMode);
  $("newSegment").addEventListener("click", () => {
    document.querySelector("input[name=calibMode][value=boundary]").checked = true;
    if (pts.segments[currentSegment].length) { pts.segments.push([]); currentSegment = pts.segments.length - 1; }
    changed();
  });
  $("candidates").addEventListener("click", (event) => {
    const el = event.target.closest("[data-cand]");
    if (!el || !fit) return;
    selected = Number(el.dataset.cand);
    showFit(fit);
  });
  $("nextBoundary").addEventListener("click", () => startNext("boundary"));
  $("nextFine").addEventListener("click", () => startNext("fine"));
  $("nextCoarse").addEventListener("click", () => startNext("coarse"));

  return {
    open, uploadPhoto, rectify, runFit, runCoarse, savePreset, refreshList, resize,
    get session() { return session; },
  };
})();

async function createCalibration() {
  const name = safeName($("calibName").value);
  if (!$("calibName").value) throw new Error("Give the session a name, e.g. imation-optodisc-coarse.");
  const stage = $("calibStage").value;
  const job = await api("POST", "jobs", {
    type: "calib-target", name, stage, mediaId: $("calibMediaId").value,
    previous: $("calibNew").dataset.previous || "", ...readGeometry($("calibGeometry")),
  });
  delete $("calibNew").dataset.previous;
  $("calibNew").classList.add("hidden");
  S.selectedJob = job.id;
  whenJobDone(job, async (done) => {
    await refreshFiles();
    if (done.status === "done") {
      $("burnIso").value = done.result.iso;
      toast(`${STAGE_LABEL[stage]} target ready. Burn it on the Burn tab, then photograph it.`);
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
  $("genPreset").addEventListener("change", () => { setGeometry($("genGeometry"), presetById($("genPreset").value)); delete $("genGeometry").dataset.touched; Editor.refresh(); });
  $("genGeometry").addEventListener("input", () => { $("genGeometry").dataset.touched = "1"; });
  $("calibPreset").addEventListener("change", () => setGeometry($("calibGeometry"), presetById($("calibPreset").value)));
  for (const radio of document.querySelectorAll("input[name=genFamily]")) radio.addEventListener("change", () => {
    delete $("genGeometry").dataset.touched;
    applyFamily(radioValue("genFamily"), $("genPreset"), $("genGeometry"));
    updateFamilyHint();
  });
  for (const radio of document.querySelectorAll("input[name=calibFamily]")) radio.addEventListener("change", () =>
    applyFamily(radioValue("calibFamily"), $("calibPreset"), $("calibGeometry")));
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
  $("coarseBtn").addEventListener("click", guard(() => Calib.runCoarse()));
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
  buildGeometry($("genGeometry"), radioValue("genFamily"));
  buildGeometry($("calibGeometry"), radioValue("calibFamily"));
  updateFamilyHint();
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
