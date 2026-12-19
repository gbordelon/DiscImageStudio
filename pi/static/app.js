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
// The engine stores the track-spacing shape as three tiny polynomial coefficients:
//   pitch(x) = p0 · (1 + c1·x + c2·x² + c3·x³),  x = 0 at the inner radius, 1 at the outer.
// The form shows the same shape as three readable numbers instead: how much wider (+) or
// narrower (−) the track spacing is, in parts per million, ⅓ of the way out, ⅔ of the way
// out and at the outer edge, compared with the inner edge. Both forms hold the same
// information; Pitch.toCoefficients / fromCoefficients convert exactly.
const PITCH_POINTS = [1 / 3, 2 / 3, 1];
const PITCH_FIELDS = [
  ["pitchPpm1", "Track spacing ⅓ out (ppm)", "any",
    "How much wider (+) or narrower (−) the track spacing is one third of the way out, compared with the inner edge, in parts per million."],
  ["pitchPpm2", "Track spacing ⅔ out (ppm)", "any",
    "How much wider (+) or narrower (−) the track spacing is two thirds of the way out, compared with the inner edge, in parts per million."],
  ["pitchPpm3", "Track spacing at outer edge (ppm)", "any",
    "How much wider (+) or narrower (−) the track spacing is at the outer edge, compared with the inner edge, in parts per million."],
];

const Pitch = (() => {
  const M = PITCH_POINTS.map((x) => [x, x * x, x * x * x]);
  // 3×3 inverse by Gauss-Jordan; M is fixed and well conditioned.
  const inverse = (() => {
    const a = M.map((row, i) => [...row, ...[0, 1, 2].map((j) => (i === j ? 1 : 0))]);
    for (let c = 0; c < 3; c++) {
      let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
      [a[c], a[p]] = [a[p], a[c]];
      const d = a[c][c]; for (let k = 0; k < 6; k++) a[c][k] /= d;
      for (let r = 0; r < 3; r++) if (r !== c) { const f = a[r][c]; for (let k = 0; k < 6; k++) a[r][k] -= f * a[c][k]; }
    }
    return a.map((row) => row.slice(3));
  })();
  // c = [c1, c2, c3] (plain fractions) <-> ppm at the three points.
  const fromCoefficients = (c) => M.map((row) => 1e6 * (row[0] * c[0] + row[1] * c[1] + row[2] * c[2]));
  const toCoefficients = (ppm) => inverse.map((row) => 1e-6 * (row[0] * ppm[0] + row[1] * ppm[1] + row[2] * ppm[2]));
  const round = (v) => Number(v.toFixed(6));
  return { fromCoefficients, toCoefficients, round };
})();

const GEOM_FIELDS = {
  dvd: [
    ["totalSectors", "Total sectors", 1],
    ["usableSectors", "Usable sectors", 1],
    ["innerRadiusMm", "Inner radius mm", "any"],
    ["outerRadiusMm", "Outer radius mm", "any"],
    ["channelBitLengthNm", "Channel bit nm", "any"],
    ...PITCH_FIELDS,
  ],
  cd: [
    ["totalSectors", "Total sectors", 1],
    ["usableSectors", "Usable sectors", 1],
    ["innerRadiusMm", "Inner radius mm", "any"],
    ["outerRadiusMm", "Outer radius mm", "any"],
    ["velocityMmPerSecond", "Scan velocity mm/s", "any"],
    ...PITCH_FIELDS,
  ],
};

function buildGeometry(container, family = "dvd") {
  container.dataset.family = family;
  container.innerHTML = GEOM_FIELDS[family].map(([key, label, step, help]) =>
    `<label${help ? ` title="${esc(help)}"` : ""}>${label}<input type="number" step="${step}" data-key="${key}"></label>`).join("")
    + `<p class="muted geomHelp">Track spacing: how much wider (+) or narrower (−) the spiral's track spacing is at each point than at the
      inner edge, in parts per million. Open <b>Pitch shape and twist preview</b> to see what a change does to a burn.</p>`;
}

const radioValue = (name) => document.querySelector(`input[name=${name}]:checked`).value;

function setGeometry(container, preset) {
  const ppm = Pitch.fromCoefficients([preset?.pitchLinear ?? 0, preset?.pitchQuadratic ?? 0, preset?.pitchCubic ?? 0]);
  container.dataset.baseline = JSON.stringify(ppm);
  container.dataset.baselineName = preset?.displayName || preset?.id || "";
  for (const input of container.querySelectorAll("input")) {
    const key = input.dataset.key;
    let value = preset?.[key];
    if (value === undefined && key === "usableSectors") value = preset?.totalSectors;
    if (value === undefined && key === "channelBitLengthNm") value = 133.3;
    if (value === undefined && key === "velocityMmPerSecond") value = 1200;
    const pitchIndex = ["pitchPpm1", "pitchPpm2", "pitchPpm3"].indexOf(key);
    if (pitchIndex >= 0) value = Pitch.round(ppm[pitchIndex]);
    input.value = value ?? "";
  }
  if (container.id === "genGeometry" && typeof PitchPanel !== "undefined") PitchPanel.reset();
}

function readGeometry(container) {
  const g = { family: container.dataset.family || "dvd" };
  for (const input of container.querySelectorAll("input")) {
    if (input.value === "") throw new Error(`Fill in ${input.parentElement.textContent.trim()}.`);
    g[input.dataset.key] = Number(input.value);
  }
  const [c1, c2, c3] = Pitch.toCoefficients([g.pitchPpm1, g.pitchPpm2, g.pitchPpm3]);
  Object.assign(g, { pitchLinear: c1, pitchQuadratic: c2, pitchCubic: c3 });
  delete g.pitchPpm1; delete g.pitchPpm2; delete g.pitchPpm3;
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
  if (name === "text") TextRing.render();
  if (name === "qr") QrRing.render();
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
      refreshFiles().then(() => Layouts.refresh()).catch(() => {});
    }
    S.lastJobStatus.set(job.id, job.status);
  }
  renderJobs();
  Layouts.render();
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

  FilesTab.render(f);
  $("statusline").dataset.free = f.freeBytes;
  Calib.refreshList();
}

// ------------------------------------------------------------------ files tab: lists with multi-select delete
const FilesTab = (() => {
  const sel = { iso: new Set(), up: new Set() };
  const last = { iso: null, up: null };     // anchor for shift-click ranges
  let filter = "all", files = { isos: [], uploads: [], previews: [] };
  const when = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const isPicture = (name) => /\.(png|jpe?g|gif|bmp|webp)$/i.test(name);

  function shownUploads() {
    const ups = files.uploads.map((u) => ({ ...u, kind: "Uploaded picture" }));
    const pre = files.previews.map((u) => ({ ...u, kind: "Read-back preview" }));
    return filter === "uploads" ? ups : filter === "previews" ? pre : [...ups, ...pre].sort((a, b) => b.mtime - a.mtime);
  }

  function render(f) {
    files = f;
    const present = new Set([...f.isos, ...f.uploads, ...f.previews].map((x) => x.path));
    for (const set of Object.values(sel)) for (const p of [...set]) if (!present.has(p)) set.delete(p);

    const isoBytes = f.isos.reduce((a, i) => a + i.size, 0);
    $("isoSummary").textContent = `${f.isos.length} image${f.isos.length === 1 ? "" : "s"} · ${bytes(isoBytes)} · ${bytes(f.freeBytes)} free`;
    $("isoTable").innerHTML = f.isos.length ? `<thead><tr><th></th><th>Name</th><th>Type</th><th class="num">Size</th><th>Made</th><th></th></tr></thead><tbody>`
      + f.isos.map((i) => `<tr data-pick="iso" data-path="${esc(i.path)}" class="${sel.iso.has(i.path) ? "sel" : ""}">
          <td><input type="checkbox" ${sel.iso.has(i.path) ? "checked" : ""} aria-label="Select ${esc(i.name)}"></td>
          <td class="name">${esc(i.name)}</td><td>${(i.family || "dvd").toUpperCase()}</td><td class="num">${bytes(i.size)}</td>
          <td class="date">${when(i.mtime)}</td>
          <td class="actions"><button class="ghost" data-burn="${esc(i.path)}">Burn…</button><a class="btn" href="${fileUrl(i.path)}" download>Download</a></td></tr>`).join("")
        + "</tbody>"
      : '<tr><td class="muted">No disc images yet.</td></tr>';

    const list = shownUploads();
    const upBytes = [...f.uploads, ...f.previews].reduce((a, u) => a + u.size, 0);
    $("upSummary").textContent = `${f.uploads.length} uploaded · ${f.previews.length} previews · ${bytes(upBytes)}`;
    for (const b of $("upFilter").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.show === filter));
    $("uploadTable").innerHTML = list.length ? `<thead><tr><th></th><th></th><th>Name</th><th>Kind</th><th class="num">Size</th><th>Added</th><th></th></tr></thead><tbody>`
      + list.map((u) => `<tr data-pick="up" data-path="${esc(u.path)}" class="${sel.up.has(u.path) ? "sel" : ""}">
          <td><input type="checkbox" ${sel.up.has(u.path) ? "checked" : ""} aria-label="Select ${esc(u.name)}"></td>
          <td class="thumbCell">${isPicture(u.name) ? `<img loading="lazy" src="${fileUrl(u.path)}" alt="">` : ""}</td>
          <td class="name">${esc(u.name)}</td><td class="muted">${u.kind}</td><td class="num">${bytes(u.size)}</td>
          <td class="date">${when(u.mtime)}</td>
          <td class="actions"><a class="btn" href="${fileUrl(u.path)}" target="_blank">Open</a></td></tr>`).join("") + "</tbody>"
      : `<tr><td class="muted">${filter === "previews" ? "No read-back previews." : "Nothing here yet."}</td></tr>`;
    counts();
  }

  function counts() {
    const isoN = sel.iso.size, upShown = shownUploads().map((u) => u.path), upN = upShown.filter((p) => sel.up.has(p)).length;
    $("isoCount").textContent = isoN ? `${isoN} selected` : "";
    $("isoDelete").disabled = !isoN;
    $("isoDelete").textContent = isoN ? `Delete ${isoN} selected` : "Delete selected";
    $("isoAll").checked = files.isos.length > 0 && isoN === files.isos.length;
    $("isoAll").indeterminate = isoN > 0 && isoN < files.isos.length;
    $("upCount").textContent = upN ? `${upN} selected` : "";
    $("upDelete").disabled = !upN;
    $("upDelete").textContent = upN ? `Delete ${upN} selected` : "Delete selected";
    $("upAll").checked = upShown.length > 0 && upN === upShown.length;
    $("upAll").indeterminate = upN > 0 && upN < upShown.length;
  }

  function toggle(row, shift) {
    const group = row.dataset.pick, path = row.dataset.path, set = sel[group];
    const rows = [...row.closest("tbody").querySelectorAll("tr[data-pick]")];
    const on = !set.has(path);
    if (shift && last[group]) {
      const a = rows.findIndex((r) => r.dataset.path === last[group]), b = rows.indexOf(row);
      if (a >= 0) for (const r of rows.slice(Math.min(a, b), Math.max(a, b) + 1)) on ? set.add(r.dataset.path) : set.delete(r.dataset.path);
    } else if (on) set.add(path); else set.delete(path);
    last[group] = path;
    for (const r of rows) {
      const picked = set.has(r.dataset.path);
      r.classList.toggle("sel", picked);
      r.querySelector("input[type=checkbox]").checked = picked;
    }
    counts();
  }

  async function remove(group) {
    const paths = group === "iso" ? [...sel.iso] : shownUploads().map((u) => u.path).filter((p) => sel.up.has(p));
    if (!paths.length) return;
    const names = paths.map((p) => p.split("/").pop());
    const preview = names.slice(0, 8).join("\n") + (names.length > 8 ? `\n…and ${names.length - 8} more` : "");
    const extra = group === "iso" ? "\n\nTheir sidecar files and read-back previews are deleted too." : "";
    if (!confirm(`Delete ${paths.length} file${paths.length === 1 ? "" : "s"}?\n\n${preview}${extra}`)) return;
    const result = await api("POST", "files/delete", { paths });
    for (const p of result.deleted) sel[group].delete(p);
    await refreshFiles();
    toast(result.failed.length
      ? `Deleted ${result.deleted.length}; ${result.failed.length} failed: ${result.failed.map((x) => x.error).join("; ")}`
      : `Deleted ${result.deleted.length} file${result.deleted.length === 1 ? "" : "s"}.`);
  }

  function wire() {
    for (const id of ["isoTable", "uploadTable"]) {
      $(id).addEventListener("click", (event) => {
        if (event.target.closest("a, button")) return;
        const row = event.target.closest("tr[data-pick]");
        if (!row) return;
        if (event.target.matches("input[type=checkbox]")) event.preventDefault();
        toggle(row, event.shiftKey);
      });
    }
    $("isoAll").addEventListener("change", () => {
      if ($("isoAll").checked) files.isos.forEach((i) => sel.iso.add(i.path)); else sel.iso.clear();
      render(files);
    });
    $("upAll").addEventListener("change", () => {
      const shown = shownUploads().map((u) => u.path);
      if ($("upAll").checked) shown.forEach((p) => sel.up.add(p)); else shown.forEach((p) => sel.up.delete(p));
      render(files);
    });
    for (const b of $("upFilter").querySelectorAll("button")) b.addEventListener("click", () => { filter = b.dataset.show; render(files); });
    $("isoDelete").addEventListener("click", guard(() => remove("iso")));
    $("upDelete").addEventListener("click", guard(() => remove("up")));
  }
  return { render, wire };
})();

async function refreshPresets() {
  S.presets = await api("GET", "presets");
  applyFamily(radioValue("genFamily"), $("genPreset"), $("genGeometry"), !!$("genGeometry").dataset.touched);
  applyFamily(radioValue("calibFamily"), $("calibPreset"), $("calibGeometry"));
  $("presetTable").innerHTML = `<thead><tr><th>Name</th><th>Type</th><th class="num">Radii</th><th class="num">Sectors</th><th></th></tr></thead>`
    + allPresets().map((p) => `<tr><td class="name">${esc(p.label)}</td><td>${(p.family || "dvd").toUpperCase()}</td>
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
// Composition in disc millimetres. World origin = the centre of the layout (the disc
// centre for a single disc), x right, y down. Each disc's picture is a square crop of
// ±R mm around its centre, where R is how the engines sample a picture: the DVD outer
// radius, or for CD the radius where the usable sectors end. Tone (levels, dither,
// brightness) is applied by the engine; the "Tones" view only approximates it.
const Editor = (() => {
  const DISC_MM = 120, HOLE_R = 7.5, DISC_R = 60, MARGIN_MM = 8;
  const MM_PER_CSS_PX = 25.4 / 96;      // CSS reference pixel: 1/96 inch
  const GRIDS = { "1x1": [1, 1], "2x3": [2, 3], "3x2": [3, 2], "3x3": [3, 3] };
  // Hexagonal layouts are keyed "hex-3-4-3": discs per row, top to bottom. Neighbouring rows
  // sit half a disc sideways and √3/2 of a disc apart, so with no spacing every disc touches
  // its neighbours (the densest way to pack circles: about 91% of the area).
  const HEX_MAX_ROWS = 7, HEX_MAX_PER_ROW = 7, HEX_MAX_DISCS = 30;
  function parseShape(key) {
    if (GRIDS[key]) { const [rows, cols] = GRIDS[key]; return { hex: false, rows: Array(rows).fill(cols) }; }
    const m = /^hex-(\d+(?:-\d+)*)$/.exec(key || "");
    if (!m) return null;
    const rows = m[1].split("-").map(Number);
    if (rows.length > HEX_MAX_ROWS || rows.some((n) => n < 1 || n > HEX_MAX_PER_ROW)
        || rows.reduce((a, b) => a + b, 0) > HEX_MAX_DISCS || rows.reduce((a, b) => a + b, 0) < 2) return null;
    return { hex: true, rows };
  }
  const shapeLabel = (key) => {
    const shape = parseShape(key);
    if (!shape) return key;
    if (!shape.hex) return key === "1x1" ? "Single" : key.replace("x", " × ");
    return `Hex ${shape.rows.join("-")} (${shape.rows.reduce((a, b) => a + b, 0)} discs)`;
  };
  const canvas = $("editCanvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let img = null, inverted = null, name = "";
  let st = null;
  st = defaults();
  let drag = null, pending = 0, view = null, selected = null;

  function defaults() {
    return {
      rot: 0, zoomLog: 0, x: 0, y: 0, mirror: false, invert: false, bg: $("editBg").value || "#ffffff",
      grid: st?.grid || "1x1", gap: st?.gap ?? 20, marks: st?.marks ?? true, wall: st?.wall || "#2a2c31",
      excluded: [], cut: st?.cut || { on: false, centre: null, clear: 4, tip: 1.5, parts: "2" },
    };
  }
  // CNC cut planning (hexagonal walls): rectangle, centre cut-outs and filler pieces.
  const cutActive = () => !!(st.cut?.on && parseShape(st.grid)?.hex);
  const cutCentre = (geo) => st.cut.centre ?? Math.round((geo.ri + 1) * 10) / 10;
  let cutResult = null;           // { key, plan }
  const zoom = () => Math.pow(2, st.zoomLog);
  const isLayout = () => st.grid !== "1x1";
  const letters = "ABCDEFG";

  // Disc centres in mm, centred on the layout's bounding box. Rows are lettered from the top,
  // discs numbered from the left within each row.
  function discs() {
    const shape = parseShape(st.grid) || parseShape("1x1");
    const pitch = DISC_MM + st.gap, rowPitch = shape.hex ? pitch * Math.sqrt(3) / 2 : pitch, out = [];
    let offset = 0;
    shape.rows.forEach((n, r) => {
      // Column positions are offset + k (in pitches). Hex rows must sit half a pitch from the row
      // above: centre the row if its length allows that, otherwise zig-zag left and right.
      const centred = -(n - 1) / 2;
      if (!shape.hex || r === 0) offset = centred;
      else if (Math.abs(Math.abs(centred - offset) % 1 - 0.5) < 1e-9) offset = centred;
      else offset = r % 2 ? centred + 0.5 : centred - 0.5;
      for (let c = 0; c < n; c++) {
        const id = `${letters[r]}${c + 1}`;
        out.push({ id, row: r, col: c, x: (offset + c) * pitch, y: r * rowPitch, included: !st.excluded.includes(id) });
      }
    });
    const xs = out.map((d) => d.x), ys = out.map((d) => d.y);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    for (const d of out) { d.x -= cx; d.y -= cy; }
    if (cutActive()) {
      // Discs that end up (almost) entirely outside the wall rectangle are not burned at all.
      const rc = CutPlan.wallRect(out);
      for (const d of out) {
        const dx = Math.max(rc.x0 - d.x, 0, d.x - rc.x1), dy = Math.max(rc.y0 - d.y, 0, d.y - rc.y1);
        if (Math.hypot(dx, dy) > DISC_R - 5) { d.included = false; d.outside = true; }
      }
    }
    return out;
  }
  const cutRect = () => (cutActive() ? CutPlan.wallRect(discs()) : null);

  function extent() {
    const list = discs(), shape = parseShape(st.grid) || parseShape("1x1");
    const xs = list.map((d) => d.x), ys = list.map((d) => d.y);
    const w = Math.max(...xs) - Math.min(...xs) + DISC_MM, h = Math.max(...ys) - Math.min(...ys) + DISC_MM;
    return { w, h, rows: shape.rows.length, cols: Math.max(...shape.rows), count: list.length, hex: shape.hex,
             cover: (list.length * Math.PI * DISC_R * DISC_R) / (w * h) };
  }

  // Which disc covers a point: a coarse bucket grid so each pixel checks only nearby discs.
  function discLocator(list) {
    const cell = DISC_MM, minX = Math.min(...list.map((d) => d.x)) - DISC_R, minY = Math.min(...list.map((d) => d.y)) - DISC_R;
    const cols = Math.ceil((Math.max(...list.map((d) => d.x)) + DISC_R - minX) / cell) + 1;
    const rows = Math.ceil((Math.max(...list.map((d) => d.y)) + DISC_R - minY) / cell) + 1;
    const buckets = Array.from({ length: cols * rows }, () => []);
    list.forEach((d, i) => {
      for (let by = Math.floor((d.y - DISC_R - minY) / cell); by <= Math.floor((d.y + DISC_R - minY) / cell); by++)
        for (let bx = Math.floor((d.x - DISC_R - minX) / cell); bx <= Math.floor((d.x + DISC_R - minX) / cell); bx++)
          if (bx >= 0 && by >= 0 && bx < cols && by < rows) buckets[by * cols + bx].push(i);
    });
    // Returns [disc index or -1, distance from that disc's centre].
    return (xm, ym) => {
      const bx = Math.floor((xm - minX) / cell), by = Math.floor((ym - minY) / cell);
      if (bx < 0 || by < 0 || bx >= cols || by >= rows) return [-1, Infinity];
      let best = -1, br = Infinity;
      for (const i of buckets[by * cols + bx]) {
        const r = Math.hypot(xm - list[i].x, ym - list[i].y);
        if (r < br) { br = r; best = i; }
      }
      return [best, br];
    };
  }

  function geometry() {
    const form = $("genGeometry");
    const get = (key) => Number(form.querySelector(`input[data-key=${key}]`)?.value);
    const family = form.dataset.family || "dvd";
    const ri = get("innerRadiusMm") || 24, ro = get("outerRadiusMm") || 58;
    const total = get("totalSectors") || 1, usable = get("usableSectors") || total;
    const end = Math.sqrt(ri * ri + (ro * ro - ri * ri) * Math.min(1, usable / total));
    return { family, ri, end, imageR: family === "cd" ? end : ro };
  }

  // The box the picture covers at 100% zoom: one disc's sampling square, or the whole layout.
  function fitBox(geo) {
    if (!isLayout()) return { w: 2 * geo.imageR, h: 2 * geo.imageR };
    const rc = cutRect();
    if (rc) return { w: rc.x1 - rc.x0, h: rc.y1 - rc.y0 };
    const e = extent();
    return { w: e.w, h: e.h };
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

  // mm of disc per source pixel at the current zoom (the picture covers the fit box).
  function mmPerSourcePx(geo) {
    const pic = source();
    if (!pic) return null;
    const box = fitBox(geo);
    const w = pic.naturalWidth || pic.width, h = pic.naturalHeight || pic.height;
    return Math.min(box.w / w, box.h / h) / zoom();
  }

  // Draw background + picture + alignment marks into a canvas w×h px whose centre is the
  // world point (cx, cy) mm, at s px per mm.
  function drawWorld(g2, w, h, s, cx, cy, geo, marks) {
    g2.save();
    g2.setTransform(1, 0, 0, 1, 0, 0);
    g2.fillStyle = st.bg;
    g2.fillRect(0, 0, w, h);
    const pic = source();
    if (pic) {
      g2.translate(w / 2 + (st.x - cx) * s, h / 2 + (st.y - cy) * s);
      g2.rotate(st.rot * Math.PI / 180);
      g2.scale(st.mirror ? -1 : 1, 1);
      const pw = pic.naturalWidth || pic.width, ph = pic.naturalHeight || pic.height;
      const k = mmPerSourcePx(geo) * s;
      g2.scale(k, k);
      g2.imageSmoothingEnabled = true;
      g2.imageSmoothingQuality = "high";
      g2.drawImage(pic, -pw / 2, -ph / 2);
    }
    g2.restore();
    if (marks) {
      for (const d of discs()) drawMark(g2, w, h, s, cx, cy, d, geo);
    }
  }

  // A black wedge with a white edge, pointing at the centre from the 12 o'clock end of the
  // written area, so it reads on light and dark pictures alike.
  function drawMark(g2, w, h, s, cx, cy, d, geo) {
    const px = (x, y) => [w / 2 + (x - cx) * s, h / 2 + (y - cy) * s];
    const tip = px(d.x, d.y - (geo.end - 7)), a = px(d.x - 3, d.y - (geo.end - 0.6)), b = px(d.x + 3, d.y - (geo.end - 0.6));
    g2.save();
    g2.beginPath(); g2.moveTo(...tip); g2.lineTo(...a); g2.lineTo(...b); g2.closePath();
    g2.lineJoin = "round"; g2.lineWidth = Math.max(1, 1.2 * s); g2.strokeStyle = "#fff"; g2.stroke();
    g2.fillStyle = "#000"; g2.fill();
    g2.restore();
  }

  const phase = (x, y) => {
    let hsh = (x * 374761393 + y * 668265263) | 0;
    hsh = Math.imul(hsh ^ (hsh >>> 13), 1274126177);
    return ((hsh ^ (hsh >>> 16)) >>> 0) / 4294967296;
  };
  const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

  function layoutView() {
    const e = extent(), full = radioValue("editScale") === "full";
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const wMm = e.w + 2 * MARGIN_MM, hMm = e.h + 2 * MARGIN_MM;
    let cssW, cssH;
    if (full) { cssW = wMm / MM_PER_CSS_PX; cssH = hMm / MM_PER_CSS_PX; }
    else {
      const box = Math.min(640, $("editScroll").parentElement.clientWidth || 640);
      const k = box / Math.max(wMm, hMm);
      cssW = wMm * k; cssH = hMm * k;
    }
    const w = Math.round(cssW * ratio), h = Math.round(cssH * ratio);
    return { w, h, cssW, cssH, s: w / wMm, full };
  }

  function render() {
    pending = 0;
    const geo = geometry();
    view = layoutView();
    const { w, h, s } = view;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    canvas.style.width = `${view.cssW}px`; canvas.style.height = `${view.cssH}px`;
    $("editScroll").classList.toggle("full", view.full);
    const marks = isLayout() && st.marks;
    drawWorld(ctx, w, h, s, 0, 0, geo, marks);

    const tone = radioValue("editView") === "tone";
    const data = ctx.getImageData(0, 0, w, h), px = data.data;
    const levels = geo.family === "cd" ? Number($("genLevels").value) : 2;
    const dither = Math.min(1, Math.max(0, Number($("genDither").value) || 0));
    const bright = Number($("genBright").value) || 0;
    const [wr, wg, wb] = hex(st.wall), silver = [201, 204, 209];
    const list = discs(), locate = discLocator(list);
    const included = list.map((d) => d.included);
    const rc = cutRect(), centreR = rc ? cutCentre(geo) : 0;
    for (let y = 0; y < h; y++) {
      const ym = (y + 0.5 - h / 2) / s;
      for (let x = 0; x < w; x++) {
        const xm = (x + 0.5 - w / 2) / s;
        const [k0, r] = locate(xm, ym), i = (y * w + x) * 4;
        let R = px[i], G = px[i + 1], B = px[i + 2];
        const inRect = rc && xm >= rc.x0 && xm <= rc.x1 && ym >= rc.y0 && ym <= rc.y1;
        if (rc && !inRect) {
          R = R * 0.1 + wr * 0.9; G = G * 0.1 + wg * 0.9; B = B * 0.1 + wb * 0.9;     // trimmed away
        } else if (rc && (r > DISC_R || r < centreR)) {
          // Filled by donor pieces carrying the picture: shown like the written area.
          if (tone) {
            const gray = Math.min(255, Math.max(0, 0.299 * R + 0.587 * G + 0.114 * B + bright));
            R = G = B = levels === 4 ? Math.min(3, Math.max(0, Math.floor(gray / 85 + 0.5 + dither * (phase(x, y) - 0.5)))) * 85
              : gray >= 128 + dither * 255 * (phase(x, y) - 0.5) ? 255 : 0;
          }
        } else if (r > DISC_R || r < HOLE_R) {
          // Wall (or the hole): the picture only faintly, to show what falls in the gaps.
          const k = r < HOLE_R ? 0 : 0.16;
          R = R * k + wr * (1 - k); G = G * k + wg * (1 - k); B = B * k + wb * (1 - k);
        } else if (r < geo.ri || r > geo.end) {
          const k = tone ? 0.1 : 0.45;   // unwritten hub and rim
          R = R * k + silver[0] * (1 - k); G = G * k + silver[1] * (1 - k); B = B * k + silver[2] * (1 - k);
        } else if (tone) {
          const gray = 0.299 * R + 0.587 * G + 0.114 * B;
          const adj = Math.min(255, Math.max(0, gray + bright));
          let out;
          if (levels === 4) out = Math.min(3, Math.max(0, Math.floor(adj / 85 + 0.5 + dither * (phase(x, y) - 0.5)))) * 85;
          else out = adj >= 128 + dither * 255 * (phase(x, y) - 0.5) ? 255 : 0;
          R = G = B = out;
        }
        if (k0 >= 0 && !included[k0] && r <= DISC_R) {
          R = R * 0.35 + wr * 0.65; G = G * 0.35 + wg * 0.65; B = B * 0.35 + wb * 0.65;
        }
        px[i] = R; px[i + 1] = G; px[i + 2] = B;
      }
    }
    ctx.putImageData(data, 0, 0);
    drawOverlays(geo);
    updateReadouts(geo);
  }

  function drawOverlays(geo) {
    const { w, h, s } = view;
    const P = (x, y) => [w / 2 + x * s, h / 2 + y * s];
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    ctx.save();
    for (const d of discs()) {
      const [cx, cy] = P(d.x, d.y);
      ctx.beginPath(); ctx.arc(cx, cy, DISC_R * s, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,.35)"; ctx.lineWidth = ratio; ctx.stroke();
      if (!isLayout()) {
        for (const [radius, color] of [[geo.ri, "rgba(80,200,255,.8)"], [geo.end, "rgba(80,200,255,.8)"]]) {
          ctx.beginPath(); ctx.arc(cx, cy, radius * s, 0, Math.PI * 2); ctx.strokeStyle = color; ctx.stroke();
        }
      } else {
        ctx.font = `600 ${Math.max(11 * ratio, 4.5 * s)}px system-ui`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillStyle = d.included ? "#3a3d42" : "#888";
        ctx.fillText(d.included ? d.id : `${d.id} off`, cx, cy + 15 * s);
      }
      if (selected === d.id) {
        ctx.beginPath(); ctx.arc(cx, cy, (DISC_R + 1.5) * s, 0, Math.PI * 2);
        ctx.strokeStyle = "#ff7a00"; ctx.lineWidth = 2.5 * ratio; ctx.stroke();
      }
    }
    const top = discs().filter((d) => d.row === 0);
    if (isLayout() && top.length > 1 && st.gap > 0) {
      // Spacing dimension between the first two discs of the top row.
      const d = top, y = d[0].y - DISC_R + 12;
      const [x1, yy] = P(d[0].x + DISC_R, y), [x2] = P(d[1].x - DISC_R, y);
      ctx.strokeStyle = "#7fb2ff"; ctx.fillStyle = "#9cc2ff"; ctx.lineWidth = ratio;
      ctx.beginPath(); ctx.moveTo(x1, yy); ctx.lineTo(x2, yy);
      ctx.moveTo(x1, yy - 5 * ratio); ctx.lineTo(x1, yy + 5 * ratio); ctx.moveTo(x2, yy - 5 * ratio); ctx.lineTo(x2, yy + 5 * ratio); ctx.stroke();
      ctx.font = `${11 * ratio}px system-ui`; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      ctx.fillText(`${st.gap} mm`, (x1 + x2) / 2, yy - 7 * ratio);
    }
    const rc = cutRect();
    if (rc) {
      const [x0, y0] = P(rc.x0, rc.y0), [x1, y1] = P(rc.x1, rc.y1);
      ctx.setLineDash([]); ctx.strokeStyle = "#ff7a00"; ctx.lineWidth = 2 * ratio;
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      ctx.setLineDash([4 * ratio, 3 * ratio]); ctx.lineWidth = ratio; ctx.strokeStyle = "rgba(255,122,0,.9)";
      for (const d of discs()) {
        if (d.outside) continue;
        const [cx, cy] = P(d.x, d.y);
        ctx.beginPath(); ctx.arc(cx, cy, cutCentre(geo) * s, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.setLineDash([]);
      const fresh = cutResult && cutResult.key === cutKey(geo);
      if (fresh) {
        ctx.strokeStyle = "rgba(255,255,255,.85)"; ctx.lineWidth = ratio;
        ctx.font = `600 ${Math.max(9 * ratio, 3 * s)}px system-ui`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        for (const p of cutResult.plan.pieces) {
          ctx.beginPath();
          p.poly.forEach(([x, y], k) => { const [X, Y] = P(x, y); k ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
          ctx.closePath(); ctx.stroke();
          const [cx, cy] = P(...CutPlan.centroid(p.poly));
          ctx.fillStyle = "rgba(0,0,0,.55)"; ctx.fillText(p.id, cx + ratio, cy + ratio);
          ctx.fillStyle = "#fff"; ctx.fillText(p.id, cx, cy);
        }
      }
    }
    if (!img) {
      ctx.fillStyle = "#aaa"; ctx.font = `${15 * ratio}px system-ui`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("Upload or pick a picture", w / 2, h / 2);
    }
    ctx.restore();
  }

  function updateReadouts(geo) {
    const e = extent();
    $("rotVal").textContent = `${st.rot}°`;
    $("zoomVal").textContent = `${Math.round(zoom() * 100)}%`;
    $("brightVal").textContent = String(Number($("genBright").value) || 0);
    $("gapVal").textContent = `${st.gap} mm`;
    const rc = cutRect();
    $("layoutSize").textContent = !isLayout() ? "" : rc
      ? `${discs().filter((d) => !d.outside).length} discs · finished wall ${(rc.x1 - rc.x0).toFixed(0)} × ${(rc.y1 - rc.y0).toFixed(0)} mm`
        + ` · ${((rc.x1 - rc.x0) / 25.4).toFixed(1)} × ${((rc.y1 - rc.y0) / 25.4).toFixed(1)} in (orange: the cut edge)`
      : `${e.count} discs · ${e.w.toFixed(0)} × ${e.h.toFixed(0)} mm · ${(e.w / 25.4).toFixed(1)} × ${(e.h / 25.4).toFixed(1)} in`
        + ` · discs cover ${Math.round(e.cover * 100)}% of that box${st.gap === 0 ? " · touching" : ""}`;
    CutUi.sync(geo);
    $("editInfo").textContent = (view.full
      ? "Full size: 1 mm on screen ≈ 1 mm on the disc (assumes 96 CSS px per inch; screens vary a little). Scroll to look around. "
      : "") + (isLayout()
      ? "Drag to move the picture across the wall · wheel to zoom · click a disc to select it."
      : `Written ring ${geo.ri.toFixed(1)}–${geo.end.toFixed(1)} mm (blue). Drag to move · wheel to zoom.`);
    const mm = mmPerSourcePx(geo);
    if (mm) {
      const perMm = 1 / mm, dpi = perMm * 25.4;
      const low = perMm < 4;
      $("editRes").className = low ? "warn" : "muted";
      $("editRes").textContent = `Picture resolution on the disc: ${perMm.toFixed(1)} px/mm (${Math.round(dpi)} dpi).`
        + (low ? " That is low: edges will look soft. Use a larger picture or zoom out, and check it in Full size." : "");
    } else $("editRes").textContent = "";
    const count = discs().filter((d) => d.included).length;
    $("layoutMake").textContent = `Make ${count} disc image${count === 1 ? "" : "s"}`;
    if (selected) {
      const d = discs().find((x) => x.id === selected);
      $("discPanel").classList.toggle("hidden", !d);
      if (d) { $("discTitle").textContent = `Selected disc: ${d.id}`; $("discInclude").checked = d.included; }
    } else $("discPanel").classList.add("hidden");
  }

  const schedule = () => { if (!pending) pending = requestAnimationFrame(render); };

  function applyGridUi() {
    const preset = [...document.querySelectorAll("#layoutSeg button, #hexSeg button[data-grid]")].some((b) => b.dataset.grid === st.grid);
    for (const b of document.querySelectorAll("#layoutSeg button, #hexSeg button")) {
      b.setAttribute("aria-pressed", String(b.dataset.grid ? b.dataset.grid === st.grid : !preset && st.grid.startsWith("hex-")));
    }
    if (st.grid.startsWith("hex-")) $("hexRows").value = st.grid.slice(4);
    const layout = isLayout();
    $("cutBox").classList.toggle("hidden", !parseShape(st.grid)?.hex);
    $("layoutControls").classList.toggle("hidden", !layout);
    $("singleSave").classList.toggle("hidden", layout);
    $("layoutSave").classList.toggle("hidden", !layout);
    $("singleActions").classList.toggle("hidden", layout);
    $("layoutActionsNote").classList.toggle("hidden", !layout);
    if (!parseShape(st.grid) || !layout) selected = null;
    else if (selected && !discs().some((d) => d.id === selected)) selected = null;
  }

  function syncInputs() {
    $("editRot").value = st.rot; $("editZoom").value = st.zoomLog;
    $("editX").value = +st.x.toFixed(2); $("editY").value = +st.y.toFixed(2);
    $("editMirror").checked = st.mirror; $("editInvert").checked = st.invert; $("editBg").value = st.bg;
    $("editGap").value = Math.min(80, st.gap); $("editGapNum").value = st.gap;
    $("editMarks").checked = st.marks; $("editWall").value = st.wall;
    applyGridUi();
  }

  async function load(fileName, keepLayout = true) {
    name = fileName || "";
    inverted = null;
    const layout = keepLayout ? { grid: st.grid, gap: st.gap, marks: st.marks, wall: st.wall, cut: st.cut } : {};
    st = { ...defaults(), ...layout, excluded: [] };
    syncInputs();
    $("editSaved").textContent = "";
    if (!name) { img = null; schedule(); return; }
    const next = new Image();
    await new Promise((resolve, reject) => { next.onload = resolve; next.onerror = () => reject(new Error("Could not load the picture.")); next.src = fileUrl("uploads/" + name); });
    if (name !== fileName) return;
    img = next;
    if (!$("layoutName").value) $("layoutName").value = `${name.replace(/\.[^.]+$/, "")}-wall`;
    schedule();
  }

  async function restore(layout) {
    if (!layout.image) throw new Error("This layout has no source picture recorded.");
    $("imageSelect").value = layout.image;
    const shapeKey = layout.shape || `${layout.rows}x${layout.cols}`;
    st = { ...defaults(), grid: shapeKey, gap: layout.gapMm, excluded: [] };
    await load(layout.image, true);
    st = { ...st, ...(layout.editor || {}), grid: shapeKey, gap: layout.gapMm,
           excluded: layout.discs.filter((d) => !d.included).map((d) => d.id) };
    inverted = null;
    $("layoutName").value = layout.name;
    if (layout.geometry) {
      const family = layout.geometry.family || layout.family || "dvd";
      document.querySelector(`input[name=genFamily][value=${family}]`).checked = true;
      applyFamily(family, $("genPreset"), $("genGeometry"), true);
      if (layout.presetId && presetById(layout.presetId)) $("genPreset").value = layout.presetId;
      setGeometry($("genGeometry"), layout.geometry);
      $("genGeometry").dataset.touched = "1";
      updateFamilyHint();
    }
    if (layout.tone) {
      $("genDither").value = layout.tone.dither ?? 0; $("genBright").value = layout.tone.brightness ?? 0;
      if (layout.tone.levels) $("genLevels").value = String(layout.tone.levels);
    }
    syncInputs();
    schedule();
  }

  // One square crop per disc, ±imageR around its centre, 2048 px.
  function renderCrop(d, geo) {
    const n = 2048, out = document.createElement("canvas");
    out.width = out.height = n;
    const g = out.getContext("2d");
    const s = n / (2 * geo.imageR);
    drawWorld(g, n, n, s, d.x, d.y, geo, false);
    if (isLayout() && st.marks) drawMark(g, n, n, s, d.x, d.y, d, geo);
    // A wall disc trimmed by the cut plan carries donor pieces in its trimmed-off part.
    const host = hostDonor(d.id, geo);
    if (host) drawPlacements(g, n, s, host, geo);
    return new Promise((resolve) => out.toBlob(resolve, "image/png"));
  }

  async function save() {
    if (!img) throw new Error("Upload or pick a picture first.");
    const geo = geometry();
    const blob = await renderCrop({ x: 0, y: 0 }, geo);
    const taken = new Set([...$("imageSelect").options].map((o) => o.value));
    const base = name.replace(/\.[^.]+$/, "").replace(/-edit(-\d+)?$/, "");
    let fileName = `${base}-edit.png`, k = 2;
    while (taken.has(fileName)) fileName = `${base}-edit-${k++}.png`;
    const result = await uploadBlob(`upload?kind=image&name=${encodeURIComponent(fileName)}`, blob);
    await refreshFiles();
    $("imageSelect").value = result.name;
    await load(result.name, true);
    $("editSaved").textContent = `Saved as ${result.name} and selected for generation. It is laid out for a ${geo.family.toUpperCase()} with these disc settings (picture radius ${geo.imageR.toFixed(1)} mm).`;
    toast(`Saved ${result.name}`);
  }

  async function makeLayout() {
    if (!img) throw new Error("Upload or pick a picture first.");
    if (cutActive() && !(cutResult && cutResult.key === cutKey(geometry()))) {
      throw new Error("Plan the cuts first (CNC cutting is on): trimmed wall discs carry donor pieces in their trimmed-off part.");
    }
    const layoutName = safeName($("layoutName").value || `${name.replace(/\.[^.]+$/, "")}-wall`);
    const geo = geometry(), geometryForm = readGeometry($("genGeometry"));
    const list = discs(), todo = list.filter((d) => d.included);
    if (!todo.length) throw new Error("Every disc is left out.");
    const existing = new Set((S.files?.isos || []).map((i) => i.name.replace(/\.(iso|raw)$/, "")));
    const clash = todo.filter((d) => existing.has(`${layoutName}-${d.id}`));
    if (clash.length && !confirm(`${clash.map((d) => d.id).join(", ")} already have disc images named ${layoutName}-…\nKeep those and make only the others?`)) return;
    const tone = {
      dither: Number($("genDither").value), brightness: Number($("genBright").value),
      levels: geo.family === "cd" ? Number($("genLevels").value) : 2,
    };
    const entries = [];
    let made = 0;
    for (const d of list) {
      const entry = { id: d.id, included: d.included, xMm: d.x, yMm: d.y };
      if (d.included) {
        entry.picture = `${layoutName}-${d.id}.png`;
        entry.iso = `${layoutName}-${d.id}${geo.family === "cd" ? ".raw" : ".iso"}`;
        $("editSaved").textContent = `Cropping and uploading ${d.id}…`;
        await uploadBlob(`upload?kind=image&name=${encodeURIComponent(entry.picture)}`, await renderCrop(d, geo));
        if (!clash.includes(d)) {
          await api("POST", "jobs", { type: "generate", image: entry.picture, output: `${layoutName}-${d.id}`, mode: "image",
                                      presetId: $("genPreset").value, ...geometryForm, tone, readbackPreview: false });
          made++;
        }
      }
      entries.push(entry);
    }
    const { rows, cols } = extent();
    await api("POST", "layouts", {
      name: layoutName, shape: st.grid, rows, cols, gapMm: st.gap, family: geo.family, image: name, presetId: $("genPreset").value,
      geometry: geometryForm, tone, discs: entries,
      editor: { rot: st.rot, zoomLog: st.zoomLog, x: st.x, y: st.y, mirror: st.mirror, invert: st.invert, bg: st.bg,
                marks: st.marks, wall: st.wall, cut: st.cut },
    });
    $("editSaved").textContent = `Layout ${layoutName}: ${todo.length} pictures saved, ${made} disc images queued. Progress is in the Layouts panel below.`;
    toast(`${made} disc images queued`);
    await refreshFiles();
    await Layouts.refresh(layoutName);
    refreshJobs();
  }

  function eventMm(e) {
    const rect = canvas.getBoundingClientRect();
    const k = canvas.width / rect.width;
    return [((e.clientX - rect.left) * k - view.w / 2) / view.s, ((e.clientY - rect.top) * k - view.h / 2) / view.s];
  }

  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, sx: st.x, sy: st.y, moved: false };
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag || !img) return;
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 3) drag.moved = true;
    if (!drag.moved) return;
    const rect = canvas.getBoundingClientRect(), mmPerClientPx = (canvas.width / rect.width) / view.s;
    st.x = drag.sx + (e.clientX - drag.x) * mmPerClientPx;
    st.y = drag.sy + (e.clientY - drag.y) * mmPerClientPx;
    $("editX").value = +st.x.toFixed(2); $("editY").value = +st.y.toFixed(2);
    schedule();
  });
  canvas.addEventListener("pointerup", (e) => {
    const d = drag; drag = null;
    if (!d || d.moved || !isLayout()) return;
    const [xm, ym] = eventMm(e);
    const hit = discs().find((disc) => Math.hypot(xm - disc.x, ym - disc.y) <= DISC_R);
    selected = hit ? (selected === hit.id ? null : hit.id) : null;
    schedule();
  });
  canvas.addEventListener("pointercancel", () => { drag = null; });
  canvas.addEventListener("wheel", (e) => {
    if (!img) return;
    e.preventDefault();
    st.zoomLog = Math.min(2, Math.max(-2, st.zoomLog - e.deltaY * 0.0015));
    $("editZoom").value = st.zoomLog;
    schedule();
  }, { passive: false });

  const setShape = (key) => {
    if (!parseShape(key)) { toast("Hex rows: 2 to 30 discs, up to 7 rows of 1–7, like 3-4-3."); return; }
    // Hexagonal packing is about touching discs: start from no spacing when switching to it.
    if (key.startsWith("hex-") && !st.grid.startsWith("hex-")) setGap(0);
    st.grid = key; st.excluded = [];
    applyGridUi(); schedule();
  };
  for (const b of document.querySelectorAll("#layoutSeg button, #hexSeg button[data-grid]")) b.addEventListener("click", () => setShape(b.dataset.grid));
  $("hexCustom").addEventListener("click", () => setShape(`hex-${$("hexRows").value.trim().replace(/[\s,]+/g, "-")}`));
  $("hexRows").addEventListener("keydown", (e) => { if (e.key === "Enter") $("hexCustom").click(); });
  function setGap(value) { setGapNow(value); }
  const setGapNow = (value) => { st.gap = Math.min(200, Math.max(0, Number(value) || 0)); $("editGap").value = Math.min(80, st.gap); $("editGapNum").value = st.gap; schedule(); };
  $("editGap").addEventListener("input", () => setGap($("editGap").value));
  $("editGapNum").addEventListener("input", () => setGap($("editGapNum").value));
  $("editMarks").addEventListener("change", () => { st.marks = $("editMarks").checked; schedule(); });
  $("editWall").addEventListener("change", () => { st.wall = $("editWall").value; schedule(); });
  $("discInclude").addEventListener("change", () => {
    if (!selected) return;
    st.excluded = st.excluded.filter((id) => id !== selected);
    if (!$("discInclude").checked) st.excluded.push(selected);
    schedule();
  });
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
  const reset = () => {
    const keep = { grid: st.grid, gap: st.gap, marks: st.marks, wall: st.wall, excluded: st.excluded, cut: st.cut };
    st = { ...defaults(), ...keep }; syncInputs(); schedule();
  };
  $("editReset").addEventListener("click", reset);
  $("editReset2").addEventListener("click", reset);
  $("editSave").addEventListener("click", guard(save));
  $("layoutMake").addEventListener("click", guard(async () => {
    $("layoutMake").disabled = true;
    try { await makeLayout(); } finally { $("layoutMake").disabled = false; }
  }));
  // Tone settings only show in the Tones view, so switch to it when one changes.
  for (const id of ["genLevels", "genDither", "genBright"]) $(id).addEventListener("input", () => {
    const toneRadio = document.querySelector('input[name="editView"][value="tone"]');
    if (toneRadio && !toneRadio.checked) { toneRadio.checked = true; toneRadio.dispatchEvent(new Event("change", { bubbles: true })); }
    schedule();
  });
  for (const radio of document.querySelectorAll("input[name=editView], input[name=editScale]")) radio.addEventListener("change", schedule);
  $("genGeometry").addEventListener("input", schedule);
  window.addEventListener("resize", schedule);

  // ---------------------------------------------------------------- CNC cut plan (inside the editor)
  function cutKey(geo) {
    return JSON.stringify({ grid: st.grid, gap: st.gap, centre: cutCentre(geo), tip: st.cut.tip, clear: st.cut.clear,
                            parts: st.cut.parts, ri: geo.ri, end: geo.end });
  }

  // Draw the wall picture in wall millimetres (the caller's transform maps mm to pixels).
  function drawPictureMm(g, geo) {
    g.fillStyle = st.bg;
    g.fillRect(-5000, -5000, 10000, 10000);
    const pic = source();
    if (!pic) return;
    g.save();
    g.translate(st.x, st.y);
    g.rotate((st.rot * Math.PI) / 180);
    g.scale(st.mirror ? -1 : 1, 1);
    const k = mmPerSourcePx(geo);
    g.scale(k, k);
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
    g.drawImage(pic, -(pic.naturalWidth || pic.width) / 2, -(pic.naturalHeight || pic.height) / 2);
    g.restore();
  }

  // A donor disc's picture: each piece's part of the wall picture, moved and turned to where the
  // piece sits on the donor, grown by a little bleed so a slightly off cut still shows picture.
  const hostDonor = (id, geo) => (cutActive() && cutResult && cutResult.key === cutKey(geo)
    ? cutResult.plan.donors.find((d) => d.host === id) || null : null);

  function renderDonor(donor, n, geo, outlines) {
    const out = document.createElement("canvas");
    out.width = out.height = n;
    const g = out.getContext("2d"), s = n / (2 * geo.imageR);
    if (donor.host) {
      // The wall disc's own picture, with the pieces in its trimmed-off part.
      const d = discs().find((x) => x.id === donor.host);
      drawWorld(g, n, n, s, d.x, d.y, geo, false);
      if (st.marks) drawMark(g, n, n, s, d.x, d.y, d, geo);
      drawPlacements(g, n, s, donor, geo);
    } else {
      g.fillStyle = st.bg; g.fillRect(0, 0, n, n);
      drawPlacements(g, n, s, donor, geo);
      drawMark(g, n, n, s, 0, 0, { x: 0, y: 0 }, geo);
    }
    if (outlines) {
      g.setTransform(s, 0, 0, s, n / 2, n / 2);
      g.lineWidth = 0.5; g.strokeStyle = "#ff7a00";
      for (const pl of donor.placements) {
        g.beginPath(); pl.poly.forEach(([x, y], k) => (k ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.stroke();
      }
      if (donor.host) {
        const d = discs().find((x) => x.id === donor.host), rc = cutResult.plan.rect;
        g.setLineDash([2, 1.5]); g.strokeStyle = "#00c8ff";
        g.strokeRect(rc.x0 - d.x, rc.y0 - d.y, rc.x1 - rc.x0, rc.y1 - rc.y0);
        g.setLineDash([]);
      }
      g.font = "600 5px system-ui"; g.textAlign = "center"; g.textBaseline = "middle";
      for (const pl of donor.placements) {
        const [cx, cy] = CutPlan.centroid(pl.poly);
        g.fillStyle = "#000"; g.fillText(pl.piece, cx + 0.3, cy + 0.3); g.fillStyle = "#fff"; g.fillText(pl.piece, cx, cy);
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.strokeStyle = "rgba(128,128,128,.8)"; g.lineWidth = 1;
      for (const r of [geo.ri, geo.end]) { g.beginPath(); g.arc(n / 2, n / 2, r * s, 0, 2 * Math.PI); g.stroke(); }
    }
    return out;
  }

  // Each placed piece's part of the wall picture, moved and turned to its place on this disc.
  function drawPlacements(g, n, s, donor, geo) {
    for (const pl of donor.placements) {
      g.save();
      g.setTransform(s, 0, 0, s, n / 2, n / 2);
      g.beginPath();
      offsetPoly(pl.poly, 0.6).forEach(([x, y], k) => (k ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.closePath(); g.clip();
      g.translate(pl.at[0], pl.at[1]);
      g.rotate(pl.angle);
      g.translate(-pl.wallCentroid[0], -pl.wallCentroid[1]);
      drawPictureMm(g, geo);
      g.restore();
    }
  }

  const CutUi = (() => {
    let worker = null;
    const fields = () => ({ centre: $("cutCentre"), clear: $("cutClear"), tip: $("cutTip"), parts: $("cutParts") });
    function sync(geo) {
      const on = cutActive();
      $("cutOn").checked = !!st.cut.on;
      $("cutSettings").classList.toggle("hidden", !st.cut.on);
      const f = fields();
      if (document.activeElement !== f.centre) f.centre.value = cutCentre(geo);
      if (document.activeElement !== f.clear) f.clear.value = st.cut.clear;
      if (document.activeElement !== f.tip) f.tip.value = st.cut.tip;
      f.parts.value = st.cut.parts;
      const fresh = on && cutResult && cutResult.key === cutKey(geo);
      $("cutResult").classList.toggle("hidden", !fresh);
      if (on && cutResult && !fresh && !worker) $("cutStatus").textContent = "Settings changed: plan the cuts again.";
    }
    function read() {
      const geo = geometry(), f = fields();
      const centre = Number(f.centre.value);
      st.cut = {
        ...st.cut,
        centre: Number.isFinite(centre) && Math.abs(centre - (Math.round((geo.ri + 1) * 10) / 10)) > 1e-6 ? Math.min(45, Math.max(8, centre)) : null,
        clear: Math.min(12, Math.max(0.5, Number(f.clear.value) || 4)),
        tip: Math.min(6, Math.max(0.5, Number(f.tip.value) || 1.5)),
        parts: f.parts.value,
      };
      schedule();
    }
    function run() {
      const geo = geometry();
      if (worker) worker.terminate();
      const key = cutKey(geo), all = discs();
      worker = new Worker("cutplan-worker.js");
      $("cutPlanBtn").disabled = true;
      $("cutStatus").textContent = "Planning…";
      const started = performance.now();
      worker.onmessage = (event) => {
        const m = event.data;
        if (m.progress) { $("cutStatus").textContent = `Planning: ${m.progress}…`; return; }
        worker.terminate(); worker = null; $("cutPlanBtn").disabled = false;
        if (m.error) { $("cutStatus").textContent = ""; toast(`Cut plan failed: ${m.error}`); return; }
        cutResult = { key, plan: m.plan };
        const kinds = { centre: 0, gap: 0, edge: 0 };
        for (const p of m.plan.pieces) kinds[p.kind]++;
        const wallCount = all.filter((d) => !d.outside).length;
        const extra = m.plan.donors.filter((d) => !d.host), hosts = m.plan.donors.filter((d) => d.host);
        $("cutStatus").textContent = `${m.plan.pieces.length} pieces (${kinds.centre} centre, ${kinds.gap} gap, ${kinds.edge} edge) on `
          + `${extra.length} donor disc${extra.length === 1 ? "" : "s"}`
          + (hosts.length ? ` plus the trimmed-off parts of ${hosts.map((d) => d.host).join(", ")}` : "")
          + `, for ${wallCount} wall discs; centres in ${m.plan.centreParts} parts.`
          + ` Planned in ${((performance.now() - started) / 1000).toFixed(0)} s.`;
        showDonors();
        schedule();
      };
      worker.postMessage({
        discs: all.map((d) => ({ id: d.id, row: d.row, x: d.x, y: d.y })),
        band: { inner: geo.ri + 0.3, outer: geo.end - 0.3 },
        options: { centreRadius: cutCentre(geo), tipWidth: st.cut.tip, maxTipWidth: Math.max(st.cut.tip, 4), clearance: st.cut.clear, centreParts: st.cut.parts },
      });
    }
    function showDonors() {
      const geo = geometry(), box = $("cutDonors");
      box.innerHTML = "";
      for (const donor of cutResult.plan.donors) {
        const fig = document.createElement("figure");
        const c = renderDonor(donor, 360, geo, true);
        c.className = "cutThumb";
        fig.append(c);
        const cap = document.createElement("figcaption");
        cap.textContent = `${donor.host ? `Wall disc ${donor.host} (trimmed-off part; blue: the wall edge)` : donor.id}: `
          + donor.placements.map((p) => p.piece).join(", ");
        fig.append(cap);
        box.append(fig);
      }
    }
    async function zip() {
      const geo = geometry(), plan = cutResult.plan, name = safeName($("layoutName").value || "wall");
      const wall = discs().filter((d) => !d.outside);
      const files = [
        [`${name}-assembly.svg`, assemblySvg(plan, wall, geo, name)],
        [`${name}-plan.json`, JSON.stringify({ layout: name, shape: st.grid, gapMm: st.gap, geometry: geo, ...plan }, null, 1)],
        ["README.txt", cutReadme(plan, wall, geo, name)],
      ];
      for (const donor of plan.donors.filter((d) => !d.host)) files.push([`donors/${name}-donor-${donor.id.slice(1)}-cut.svg`, donorCutSvg(donor, geo, name)]);
      for (const w of CutPlan.wallCuts(wall, plan.rect, plan.options.centreRadius)) {
        files.push([`wall/${name}-${w.id}-cut.svg`, wallCutSvg(w, geo, name, plan.donors.find((d) => d.host === w.id))]);
      }
      downloadBlob(makeZip(files), `${name}-cuts.zip`);
    }
    async function donorImages() {
      const geo = geometry(), plan = cutResult.plan, name = safeName($("layoutName").value || "wall");
      const existing = new Set((S.files?.isos || []).map((i) => i.name.replace(/\.(iso|raw)$/, "")));
      const own = plan.donors.filter((d) => !d.host);
      const clash = own.filter((d) => existing.has(`${name}-donor-${d.id.slice(1)}`));
      if (clash.length && !confirm(`${clash.map((d) => d.id).join(", ")} already have disc images named ${name}-donor-….\n`
          + "Keep those and make only the others? (To remake them, delete them in Files first.)")) return;
      if (!clash.length && !confirm(`Save ${own.length} donor disc pictures and queue their disc images (${name}-donor-1 …)?`)) return;
      const geometryForm = readGeometry($("genGeometry"));
      const tone = { dither: Number($("genDither").value), brightness: Number($("genBright").value), levels: geo.family === "cd" ? Number($("genLevels").value) : 2 };
      for (const donor of own) {
        const n = donor.id.slice(1), picture = `${name}-donor-${n}.png`;
        $("cutStatus").textContent = `Saving ${picture}…`;
        const blob = await new Promise((resolve) => renderDonor(donor, 2048, geo, false).toBlob(resolve, "image/png"));
        await uploadBlob(`upload?kind=image&name=${encodeURIComponent(picture)}`, blob);
        if (clash.includes(donor)) continue;
        await api("POST", "jobs", { type: "generate", image: picture, output: `${name}-donor-${n}`, mode: "image",
                                    presetId: $("genPreset").value, ...geometryForm, tone, readbackPreview: false });
      }
      $("cutStatus").textContent = `${own.length} donor disc images queued (${name}-donor-1 …). Burn them with the wall discs; cut files are in the .zip.`;
      await refreshFiles(); refreshJobs();
    }
    function wire() {
      $("cutOn").addEventListener("change", () => {
        st.cut = { ...st.cut, on: $("cutOn").checked };
        if (st.cut.on && !st.marks) { st.marks = true; $("editMarks").checked = true; toast("Alignment marks turned on: the router needs them to line up each disc."); }
        schedule();
      });
      for (const el of Object.values(fields())) el.addEventListener("change", read);
      $("cutPlanBtn").addEventListener("click", run);
      $("cutZip").addEventListener("click", guard(zip));
      $("cutDonorImages").addEventListener("click", guard(donorImages));
    }
    return { sync, wire };
  })();
  CutUi.wire();

  return { load: (n) => load(n, true), restore, refresh: schedule, discs, state: () => st, shapeLabel, geometry,
           cut: { result: () => cutResult, renderDonor, drawPictureMm } };
})();

// ------------------------------------------------------------------ cut files (SVG, zip)
// Outline grown (d > 0) or shrunk along each vertex's averaged edge normal; pieces are listed
// with positive area (y down), so (dy, -dx) points outward.
function offsetPoly(poly, d) {
  const n = poly.length;
  return poly.map((p, i) => {
    const a = poly[(i + n - 1) % n], b = poly[(i + 1) % n];
    const e1 = [p[0] - a[0], p[1] - a[1]], e2 = [b[0] - p[0], b[1] - p[1]];
    const l1 = Math.hypot(...e1) || 1, l2 = Math.hypot(...e2) || 1;
    let nx = e1[1] / l1 + e2[1] / l2, ny = -e1[0] / l1 - e2[0] / l2;
    const l = Math.hypot(nx, ny) || 1;
    nx /= l; ny /= l;
    const k = Math.min(3, 1 / Math.max(0.35, (nx * e2[1] - ny * e2[0]) / l2 || 1));   // keep the edge offset ≈ d at corners
    return [p[0] + nx * d * k, p[1] + ny * d * k];
  });
}
const svgPath = (poly) => "M" + poly.map(([x, y]) => `${x.toFixed(3)} ${y.toFixed(3)}`).join(" L") + " Z";
const svgEsc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// Common frame for one disc on the router: 120 mm square, origin at the disc centre, y down,
// 12 o'clock (the burned alignment mark) at the top. Layers: reference (do not cut), cut, labels.
function discSvg(title, geo, cutBody, labels, notes) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="124mm" height="124mm" viewBox="-62 -62 124 124">
  <title>${svgEsc(title)}</title>
  <desc>${svgEsc(notes)}</desc>
  <g id="reference" fill="none" stroke="#9a9a9a" stroke-width="0.2">
    <circle r="60"/><circle r="7.5"/>
    <circle r="${geo.ri.toFixed(2)}" stroke-dasharray="1 1"/><circle r="${geo.end.toFixed(2)}" stroke-dasharray="1 1"/>
    <path d="M0 -61.5 L0 -54" stroke="#000" stroke-width="0.35"/>
    <text x="1" y="-56" font-size="2.6" fill="#000" stroke="none">12 o'clock: line up with the burned mark</text>
  </g>
  <g id="cut" fill="none" stroke="#ff0000" stroke-width="0.1">
${cutBody}
  </g>
  <g id="labels" font-family="sans-serif" font-size="3.2" text-anchor="middle" dominant-baseline="central" fill="#0050ff">
${labels}
  </g>
</svg>
`;
}

function donorCutSvg(donor, geo, name) {
  const body = donor.placements.map((pl) => `    <path id="${pl.piece}" d="${svgPath(pl.poly)}"/>`).join("\n");
  const labels = donor.placements.map((pl) => {
    const [x, y] = CutPlan.centroid(pl.poly);
    return `    <text x="${x.toFixed(2)}" y="${y.toFixed(2)}">${pl.piece}</text>`;
  }).join("\n");
  return discSvg(`${name} donor ${donor.id}: cut out the pieces`, geo, body, labels,
    `Cut along the red outlines (tool outside the line). Pieces: ${donor.placements.map((p) => p.piece).join(", ")}.`);
}

function wallCutSvg(w, geo, name, host) {
  const body = [`    <circle id="centre" r="${w.centreRadius.toFixed(3)}"/>`,
    ...w.trims.map(({ line: [[x0, y0], [x1, y1]] }, k) => `    <path id="trim${k + 1}" d="M${x0.toFixed(3)} ${y0.toFixed(3)} L${x1.toFixed(3)} ${y1.toFixed(3)}"/>`),
    ...(host ? host.placements.map((pl) => `    <path id="${pl.piece}" d="${svgPath(pl.poly)}"/>`) : [])].join("\n");
  const pieceLabels = host ? host.placements.map((pl) => {
    const [x, y] = CutPlan.centroid(pl.poly);
    return `    <text x="${x.toFixed(2)}" y="${y.toFixed(2)}">${pl.piece}</text>`;
  }).join("\n") : "";
  // Mark which side of each trim stays on the wall.
  const keepLabels = w.trims.map(({ line: [[x0, y0], [x1, y1]], keep }) => {
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    return `    <text x="${(mx + keep[0] * 8).toFixed(2)}" y="${(my + keep[1] * 8).toFixed(2)}">KEEP</text>
    <text x="${(mx - keep[0] * 8).toFixed(2)}" y="${(my - keep[1] * 8).toFixed(2)}" fill="#999">waste</text>`;
  }).join("\n");
  return discSvg(`${name} wall disc ${w.id}: centre cut-out${w.trims.length ? " and trim" : ""}`, geo, body,
    `    <text x="0" y="${-(w.centreRadius + 4).toFixed(2)}">${w.id}</text>${keepLabels ? "\n" + keepLabels : ""}${pieceLabels ? "\n" + pieceLabels : ""}`,
    `Cut the centre circle (tool inside the line)${w.trims.length ? " and the straight trim line(s), tool on the waste side; keep the side marked KEEP" : ""}.`
    + (host ? ` The trimmed-off part also holds pieces ${host.placements.map((p) => p.piece).join(", ")}: cut them out (tool outside the line) before the trim.` : ""));
}

function assemblySvg(plan, wall, geo, name) {
  const rc = plan.rect, pad = 10, W = rc.x1 - rc.x0 + 2 * pad, H = rc.y1 - rc.y0 + 2 * pad + 12;
  const where = new Map();
  for (const d of plan.donors) for (const pl of d.placements) where.set(pl.piece, d.id);
  const colour = { centre: "#f1d9a7", gap: "#f2b8b8", edge: "#b9d3f0" };
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W.toFixed(1)}mm" height="${H.toFixed(1)}mm" viewBox="${(rc.x0 - pad).toFixed(2)} ${(rc.y0 - pad).toFixed(2)} ${W.toFixed(2)} ${H.toFixed(2)}">
  <title>${svgEsc(name)} assembly map, 1:1 (wall ${(rc.x1 - rc.x0).toFixed(0)} × ${(rc.y1 - rc.y0).toFixed(0)} mm)</title>
  <defs><clipPath id="wall"><rect x="${rc.x0}" y="${rc.y0}" width="${rc.x1 - rc.x0}" height="${rc.y1 - rc.y0}"/></clipPath></defs>
  <g clip-path="url(#wall)" fill="none" stroke="#555" stroke-width="0.3">
${wall.map((d) => `    <circle cx="${d.x.toFixed(2)}" cy="${d.y.toFixed(2)}" r="60"/>`).join("\n")}
  </g>
  <g stroke="#333" stroke-width="0.2">
${plan.pieces.map((p) => `    <path d="${svgPath(p.poly)}" fill="${colour[p.kind]}"/>`).join("\n")}
  </g>
  <rect x="${rc.x0}" y="${rc.y0}" width="${rc.x1 - rc.x0}" height="${rc.y1 - rc.y0}" fill="none" stroke="#000" stroke-width="0.6"/>
  <g font-family="sans-serif" text-anchor="middle" dominant-baseline="central">
${wall.map((d) => `    <text x="${d.x.toFixed(2)}" y="${(d.y + 38).toFixed(2)}" font-size="7" fill="#555">${d.id}</text>
    <path d="M${d.x.toFixed(2)} ${(d.y - 54).toFixed(2)} l-2.5 -4 h5 z" fill="#555"/>`).join("\n")}
${plan.pieces.map((p) => { const [x, y] = CutPlan.centroid(p.poly); return `    <text x="${x.toFixed(2)}" y="${y.toFixed(2)}" font-size="3">${p.id}<tspan x="${x.toFixed(2)}" dy="3.2" font-size="2.2">${where.get(p.id)}</tspan></text>`; }).join("\n")}
  </g>
  <text x="${rc.x0}" y="${(rc.y1 + 8).toFixed(2)}" font-family="sans-serif" font-size="4">${svgEsc(name)}: piece number above, donor disc below; disc marks point to 12 o'clock. Print at 100%.</text>
</svg>
`;
}

function cutReadme(plan, wall, geo, name) {
  const rc = plan.rect;
  return [
    `${name}: CNC cut plan`,
    ``,
    `Finished wall: ${(rc.x1 - rc.x0).toFixed(1)} x ${(rc.y1 - rc.y0).toFixed(1)} mm. Wall discs: ${wall.map((d) => d.id).join(", ")}.`,
    `Donor discs: ${plan.donors.length} (${name}-donor-1 ...). Pieces: ${plan.pieces.length}; centres in ${plan.centreParts} parts.`,
    `Settings: centre cut-out radius ${plan.options.centreRadius} mm, ${plan.options.clearance} mm between pieces, points cut off at ${plan.options.tipWidth} mm (up to ${plan.options.maxTipWidth} mm where that keeps a piece whole).`,
    ``,
    `Files`,
    `  ${name}-assembly.svg   1:1 map of the wall: every piece with its number and donor disc.`,
    `  donors/*-cut.svg       one per donor disc: piece outlines to cut (layer "cut"), numbers (layer "labels").`,
    `  wall/*-cut.svg         one per wall disc: the centre circle and any straight trim to the wall's edge.`,
    `  ${name}-plan.json      everything above as data.`,
    ``,
    `Every cut file is drawn for one disc on the tray: 120 mm across, origin at the disc's centre, y down,`,
    `with 12 o'clock at the top. Units are millimetres. The "reference" layer (outline, hole, written ring,`,
    `12 o'clock line) is for lining up only; cut the "cut" layer only.`,
    ``,
    `Cutting`,
    `  1. Tape the disc to the tray picture side (shiny side) up, centred on the tray's marks.`,
    `  2. Turn it until the burned alignment mark (the small wedge at the edge) points at the tray's 12 o'clock mark.`,
    `  3. Donor pieces: cut along the outlines with the tool OUTSIDE the line (the outline is the piece).`,
    `     Wall discs: cut the centre circle with the tool INSIDE the line; trims with the tool on the waste side (keep the side marked KEEP).`,
    `  4. Number the pieces on the back as they come off (see the labels layer).`,
    ``,
    `Before relying on this: do test cuts on each kind of disc (DVD-R, DVD+R, CD-R) and check the edges and the`,
    `position of the cut. Donor pictures have ~0.6 mm of extra picture around each piece to hide small errors.`,
  ].join("\r\n");
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// Minimal .zip writer (stored, no compression) for text files.
function makeZip(files) {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  const crc32 = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const enc = new TextEncoder(), parts = [], central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const [name, text] of files) {
    const nameBytes = enc.encode(name), data = enc.encode(text), crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true); local.setUint16(10, dosTime, true); local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true); local.setUint16(28, 0, true);
    parts.push(local, nameBytes, data);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true); dir.setUint16(4, 20, true); dir.setUint16(6, 20, true); dir.setUint16(8, 0x0800, true);
    dir.setUint16(10, 0, true); dir.setUint16(12, dosTime, true); dir.setUint16(14, dosDate, true);
    dir.setUint32(16, crc, true); dir.setUint32(20, data.length, true); dir.setUint32(24, data.length, true);
    dir.setUint16(28, nameBytes.length, true); dir.setUint32(42, offset, true);
    central.push(dir, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const size = central.reduce((a, p) => a + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}

// ------------------------------------------------------------------ layout output panel
const Layouts = (() => {
  let list = [], burns = [];

  const current = () => list.find((l) => l.name === $("layoutPick").value) || null;

  function discStatus(layout, disc) {
    if (!disc.included) return { cls: "off", text: "Left out" };
    const path = `isos/${disc.iso}`;
    const burned = burns.filter((b) => b.iso === path && !b.dryRun).length;
    const job = S.jobs.find((j) => j.kind === "generate" && j.meta?.output === disc.iso && ["queued", "running"].includes(j.status));
    const ready = (S.files?.isos || []).some((i) => i.path === path);
    if (burned) return { cls: "burned", text: burned > 1 ? `Burned ×${burned}` : "Burned", ready, burned };
    if (job) return { cls: "busy", text: job.status === "running" ? `Generating${job.progress != null ? ` · ${job.progress.toFixed(0)}%` : ""}` : "Queued" };
    if (ready) return { cls: "ready", text: "Ready to burn", ready };
    const failed = S.jobs.find((j) => j.kind === "generate" && j.meta?.output === disc.iso && j.status === "failed");
    return failed ? { cls: "todo", text: "Generation failed" } : { cls: "todo", text: "Not generated" };
  }

  function render() {
    $("layoutOut").classList.toggle("hidden", !list.length);
    const layout = current();
    if (!layout) return;
    const rows = layout.discs.map((d) => ({ d, s: discStatus(layout, d) }));
    const included = rows.filter((r) => r.d.included);
    const ready = included.filter((r) => r.s.ready).length, burned = included.filter((r) => r.s.burned).length;
    $("layoutMeta").textContent = `${Editor.shapeLabel(layout.shape || `${layout.rows}x${layout.cols}`)} · ${layout.gapMm} mm spacing · ${(layout.family || "dvd").toUpperCase()} · ${ready} of ${included.length} images made · ${burned} burned`;
    $("layoutBar").style.width = `${included.length ? (100 * ready) / included.length : 0}%`;
    $("layoutTable").innerHTML = `<tr><th>Disc</th><th>Crop</th><th>Image</th><th>Status</th><th></th></tr>` + rows.map(({ d, s }) => `
      <tr><td><b>${esc(d.id)}</b></td>
        <td>${d.picture ? `<img alt="" src="${fileUrl("uploads/" + d.picture)}">` : ""}</td>
        <td>${esc(d.iso || "—")}</td>
        <td><span class="chip ${s.cls}">${esc(s.text)}</span></td>
        <td>${s.ready ? `<button class="ghost" data-burn="isos/${esc(d.iso)}">Burn…</button>` : ""}</td></tr>`).join("");
    const colors = { burned: ["#e3f3e8", "#1f6a35"], ready: ["#d7e3ff", "#1a3fa0"], busy: ["#ffe6c2", "#8a4b00"], todo: ["#55585e", "#e8e8e6"], off: ["#3a3c41", "#8a8d93"] };
    // Map of the wall, drawn from the saved disc centres so any shape works.
    const xs = layout.discs.map((d) => d.xMm), ys = layout.discs.map((d) => d.yMm);
    const x0 = Math.min(...xs) - 62, y0 = Math.min(...ys) - 62;
    const vw = Math.max(...xs) - Math.min(...xs) + 124, vh = Math.max(...ys) - Math.min(...ys) + 124;
    $("layoutMap").innerHTML = `<svg viewBox="${x0} ${y0} ${vw} ${vh}" role="img" aria-label="Layout map">${rows.map(({ d, s }) => `
      <circle cx="${d.xMm}" cy="${d.yMm}" r="58" fill="${colors[s.cls][0]}"/>
      <text x="${d.xMm}" y="${d.yMm}" fill="${colors[s.cls][1]}" font-size="34" font-weight="650" text-anchor="middle" dominant-baseline="central">${esc(d.id)}</text>`).join("")}</svg>`;
    const next = rows.find((r) => r.d.included && r.s.ready && !r.s.burned);
    $("layoutBurnNext").disabled = !next;
    $("layoutBurnNext").textContent = next ? `Burn next disc: ${next.d.id}` : "Burn next disc";
    $("layoutBurnNext").dataset.iso = next ? `isos/${next.d.iso}` : "";
  }

  async function refresh(select) {
    [list, burns] = await Promise.all([api("GET", "layouts"), api("GET", "burns")]);
    const pick = $("layoutPick"), keep = select || pick.value;
    pick.innerHTML = list.map((l) => option(l.name, l.name, l.name === keep)).join("");
    render();
  }

  // 1:1 mounting template: disc outlines, centres, hubs, positions, alignment arrows,
  // spacing, and a 100 mm bar to check the print scale.
  function template() {
    const layout = current();
    if (!layout) return;
    const xs = layout.discs.map((d) => d.xMm), ys = layout.discs.map((d) => d.yMm);
    const m = 15, w = Math.max(...xs) - Math.min(...xs) + 120, h = Math.max(...ys) - Math.min(...ys) + 120;
    const W = w + 2 * m, H = h + 2 * m + 20;
    const cx = (d) => m + 60 + d.xMm - Math.min(...xs), cy = (d) => m + 60 + d.yMm - Math.min(...ys);
    const label = Editor.shapeLabel(layout.shape || `${layout.rows}x${layout.cols}`);
    const parts = layout.discs.map((d) => `
  <g>
    <circle cx="${cx(d)}" cy="${cy(d)}" r="60" fill="none" stroke="#000" stroke-width="0.3"/>
    <circle cx="${cx(d)}" cy="${cy(d)}" r="7.5" fill="none" stroke="#000" stroke-width="0.25"/>
    <path d="M${cx(d) - 4} ${cy(d)} h8 M${cx(d)} ${cy(d) - 4} v8" stroke="#000" stroke-width="0.25"/>
    <path d="M${cx(d)} ${cy(d) - 52} l-3 6 h6 z" fill="#000"/>
    <text x="${cx(d)}" y="${cy(d) + 22}" font-size="8" text-anchor="middle" font-family="sans-serif">${d.id}${d.included ? "" : " (left out)"}</text>
  </g>`).join("");
    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">
  <title>${esc(layout.name)} mounting template, ${esc(label)}, ${layout.gapMm} mm spacing, 1:1</title>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="#999" stroke-width="0.2"/>${parts}
  <g font-family="sans-serif" font-size="5">
    <path d="M${m} ${H - 12} h100 M${m} ${H - 15} v6 M${m + 100} ${H - 15} v6" stroke="#000" stroke-width="0.3"/>
    <text x="${m + 50}" y="${H - 14}" text-anchor="middle">100 mm: measure this to check the print is at 100%</text>
    <text x="${W - m}" y="${H - 9}" text-anchor="end">${esc(layout.name)} · ${esc(label)} · gap ${layout.gapMm} mm · arrows point to 12 o'clock</text>
  </g>
</svg>`;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const a = document.createElement("a");
    a.href = url; a.download = `${layout.name}-mounting-template.svg`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  $("layoutPick").addEventListener("change", render);
  $("layoutTemplate").addEventListener("click", template);
  $("layoutBurnNext").addEventListener("click", async () => {
    const iso = $("layoutBurnNext").dataset.iso;
    if (!iso) return;
    await refreshFiles();
    $("burnIso").value = iso;
    showTab("burn");
    toast("Selected on the Burn tab. Insert a blank disc, check it, then Burn.");
  });
  $("layoutOpen").addEventListener("click", guard(async () => {
    const layout = current();
    if (layout) { await Editor.restore(layout); $("imageFile").scrollIntoView({ behavior: "smooth", block: "center" }); }
  }));
  $("layoutDelete").addEventListener("click", guard(async () => {
    const layout = current();
    if (!layout || !confirm(`Forget layout ${layout.name}? Its pictures and disc images stay in Files.`)) return;
    await api("DELETE", `layouts/${encodeURIComponent(layout.name)}`);
    await refresh();
  }));

  return { refresh, render };
})();

// ------------------------------------------------------------------ ring artwork helpers (text and QR rings)
function downloadSvg(svg, baseName) {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  const a = document.createElement("a");
  a.href = url; a.download = `${safeName(baseName)}.svg`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// Rasterise at 2048 px, save as an uploaded picture and open it in the Generate tab's editor.
async function svgAsDiscPicture(svg, baseName) {
  const name = safeName(baseName);
  const blob = await rasterizeSvg(new File([svg], `${name}.svg`, { type: "image/svg+xml" }));
  const result = await uploadBlob(`upload?kind=image&name=${encodeURIComponent(name + ".png")}`, blob);
  await refreshFiles();
  $("imageSelect").value = result.name;
  if (!$("genOutput").value) $("genOutput").value = result.name.replace(/\.[^.]+$/, "");
  showTab("generate");
  await Editor.load(result.name);
  toast(`Saved ${result.name}. In the editor keep zoom at 100% and the layout on Single so the ring stays where you set it.`);
}

// ------------------------------------------------------------------ text ring
// Text set on circles around the hub. Each line is a ring; the SVG is sized like an editor
// picture (±imageR mm around the disc centre), so it can go straight to the Generate tab.
const TextRing = (() => {
  const FONTS = [
    ["Sans-serif (device default)", "sans-serif"], ["Serif (device default)", "serif"], ["Monospace (device default)", "monospace"],
    ["Arial", "Arial"], ["Helvetica", "Helvetica"], ["Helvetica Neue", "Helvetica Neue"], ["Verdana", "Verdana"],
    ["Trebuchet MS", "Trebuchet MS"], ["Gill Sans", "Gill Sans"], ["Futura", "Futura"], ["Avenir", "Avenir"],
    ["Optima", "Optima"], ["Georgia", "Georgia"], ["Times New Roman", "Times New Roman"], ["Palatino", "Palatino"],
    ["Garamond", "Garamond"], ["Baskerville", "Baskerville"], ["Didot", "Didot"], ["Courier New", "Courier New"],
    ["Impact", "Impact"], ["Copperplate", "Copperplate"], ["Rockwell", "Rockwell"], ["Brush Script MT", "Brush Script MT"],
    ["Comic Sans MS", "Comic Sans MS"], ["Papyrus", "Papyrus"], ["DejaVu Sans", "DejaVu Sans"], ["DejaVu Serif", "DejaVu Serif"],
    ["Liberation Sans", "Liberation Sans"], ["Liberation Serif", "Liberation Serif"], ["Noto Sans", "Noto Sans"],
    ["Noto Serif", "Noto Serif"], ["Ubuntu", "Ubuntu"], ["Roboto", "Roboto"],
  ];
  const added = new Map();   // family -> { dataUrl, format }
  const DISC_R = 60, HOLE_R = 7.5;

  // Each text block has its own settings; the controls edit the selected one.
  // size is the slider position: letter height = 2 × 20^size mm (2–40 mm).
  const blocks = [
    { text: "DISC IMAGE STUDIO", font: "sans-serif", weight: "700", italic: false, size: 0.50, radius: 46,
      angle: 0, spacing: 0.08, line: 1.15, full: false, orient: "out" },
    { text: "made on a Raspberry Pi", font: "sans-serif", weight: "400", italic: false, size: 0.27, radius: 46,
      angle: 0, spacing: 0.05, line: 1.15, full: false, orient: "in" },
  ];
  let sel = 0;
  const cur = () => blocks[sel];
  const blockLabel = (b, i) => {
    const words = b.text.trim().split(/\s+/).slice(0, 3).join(" ");
    return `${i + 1}. ${words.length > 18 ? words.slice(0, 17) + "…" : words || "(empty)"}`;
  };
  // Load the selected block into the controls, and read them back.
  function loadControls() {
    const b = cur();
    $("trText").value = b.text; $("trFont").value = b.font; $("trWeight").value = b.weight; $("trItalic").checked = b.italic;
    $("trSize").value = b.size; $("trRadius").value = b.radius; $("trAngle").value = b.angle;
    $("trSpacing").value = b.spacing; $("trLine").value = b.line; $("trFull").checked = b.full;
  }
  function readControls() {
    Object.assign(cur(), {
      text: $("trText").value, font: $("trFont").value, weight: $("trWeight").value, italic: $("trItalic").checked,
      size: Number($("trSize").value), radius: Number($("trRadius").value), angle: Number($("trAngle").value),
      spacing: Number($("trSpacing").value), line: Number($("trLine").value), full: $("trFull").checked,
    });
  }
  function renderBlocks() {
    $("trBlocks").innerHTML = blocks.map((b, i) =>
      `<button data-block="${i}" aria-pressed="${i === sel}">${esc(blockLabel(b, i))}</button>`).join("");
    for (const btn of $("trBlocks").querySelectorAll("button")) btn.addEventListener("click", () => {
      sel = Number(btn.dataset.block); loadControls(); renderBlocks(); render();
    });
    $("trRemoveBlock").disabled = blocks.length < 2;
  }

  // A named font is on this device if text in it measures differently from both fallbacks.
  function installed(family) {
    if (["sans-serif", "serif", "monospace"].includes(family)) return true;
    const ctx = document.createElement("canvas").getContext("2d"), sample = "mmmmmmmmmmlli WQ@#0123";
    return ["monospace", "serif"].some((base) => {
      ctx.font = `72px ${base}`; const a = ctx.measureText(sample).width;
      ctx.font = `72px "${family}", ${base}`; return Math.abs(ctx.measureText(sample).width - a) > 0.5;
    });
  }

  function fillFonts(select) {
    const keep = $("trFont").value;
    const options = [...added.keys()].map((f) => `<option value="${esc(f)}">${esc(f)} (added)</option>`)
      + FONTS.filter(([, f]) => installed(f)).map(([label, f]) => `<option value="${esc(f)}">${esc(label)}</option>`).join("");
    $("trFont").innerHTML = options;
    if (select) $("trFont").value = select; else if (keep) $("trFont").value = keep;
  }

  const sizeMm = (b = cur()) => 2 * Math.pow(20, Number(b.size));   // 2–40 mm, log scale
  const fontCss = (f) => (["sans-serif", "serif", "monospace"].includes(f) ? f : `'${f.replace(/'/g, "")}', sans-serif`);

  function geometry() {
    try { return Editor.geometry(); } catch { return { family: "dvd", ri: 24, end: 58, imageR: 58 }; }
  }

  // Ring path for one line. "out": clockwise from the bottom, so the middle (50%) is at the top
  // and letters stand with their tops toward the rim. "in": anticlockwise from the top, middle at
  // the bottom, tops toward the centre. Either reads left to right at its middle.
  function ringPath(r, orient) {
    return orient === "out"
      ? `M 0 ${r} A ${r} ${r} 0 1 1 0 ${-r} A ${r} ${r} 0 1 1 0 ${r}`
      : `M 0 ${-r} A ${r} ${r} 0 1 0 0 ${r} A ${r} ${r} 0 1 0 0 ${-r}`;
  }

  function lines(b) {
    const size = sizeMm(b), lineH = size * Number(b.line), center = Number(b.radius);
    const text = b.text.split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
    // Later lines sit "below" earlier ones as you read: inward for tops-to-rim, outward for tops-to-centre.
    const down = b.orient === "out" ? -1 : 1;
    return text.map((t, i) => ({ text: t, r: center + down * (i - (text.length - 1) / 2) * lineH }));
  }

  function blockSvg(b, idPrefix) {
    const size = sizeMm(b), ink = $("trInvert").checked ? "#fff" : "#000";
    const parts = lines(b).filter((l) => l.r > 0.5).map((l, i) => {
      const id = `${idPrefix}${i}`, length = 2 * Math.PI * l.r;
      return `<path id="${id}" d="${ringPath(l.r, b.orient)}" fill="none"/>
    <text font-family="${esc(fontCss(b.font))}" font-size="${size.toFixed(3)}" font-weight="${b.weight}"
          font-style="${b.italic ? "italic" : "normal"}" letter-spacing="${(b.spacing * size).toFixed(3)}" fill="${ink}"
          dominant-baseline="central"><textPath href="#${id}" startOffset="50%" text-anchor="middle"${b.full
            ? ` textLength="${(length * 0.985).toFixed(3)}" lengthAdjust="spacing"` : ""}>${esc(l.text)}</textPath></text>`;
    });
    return `<g transform="rotate(${Number(b.angle)})">${parts.join("\n    ")}</g>`;
  }
  const svgBody = (idPrefix) => blocks.map((b, i) => blockSvg(b, `${idPrefix}${i}-`)).join("\n  ");

  function fontStyle() {
    const used = [...new Set(blocks.map((b) => b.font))].filter((f) => added.has(f));
    return used.length ? `<defs><style>${used.map((f) => `@font-face { font-family: '${f}'; src: url(${added.get(f).dataUrl}) format('${added.get(f).format}'); }`).join(" ")}</style></defs>` : "";
  }

  function exportSvg() {
    const R = geometry().imageR, bg = $("trInvert").checked ? "#000" : "#fff";
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${(2 * R).toFixed(3)}mm" height="${(2 * R).toFixed(3)}mm" viewBox="${-R} ${-R} ${2 * R} ${2 * R}">
  <title>${esc(blocks.map((b) => b.text).join(" / ").replace(/\s+/g, " ").trim())}: text ring for a ${geometry().family.toUpperCase()} (picture radius ${R.toFixed(2)} mm)</title>
  ${fontStyle()}
  <rect x="${-R}" y="${-R}" width="${2 * R}" height="${2 * R}" fill="${bg}"/>
  ${svgBody("ring")}
</svg>`;
  }

  function render() {
    const geo = geometry(), R = geo.imageR, bg = $("trInvert").checked ? "#000" : "#fff";
    const guides = $("trGuides").checked;
    const size = sizeMm();
    for (const b of $("trOrient").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.orient === cur().orient));
    $("trSizeVal").textContent = `${size.toFixed(1)} mm`;
    $("trRadiusVal").textContent = `${Number($("trRadius").value).toFixed(1)} mm`;
    $("trAngleVal").textContent = `${$("trAngle").value}°`;
    $("trSpacingVal").textContent = $("trFull").checked ? "set by the full circle" : `${Number($("trSpacing").value).toFixed(2)} em`;
    $("trLineVal").textContent = `${Number($("trLine").value).toFixed(2)}×`;
    const svg = $("trPreview");
    svg.innerHTML = `${fontStyle()}
      <circle r="${DISC_R}" fill="${guides ? "#c9ccd1" : bg}"/>
      <clipPath id="trClip"><circle r="${DISC_R}"/></clipPath>
      <g clip-path="url(#trClip)"><rect x="${-R}" y="${-R}" width="${2 * R}" height="${2 * R}" fill="${bg}"/>${svgBody("trp")}</g>
      ${guides ? `<g fill="none" stroke-width="0.35">
        <circle r="${geo.ri}" stroke="#00a3c4" stroke-dasharray="1.5 1"/><circle r="${geo.end}" stroke="#00a3c4" stroke-dasharray="1.5 1"/>
        <circle r="${DISC_R}" stroke="#888"/></g>
        <circle r="${HOLE_R}" fill="#2a2c31"/>` : `<circle r="${HOLE_R}" fill="#2a2c31"/>`}`;
    // Fit checks against the written ring and the circumference.
    const notes = [];
    const texts = svg.querySelectorAll("textPath");
    let k = 0;
    const spans = [];
    blocks.forEach((b, bi) => {
      const sz = sizeMm(b), ls = lines(b).filter((l) => l.r > 0.5), name = blocks.length > 1 ? `text ${bi + 1} ` : "";
      ls.forEach((l, i) => {
        const inner = l.r - sz / 2, outer = l.r + sz / 2, line = ls.length > 1 ? `line ${i + 1}` : "";
        const who = (name + line).trim() || "the text";
        if (inner < geo.ri || outer > geo.end) notes.push(`${who} reaches ${Math.max(0, inner).toFixed(1)}–${outer.toFixed(1)} mm, outside the written ring`);
        const used = texts[k]?.getComputedTextLength?.() || 0, room = 2 * Math.PI * Math.max(l.r, 0.01);
        if (!b.full && used > room * 0.99) notes.push(`${who} is longer than its circle and overlaps itself`);
        // Angular span (degrees, measured on the screen) for overlap checks between texts.
        const half = Math.min(180, ((b.full ? room : used) / room) * 180);
        const middle = (b.orient === "out" ? 0 : 180) + Number(b.angle);
        spans.push({ who, inner, outer, a0: middle - half, a1: middle + half });
        k++;
      });
    });
    // Texts on the same rings must not run into each other.
    const wrap = (a) => ((a % 360) + 360) % 360;
    for (let i = 0; i < spans.length; i++) for (let j = i + 1; j < spans.length; j++) {
      const p = spans[i], q = spans[j];
      if (p.outer <= q.inner || q.outer <= p.inner) continue;
      const gap = Math.abs(((wrap((p.a0 + p.a1) / 2 - (q.a0 + q.a1) / 2) + 180) % 360) - 180);
      if (gap < (p.a1 - p.a0) / 2 + (q.a1 - q.a0) / 2) notes.push(`${p.who} and ${q.who} overlap`);
    }
    $("trInfo").innerHTML = `Written ring ${geo.ri.toFixed(1)}–${geo.end.toFixed(1)} mm from the centre (dashed blue). `
      + (notes.length ? `<span class="warn">Check: ${esc(notes.join("; "))}.</span>` : "All text fits inside the written ring.");
  }

  async function addFont(file) {
    if (!file) return;
    const buffer = await file.arrayBuffer();
    const family = `Added ${file.name.replace(/\.[^.]+$/, "").replace(/[^\w -]/g, "")}`.slice(0, 60);
    const face = new FontFace(family, buffer);
    await face.load();
    document.fonts.add(face);
    const ext = file.name.split(".").pop().toLowerCase();
    const format = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" }[ext] || "truetype";
    const mime = { truetype: "font/ttf", opentype: "font/otf", woff: "font/woff", woff2: "font/woff2" }[format];
    let binary = ""; const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    added.set(family, { dataUrl: `data:${mime};base64,${btoa(binary)}`, format });
    fillFonts(family);
    readControls();
    render();
    toast(`Added font ${family}`);
  }

  const download = () => downloadSvg(exportSvg(), $("trName").value || "text-ring");
  const useAsPicture = () => svgAsDiscPicture(exportSvg(), $("trName").value || "text-ring");

  function wire() {
    fillFonts();
    loadControls(); renderBlocks();
    for (const id of ["trText", "trFont", "trWeight", "trItalic", "trSize", "trRadius", "trAngle", "trSpacing", "trLine", "trFull"])
      $(id).addEventListener("input", () => { readControls(); if (id === "trText") renderBlocks(); render(); });
    for (const id of ["trInvert", "trGuides"]) $(id).addEventListener("input", render);
    for (const b of $("trOrient").querySelectorAll("button")) b.addEventListener("click", () => { cur().orient = b.dataset.orient; render(); });
    $("trAddBlock").addEventListener("click", () => {
      // A new text starts as a copy of the selected one's style, on the opposite side.
      const b = cur();
      blocks.push({ ...b, text: "New text", orient: b.orient === "out" ? "in" : "out", radius: Math.max(30, b.radius - 8) });
      sel = blocks.length - 1; loadControls(); renderBlocks(); render();
    });
    $("trRemoveBlock").addEventListener("click", () => {
      if (blocks.length < 2) return;
      blocks.splice(sel, 1); sel = Math.max(0, sel - 1); loadControls(); renderBlocks(); render();
    });
    $("trFontFile").addEventListener("change", guard(() => addFont($("trFontFile").files[0])));
    $("trDownload").addEventListener("click", guard(download));
    $("trUse").addEventListener("click", guard(useAsPicture));
    document.fonts?.ready?.then(() => render());
  }
  return { wire, render };
})();

// ------------------------------------------------------------------ QR ring
// Square QR codes spaced evenly around the hub. Codes come from the built-in generator (qr.js)
// or from uploaded pictures. With several codes they alternate; "copies" repeats the set.
const QrRing = (() => {
  const DISC_R = 60, HOLE_R = 7.5;
  const codes = [];          // { kind: "gen", label, payload, level, version, modules } | { kind: "img", label, dataUrl }
  let orient = "out", draft = null;

  const val = (id) => $(id).value;
  const wifiEscape = (t) => t.replace(/([\;,:"])/g, "\\$1");
  function payload() {
    switch (val("qrType")) {
      case "url": {
        const v = val("qrUrl").trim();
        if (!v) throw new Error("Enter a web address.");
        return /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`;
      }
      case "text":
        if (!val("qrText")) throw new Error("Enter some text.");
        return val("qrText");
      case "email": {
        const to = val("qrEmail").trim();
        if (!to) throw new Error("Enter an email address.");
        const q = [["subject", val("qrEmailSubject")], ["body", val("qrEmailBody")]].filter(([, v]) => v)
          .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
        return `mailto:${to}${q ? `?${q}` : ""}`;
      }
      case "vcard": return vcard();
      case "sms": {
        const n = val("qrSmsNumber").replace(/[^\d+*#]/g, "");
        if (!n) throw new Error("Enter a phone number.");
        return `SMSTO:${n}:${val("qrSmsBody")}`;
      }
      case "wifi": {
        const ssid = val("qrWifiSsid"), sec = val("qrWifiSec");
        if (!ssid) throw new Error("Enter the network name.");
        return `WIFI:T:${sec};S:${wifiEscape(ssid)};${sec !== "nopass" ? `P:${wifiEscape(val("qrWifiPass"))};` : ""}${$("qrWifiHidden").checked ? "H:true;" : ""};`;
      }
    }
    throw new Error("Unknown type.");
  }
  // vCard 3.0 (RFC 2426): widely read by iOS and Android camera apps. Profile links are extra
  // URL lines, which both platforms import; text values escape backslash, comma, semicolon, newline.
  function vcard() {
    const v = (id) => val(id).trim();
    const e = (t) => t.replace(/\\/g, "\\\\").replace(/([,;])/g, "\\$1").replace(/\r?\n/g, "\\n");
    const link = (t) => (!t ? "" : /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`);
    const first = v("vcFirst"), last = v("vcLast"), org = v("vcOrg");
    const full = [first, last].filter(Boolean).join(" ") || org;
    if (!full) throw new Error("Enter a name or a company.");
    const lines = ["BEGIN:VCARD", "VERSION:3.0", `N:${e(last)};${e(first)};;;`, `FN:${e(full)}`];
    if (org) lines.push(`ORG:${e(org)}`);
    if (v("vcTitle")) lines.push(`TITLE:${e(v("vcTitle"))}`);
    if (v("vcPhone")) lines.push(`TEL;TYPE=CELL:${v("vcPhone").replace(/[^\d+*#() -]/g, "")}`);
    if (v("vcEmail")) lines.push(`EMAIL;TYPE=INTERNET:${v("vcEmail")}`);
    if (v("vcUrl")) lines.push(`URL:${link(v("vcUrl"))}`);
    const adr = [v("vcStreet"), v("vcCity"), v("vcRegion"), v("vcPostal"), v("vcCountry")];
    if (adr.some(Boolean)) lines.push(`ADR;TYPE=WORK:;;${adr.map(e).join(";")}`);
    for (const [id, kind] of [["vcLinkedin", "LinkedIn"], ["vcGithub", "GitHub"], ["vcGitlab", "GitLab"]]) {
      if (v(id)) lines.push(`URL;TYPE=${kind}:${link(v(id))}`);
    }
    lines.push("END:VCARD");
    return lines.join("\r\n");
  }

  function labelFor(type, text) {
    const names = { url: "Website", text: "Text", email: "Email", vcard: "Contact", sms: "SMS", wifi: "Wi-Fi" };
    const contact = [val("vcFirst"), val("vcLast")].map((t) => t.trim()).filter(Boolean).join(" ") || val("vcOrg");
    const shown = type === "wifi" ? val("qrWifiSsid") : type === "email" ? val("qrEmail") : type === "vcard" ? contact
      : type === "sms" ? val("qrSmsNumber") : text;
    return `${names[type]}: ${shown}`;
  }

  function drawCode(canvas, modules, quiet = 4) {
    const n = modules.length + 2 * quiet, ctx = canvas.getContext("2d");
    const k = Math.floor(canvas.width / n), off = Math.floor((canvas.width - k * n) / 2);
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000";
    modules.forEach((row, y) => row.forEach((dark, x) => { if (dark) ctx.fillRect(off + (x + quiet) * k, off + (y + quiet) * k, k, k); }));
  }

  function updateDraft() {
    for (const div of $("qrFields").querySelectorAll("[data-for]")) div.classList.toggle("on", div.dataset.for === val("qrType"));
    try {
      const text = payload(), level = val("qrLevel");
      const code = QR.encode(text, level);
      draft = { kind: "gen", label: labelFor(val("qrType"), text), payload: text, level, version: code.version, modules: code.modules };
      drawCode($("qrPreviewCode"), code.modules);
      const bytes = new TextEncoder().encode(text).length;
      $("qrCodeInfo").innerHTML = `Version ${code.version}: ${code.size} × ${code.size} modules, level ${level}, ${bytes} bytes.<br>`
        + `<span class="muted">Contents: <code>${esc(text.length > 120 ? text.slice(0, 120) + "…" : text)}</code></span>`;
      $("qrAdd").disabled = false;
    } catch (error) {
      draft = null;
      const ctx = $("qrPreviewCode").getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 180, 180);
      $("qrCodeInfo").textContent = error.message;
      $("qrAdd").disabled = true;
    }
  }

  function thumb(code) {
    if (code.kind === "img") return code.dataUrl;
    const c = document.createElement("canvas"); c.width = c.height = 240;
    drawCode(c, code.modules, 2);
    return c.toDataURL();
  }

  function renderList() {
    $("qrList").innerHTML = codes.length ? codes.map((c, i) => `
      <div class="qrItem"><img src="${c.thumb}" alt="">
        <div class="label" title="${esc(c.label)}">${i + 1}. ${esc(c.label)}</div>
        <div class="row">
          <button class="ghost" data-move="${i}" data-dir="-1" ${i === 0 ? "disabled" : ""} title="Earlier">◀</button>
          <button class="ghost" data-move="${i}" data-dir="1" ${i === codes.length - 1 ? "disabled" : ""} title="Later">▶</button>
          <button class="ghost" data-remove="${i}" title="Remove">✕</button>
        </div></div>`).join("") : `<p class="muted">No codes yet. Make one above or add pictures.</p>`;
    for (const b of $("qrList").querySelectorAll("[data-remove]")) b.addEventListener("click", () => { codes.splice(Number(b.dataset.remove), 1); renderList(); render(); });
    for (const b of $("qrList").querySelectorAll("[data-move]")) b.addEventListener("click", () => {
      const i = Number(b.dataset.move), j = i + Number(b.dataset.dir);
      [codes[i], codes[j]] = [codes[j], codes[i]]; renderList(); render();
    });
  }

  const sideMm = () => 4 * Math.pow(15, Number(val("qrSize")));     // 4–60 mm, log scale
  const setSide = (s) => { $("qrSize").value = String(Math.min(1, Math.max(0, Math.log(s / 4) / Math.log(15)))); };

  // Largest square side (and the distance from the centre that allows it) for the current count,
  // orientation and first-code angle, keeping GAP between neighbours and EDGE inside the written ring.
  const GAP = 1, EDGE = 0.5;
  function fitRing(geo) {
    const n = codes.length * Number(val("qrCopies"));
    if (!n) return null;
    const rIn = geo.ri + EDGE, rOut = geo.end - EDGE, a0 = (Number(val("qrAngle")) * Math.PI) / 180;
    // Radially turned squares: the inner edge faces the hub, the outer corners are farthest out, and
    // neighbours first touch at their inner corners. Each gives a bound on the distance r.
    const radialRange = (s) => {
      let low = rIn + s / 2;
      if (n > 1) low = Math.max(low, s / 2 + (s / 2 + GAP / 2) / Math.tan(Math.PI / n));
      const reach = rOut * rOut - (s / 2) * (s / 2);
      const high = reach > 0 ? Math.sqrt(reach) - s / 2 : -Infinity;
      return low <= high ? [low, high] : null;
    };
    // Upright squares: check every code's nearest edge, farthest corner and every pair.
    const uprightOk = (s, r) => {
      const pts = Array.from({ length: n }, (_, k) => {
        const t = a0 + (2 * Math.PI * k) / n;
        return [r * Math.sin(t), -r * Math.cos(t)];
      });
      for (const [x, y] of pts) {
        if (Math.hypot(Math.max(Math.abs(x) - s / 2, 0), Math.max(Math.abs(y) - s / 2, 0)) < rIn) return false;
        if (Math.hypot(Math.abs(x) + s / 2, Math.abs(y) + s / 2) > rOut) return false;
      }
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        if (Math.abs(pts[i][0] - pts[j][0]) < s + GAP && Math.abs(pts[i][1] - pts[j][1]) < s + GAP) return false;
      }
      return true;
    };
    const uprightR = (s) => {
      for (let r = rIn; r <= rOut; r += 0.1) if (uprightOk(s, r)) return r;
      return null;
    };
    let lo = 0, hi = 2 * rOut, best = null;
    for (let i = 0; i < 40; i++) {
      const s = (lo + hi) / 2;
      const r = orient === "up" ? uprightR(s) : radialRange(s)?.[0];
      if (r != null) { lo = s; best = { s, r }; } else hi = s;
    }
    if (best && orient !== "up") {
      const [low, high] = radialRange(best.s);
      best.r = (low + high) / 2;
    }
    return best;
  }
  const geometry = () => { try { return Editor.geometry(); } catch { return { family: "dvd", ri: 24, end: 58, imageR: 58 }; } };

  // One <symbol> per code, in its own units: modules (plus quiet zone) or a unit square for pictures.
  function symbols(prefix) {
    const invert = $("qrInvert").checked, ink = invert ? "#fff" : "#000", paper = invert ? "#000" : "#fff";
    const quiet = Number(val("qrQuiet"));
    const filter = invert ? `<filter id="${prefix}inv"><feColorMatrix type="matrix" values="-1 0 0 0 1 0 -1 0 0 1 0 0 -1 0 1 0 0 0 1 0"/></filter>` : "";
    return filter + codes.map((c, i) => {
      if (c.kind === "img") {
        return `<symbol id="${prefix}${i}" viewBox="0 0 1 1"><rect width="1" height="1" fill="${paper}"/>
          <image href="${c.dataUrl}" width="1" height="1" preserveAspectRatio="xMidYMid meet"${invert ? ` filter="url(#${prefix}inv)"` : ""}/></symbol>`;
      }
      const n = c.modules.length + 2 * quiet;
      let d = "";
      c.modules.forEach((row, y) => {
        for (let x = 0; x < row.length; x++) {
          if (!row[x]) continue;
          let len = 1; while (x + len < row.length && row[x + len]) len++;
          d += `M${x + quiet} ${y + quiet}h${len}v1h${-len}z`;
          x += len - 1;
        }
      });
      return `<symbol id="${prefix}${i}" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="${paper}"/><path d="${d}" fill="${ink}"/></symbol>`;
    }).join("\n");
  }

  function placements() {
    const copies = Number(val("qrCopies")), count = codes.length * copies;
    const r = Number(val("qrRadius")), a0 = Number(val("qrAngle"));
    return Array.from({ length: count }, (_, k) => {
      const deg = a0 + (k * 360) / count, rad = (deg * Math.PI) / 180;
      const rot = orient === "out" ? deg : orient === "in" ? deg + 180 : 0;
      return { code: k % codes.length, x: r * Math.sin(rad), y: -r * Math.cos(rad), rot };
    });
  }

  function body(prefix) {
    if (!codes.length) return "";
    const s = sideMm();
    return `<defs>${symbols(prefix)}</defs>` + placements().map((p) =>
      `<use href="#${prefix}${p.code}" x="${(-s / 2).toFixed(3)}" y="${(-s / 2).toFixed(3)}" width="${s.toFixed(3)}" height="${s.toFixed(3)}"
        transform="translate(${p.x.toFixed(3)} ${p.y.toFixed(3)}) rotate(${p.rot.toFixed(3)})"/>`).join("\n");
  }

  function exportSvg() {
    const geo = geometry(), R = geo.imageR, paper = $("qrInvert").checked ? "#000" : "#fff";
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${(2 * R).toFixed(3)}mm" height="${(2 * R).toFixed(3)}mm" viewBox="${-R} ${-R} ${2 * R} ${2 * R}">
  <title>QR ring: ${esc(codes.map((c) => c.label).join(" | "))} (picture radius ${R.toFixed(2)} mm, ${geo.family.toUpperCase()})</title>
  <rect x="${-R}" y="${-R}" width="${2 * R}" height="${2 * R}" fill="${paper}"/>
  ${body("qr")}
</svg>`;
  }

  // Checks: written ring, neighbours touching, and module size for phone cameras.
  function checks(geo) {
    const notes = [], s = sideMm(), r = Number(val("qrRadius")), n = codes.length * Number(val("qrCopies"));
    if (!codes.length) return ["add a code to see the ring"];
    let inner, outer;
    if (orient === "up") { inner = r - s / Math.SQRT2; outer = r + s / Math.SQRT2; }
    else { inner = r - s / 2; outer = Math.hypot(r + s / 2, s / 2); }
    if (inner < geo.ri) notes.push(`codes reach in to ${Math.max(0, inner).toFixed(1)} mm, inside the unwritten hub (${geo.ri.toFixed(1)} mm)`);
    if (outer > geo.end) notes.push(`codes reach out to ${outer.toFixed(1)} mm, past the written area (${geo.end.toFixed(1)} mm)`);
    if (n > 1) {
      // Rotated codes: half a code's angular width at its inner edge must fit in half the spacing.
      // Upright codes: axis-aligned squares overlap when both offsets are under one side.
      const spots = placements();
      const overlap = orient === "up"
        ? spots.some((p, k) => { const q = spots[(k + 1) % spots.length]; return Math.abs(p.x - q.x) < s - 1e-9 && Math.abs(p.y - q.y) < s - 1e-9; })
        : Math.atan2(s / 2, Math.max(1e-6, r - s / 2)) > Math.PI / n + 1e-9;
      if (overlap) notes.push("neighbouring codes overlap: use fewer copies, smaller codes or a larger distance");
    }
    const quiet = Number(val("qrQuiet"));
    const gen = codes.filter((c) => c.kind === "gen");
    if (gen.length) {
      const module = Math.min(...gen.map((c) => s / (c.modules.length + 2 * quiet)));
      if (module < 0.5) notes.push(`smallest module is ${module.toFixed(2)} mm: phones may struggle below about 0.5 mm`);
    }
    return notes;
  }

  function render() {
    const geo = geometry(), guides = $("qrGuides").checked, paper = $("qrInvert").checked ? "#000" : "#fff";
    const fill = $("qrFill").checked;
    $("qrSize").disabled = $("qrRadius").disabled = fill;
    if (fill) {
      const fit = fitRing(geo);
      if (fit) { setSide(Math.max(4, fit.s)); $("qrRadius").value = String(Math.min(60, Math.max(10, fit.r))); }
    }
    const s = sideMm(), many = codes.length > 1;
    $("qrSizeVal").textContent = `${s.toFixed(1)} mm square`;
    $("qrRadiusVal").textContent = `${Number(val("qrRadius")).toFixed(1)} mm`;
    $("qrAngleVal").textContent = `${val("qrAngle")}°`;
    $("qrQuietVal").textContent = `${val("qrQuiet")} module${val("qrQuiet") === "1" ? "" : "s"}`;
    $("qrCopiesLabel").textContent = many ? "Copies of the set" : "Copies around the disc";
    $("qrCopiesVal").textContent = many ? `${val("qrCopies")} (${codes.length * Number(val("qrCopies"))} codes)` : val("qrCopies");
    for (const b of $("qrOrient").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.orient === orient));
    const R = geo.imageR;
    $("qrPreview").innerHTML = `
      <circle r="${DISC_R}" fill="${guides ? "#c9ccd1" : paper}"/>
      <clipPath id="qrClip"><circle r="${DISC_R}"/></clipPath>
      <g clip-path="url(#qrClip)"><rect x="${-R}" y="${-R}" width="${2 * R}" height="${2 * R}" fill="${paper}"/>${body("qrp")}</g>
      ${guides ? `<g fill="none" stroke-width="0.35">
        <circle r="${geo.ri}" stroke="#00a3c4" stroke-dasharray="1.5 1"/><circle r="${geo.end}" stroke="#00a3c4" stroke-dasharray="1.5 1"/>
        <circle r="${DISC_R}" stroke="#888"/></g>` : ""}
      <circle r="${HOLE_R}" fill="#2a2c31"/>`;
    const notes = checks(geo);
    const gen = codes.filter((c) => c.kind === "gen"), quiet = Number(val("qrQuiet"));
    const moduleInfo = gen.length ? ` Module size ${(s / (Math.max(...gen.map((c) => c.modules.length)) + 2 * quiet)).toFixed(2)} mm (largest code).` : "";
    $("qrInfo").innerHTML = `Written ring ${geo.ri.toFixed(1)}–${geo.end.toFixed(1)} mm (dashed blue).${moduleInfo} `
      + (notes.length ? `<span class="warn">Check: ${esc(notes.join("; "))}.</span>` : "Everything fits.");
    $("qrDownload").disabled = $("qrUse").disabled = !codes.length;
  }

  async function addFiles(files) {
    for (const file of files) {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
        reader.readAsDataURL(file);
      });
      codes.push({ kind: "img", label: file.name, dataUrl, thumb: dataUrl });
    }
    $("qrFiles").value = "";
    renderList(); render();
  }

  function wire() {
    for (const id of ["qrType", "qrLevel", "qrUrl", "qrText", "qrEmail", "qrEmailSubject", "qrEmailBody",
      "qrSmsNumber", "qrSmsBody", "qrWifiSsid", "qrWifiPass", "qrWifiSec", "qrWifiHidden"]) $(id).addEventListener("input", updateDraft);
    for (const input of $("qrFields").querySelectorAll("[data-for=vcard] input")) input.addEventListener("input", updateDraft);
    $("qrAdd").addEventListener("click", () => {
      if (!draft) return;
      codes.push({ ...draft, thumb: thumb(draft) });
      renderList(); render();
      toast(`Added ${draft.label}`);
    });
    $("qrFiles").addEventListener("change", guard(() => addFiles([...$("qrFiles").files])));
    for (const id of ["qrCopies", "qrSize", "qrRadius", "qrAngle", "qrQuiet", "qrInvert", "qrGuides", "qrFill"]) $(id).addEventListener("input", render);
    for (const b of $("qrOrient").querySelectorAll("button")) b.addEventListener("click", () => { orient = b.dataset.orient; render(); });
    $("qrDownload").addEventListener("click", guard(() => downloadSvg(exportSvg(), val("qrName") || "qr-ring")));
    $("qrUse").addEventListener("click", guard(() => svgAsDiscPicture(exportSvg(), val("qrName") || "qr-ring")));
    updateDraft(); renderList(); render();
  }
  return { wire, render };
})();

// ------------------------------------------------------------------ pitch shape sliders and twist preview
// Shows what a change of the track-spacing numbers does to a burn: the line test (spokes and rings)
// drawn with each ring turned by the angle the engine predicts. Rings stay where they are; spokes
// bend. The engine (pitch-twist) returns degrees per ppm for c1, c2, c3 at each radius, so slider
// moves are combined here without another server call.
const PitchPanel = (() => {
  const KEYS = ["pitchPpm1", "pitchPpm2", "pitchPpm3"];
  let sensitivity = null, sensitivityKey = "", pending = null;
  const form = () => $("genGeometry");
  const inputs = () => KEYS.map((key) => form().querySelector(`input[data-key=${key}]`));
  const baseline = () => { try { return JSON.parse(form().dataset.baseline || "[0,0,0]"); } catch { return [0, 0, 0]; } };
  const current = () => inputs().map((input) => Number(input?.value) || 0);

  function build() {
    $("pitchSliders").innerHTML = PITCH_FIELDS.map(([key, label, , help], i) => `
      <label title="${esc(help)}">${esc(label)}
        <span class="sliderRow"><input type="range" data-slider="${i}" step="0.005">
        <output data-out="${i}"></output></span></label>`).join("");
    for (const slider of document.querySelectorAll("#pitchSliders input[type=range]")) {
      slider.addEventListener("input", () => {
        const input = inputs()[Number(slider.dataset.slider)];
        if (!input) return;
        input.value = Pitch.round(Number(slider.value));
        form().dataset.touched = "1";
        update();
      });
    }
  }

  function syncSliders() {
    const base = baseline(), now = current(), span = Number($("pitchRange").value);
    document.querySelectorAll("#pitchSliders input[type=range]").forEach((slider, i) => {
      slider.min = String(base[i] - span); slider.max = String(base[i] + span);
      slider.value = String(now[i]);
      const delta = now[i] - base[i];
      $("pitchSliders").querySelector(`[data-out="${i}"]`).textContent =
        `${now[i].toFixed(3)} (${Math.abs(delta) < 0.0005 ? "±0.000" : (delta > 0 ? "+" : "−") + Math.abs(delta).toFixed(3)})`;
    });
  }

  // Engine sensitivity for the baseline geometry (cached per geometry).
  async function ensureSensitivity() {
    let g;
    try { g = readGeometry(form()); } catch { return null; }
    const [c1, c2, c3] = Pitch.toCoefficients(baseline());
    const body = { ...g, pitchLinear: c1, pitchQuadratic: c2, pitchCubic: c3 };
    delete body.usableSectors;
    const key = JSON.stringify(body);
    if (key === sensitivityKey && sensitivity) return sensitivity;
    if (pending?.key === key) return pending.promise;
    const promise = api("POST", "pitch-twist", body).then((result) => {
      sensitivity = result; sensitivityKey = key; pending = null; return result;
    }, (error) => { pending = null; throw error; });
    pending = { key, promise };
    return promise;
  }

  // Degrees each radius turns on the picture (+ = clockwise as you look at the picture), relative to the middle.
  function twist(result) {
    const base = Pitch.toCoefficients(baseline()), now = Pitch.toCoefficients(current());
    const d = now.map((v, i) => (v - base[i]) * 1e6);   // ppm of c1, c2, c3
    const rows = result.degreesPerPpm;
    // The generator turns a track angle into picture angle with a clockwise spiral: content the
    // model places later along the track lands earlier on the real disc, so the picture turns the
    // opposite way to the model angle.
    const raw = result.radiiMm.map((_, i) => -(d[0] * rows.linear[i] + d[1] * rows.quadratic[i] + d[2] * rows.cubic[i]));
    const mid = Math.floor(raw.length / 2);
    return result.radiiMm.map((r, i) => ({ r, deg: raw[i] - raw[mid] }));
  }

  // Picture turn at the outer edge (against the inner edge) for +1 ppm on the outer-edge field alone.
  function unitTurn(result) {
    const d = Pitch.toCoefficients([0, 0, 1]).map((v) => v * 1e6), rows = result.degreesPerPpm, n = result.radiiMm.length - 1;
    const at = (i) => -(d[0] * rows.linear[i] + d[1] * rows.quadratic[i] + d[2] * rows.cubic[i]);
    return at(n) - at(0);
  }

  function draw(profile, result) {
    const canvas = $("pitchCanvas"), ctx = canvas.getContext("2d");
    const size = canvas.width, c = size / 2, scale = (size / 2 - 6) / 60;
    const exaggerate = $("pitchExaggerate").checked ? 5 : 1;
    ctx.clearRect(0, 0, size, size);
    const style = getComputedStyle(document.body);
    const fg = style.getPropertyValue("--ink").trim() || "#222", muted = style.getPropertyValue("--muted").trim() || "#888";
    ctx.lineWidth = 1;
    ctx.strokeStyle = muted; ctx.globalAlpha = 0.6;
    for (const r of [60, 7.5]) { ctx.beginPath(); ctx.arc(c, c, r * scale, 0, 2 * Math.PI); ctx.stroke(); }
    if (!profile) { ctx.globalAlpha = 1; return; }
    const r0 = profile[0].r, r1 = profile[profile.length - 1].r;
    ctx.globalAlpha = 0.35;
    for (const r of [r0, 26, 29, 32, 40, 50, r1]) { ctx.beginPath(); ctx.arc(c, c, r * scale, 0, 2 * Math.PI); ctx.stroke(); }
    for (let k = 0; k < 24; k++) {           // straight reference spokes
      const a = (k / 24) * 2 * Math.PI;
      ctx.beginPath(); ctx.moveTo(c + r0 * scale * Math.cos(a), c + r0 * scale * Math.sin(a));
      ctx.lineTo(c + r1 * scale * Math.cos(a), c + r1 * scale * Math.sin(a)); ctx.stroke();
    }
    ctx.globalAlpha = 1; ctx.strokeStyle = fg; ctx.lineWidth = 2;
    for (let k = 0; k < 24; k++) {           // spokes as they would burn
      const a = (k / 24) * 2 * Math.PI;
      ctx.beginPath();
      profile.forEach(({ r, deg }, i) => {
        const t = a + (deg * exaggerate * Math.PI) / 180;
        const x = c + r * scale * Math.cos(t), y = c + r * scale * Math.sin(t);
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      });
      ctx.stroke();
    }
    ctx.lineWidth = 1;
  }

  async function update() {
    syncSliders();
    if (!$("pitchPanel").open) return;
    let result;
    try { result = await ensureSensitivity(); } catch (error) {
      $("pitchInfo").innerHTML = `<span class="bad">${esc(error.message)}</span>`; draw(null); return;
    }
    if (!result) { $("pitchInfo").textContent = "Fill in the disc geometry first."; draw(null); return; }
    const profile = twist(result);
    draw(profile, result);
    const inner = profile[0].deg, outer = profile[profile.length - 1].deg;
    const fmtDeg = (v) => (Math.abs(v) < 0.005 ? "0.00°" : `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}°`);
    const name = form().dataset.baselineName;
    const changed = current().some((v, i) => Math.abs(v - baseline()[i]) > 5e-6);
    $("pitchInfo").innerHTML = changed
      ? `Compared with ${name ? esc(name) : "the preset"}, the picture turns <b>${fmtDeg(inner)}</b> at the inner edge and <b>${fmtDeg(outer)}</b> at the outer edge, measured against the middle (+ = clockwise as you look at the picture).`
      : `These are the preset's own values${name ? ` (${esc(name)})` : ""}. Move a slider to see what a change does.`;
    $("pitchInfo").innerHTML += ` <span class="muted">Engine: track pitch ${result.trackPitchNm.toFixed(2)} nm at the inner edge, ${Math.round(result.totalTurns).toLocaleString()} turns.
      Each +1 ppm on “at outer edge” alone turns the outer edge ${unitTurn(result).toFixed(3)}° against the inner edge.</span>`;
  }

  // Match-then-flip: set the sliders until the preview bends like the burned disc, then flip to get the correction.
  function flip() {
    const base = baseline(), now = current();
    inputs().forEach((input, i) => { if (input) input.value = Pitch.round(2 * base[i] - now[i]); });
    form().dataset.touched = "1";
    update();
  }

  function reset() { if ($("pitchSliders").childElementCount) update(); }

  function backToPreset() {
    const base = baseline();
    inputs().forEach((input, i) => { if (input) input.value = Pitch.round(base[i]); });
    update();
  }

  async function saveAsPreset() {
    const g = readGeometry(form());
    const source = presetById($("genPreset").value);
    const name = prompt("Name for the new preset", `${source?.displayName || source?.id || "preset"} (adjusted)`);
    if (!name) return;
    const preset = await api("POST", "presets", {
      ...g, id: safeName(name), displayName: name, mediaId: source?.mediaId || "",
      burnSpeed: source?.burnSpeed || 4,
      description: `Track spacing adjusted with the pitch sliders from ${source?.displayName || source?.id || "a preset"}.`,
    });
    await refreshPresets();
    fillPresetSelect($("genPreset"), preset.family, preset.id);
    $("genPreset").value = preset.id;
    setGeometry(form(), preset);
    delete form().dataset.touched;
    toast(`Saved preset ${preset.displayName}. It is selected and is now the comparison baseline.`);
  }

  function wire() {
    build();
    $("pitchPanel").addEventListener("toggle", guard(update));
    $("pitchRange").addEventListener("change", update);
    $("pitchExaggerate").addEventListener("change", update);
    $("pitchFlip").addEventListener("click", flip);
    $("pitchBack").addEventListener("click", backToPreset);
    $("pitchSave").addEventListener("click", guard(saveAsPreset));
    form().addEventListener("input", (event) => { if (event.target.matches("input")) update(); });
  }
  return { wire, reset, update };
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
  // DVD burns two tones only (marks or no marks), so the Levels choice exists only for CD.
  $("genLevelsBox").classList.toggle("hidden", !cd);
  if (!cd) $("genLevels").value = "2";
  $("toneHint").textContent = cd
    ? "Levels: 2 = black and white; 4 = two extra greys (CD only). Dither spreads tones into fine dots for smoother shading. Brightness moves the tone thresholds."
    : "DVD burns two tones (written or not), so there is no Levels choice. Use Dither for shades of grey. Brightness moves the black/white threshold, so it changes mid-greys only.";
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
        <span class="muted">track spacing ${Pitch.fromCoefficients([p.pitchLinear, p.pitchQuadratic, p.pitchCubic]).map((v) => (v >= 0 ? "+" : "") + v.toFixed(2)).join(" / ")} ppm (⅓ · ⅔ · outer)</span>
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
  PitchPanel.wire();
  FilesTab.wire();
  TextRing.wire();
  QrRing.wire();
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
  await Layouts.refresh().catch(() => {});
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
