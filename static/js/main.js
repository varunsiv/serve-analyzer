/* Serve Analyzer — front end
   Talks to the Flask API unchanged:
     POST /upload_preview  (video)                               -> { filename, preview_url }
     POST /analyze         (preview_filename | video, start_frame, end_frame)
                                                                 -> { chart_data, summary, atp_benchmarks, feedback }
*/
(() => {
  "use strict";

  const MAX_BYTES = 500 * 1024 * 1024;
  const ALLOWED = ["mov", "mp4", "avi", "m4v"];

  const $ = (id) => document.getElementById(id);
  const show = (el, on = true) => { el.hidden = !on; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ── State ──
  let selectedFile = null;
  let objectUrl = null;
  let previewFilename = null;   // server-side copy, once uploaded
  let previewUpload = null;     // { promise, xhr } while the upload is in flight
  let videoFPS = 30;
  let videoDuration = 0;
  let metadataTimer = null;
  let charts = {};
  let lastResult = null;
  let creepTimer = null;

  const dropZone = $("drop-zone");
  const fileInput = $("file-input");
  const video = $("preview-video");
  const startSlider = $("start-slider");
  const endSlider = $("end-slider");

  // ── Page chrome ──
  const nav = $("nav");
  const onScroll = () => nav.classList.toggle("scrolled", window.scrollY > 8);
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting) { e.target.classList.add("visible"); io.unobserve(e.target); }
      });
    }, { threshold: 0.12 });
    document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
  } else {
    document.querySelectorAll(".reveal").forEach((el) => el.classList.add("visible"));
  }

  // ── Intro: one quick serve on the first visit of a session ──
  (function intro() {
    const root = document.documentElement;
    const splash = $("splash");
    if (!splash || !root.classList.contains("splash-on")) return;
    const source = document.querySelector(".loading-overlay .loading-serve");
    if (!source) { root.classList.remove("splash-on"); return; }

    const fig = source.cloneNode(true);
    fig.classList.add("splash-serve");
    // One quicker pass of the serve that ends on the ready pose, instead of looping.
    fig.querySelectorAll('[dur="2.8s"]').forEach((el) => {
      el.setAttribute("dur", "1.8s");
      el.setAttribute("repeatCount", "1");
      el.setAttribute("fill", "freeze");
    });
    $("splash-fig").appendChild(fig);
    if (fig.setCurrentTime) fig.setCurrentTime(0);
    try { sessionStorage.setItem("sa-intro", "1"); } catch (_) { /* private mode */ }

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      splash.classList.add("out");
      setTimeout(() => root.classList.remove("splash-on"), 600);
    };
    splash.addEventListener("click", finish);
    window.addEventListener("keydown", finish, { once: true });
    setTimeout(finish, 2300);
  })();

  // ── File selection ──
  dropZone.addEventListener("click", () => fileInput.click());
  ["dragenter", "dragover"].forEach((t) => dropZone.addEventListener(t, (e) => {
    e.preventDefault();
    dropZone.classList.add("drag-over");
  }));
  ["dragleave", "dragend"].forEach((t) => dropZone.addEventListener(t, () => dropZone.classList.remove("drag-over")));
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("drag-over");
    if (e.dataTransfer.files[0]) handleFileSelect(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files[0]) handleFileSelect(fileInput.files[0]);
  });
  $("file-clear").addEventListener("click", clearFile);
  $("analyze-btn").addEventListener("click", analyzeServe);
  $("analyze-another").addEventListener("click", () => {
    clearFile();
    $("analyze").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("download-csv").addEventListener("click", downloadCsv);
  $("print-report").addEventListener("click", () => window.print());

  function handleFileSelect(file) {
    hideError();
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (!ALLOWED.includes(ext)) {
      showError("That file type isn't supported. Please choose a .mov, .mp4, .avi or .m4v video.");
      return;
    }
    if (file.size > MAX_BYTES) {
      showError(`That video is ${formatBytes(file.size)}. The limit is 500 MB, so try a shorter clip.`);
      return;
    }

    resetStage();
    selectedFile = file;
    $("file-name").textContent = file.name;
    $("file-size").textContent = formatBytes(file.size);
    show(dropZone, false);
    show($("stage"), true);

    // Frame rate: start from the old file-name guess, then replace it with the real
    // value read from the video container (MP4 / MOV / M4V) when that is available.
    const name = file.name.toLowerCase();
    if (name.includes("240")) videoFPS = 240;
    else if (name.includes("120")) videoFPS = 120;
    else if (name.includes("60")) videoFPS = 60;
    else videoFPS = 30;
    readContainerFps(file).then((fps) => {
      if (file !== selectedFile || !fps || fps < 10 || fps > 1000) return;
      videoFPS = fps;
      $("file-size").textContent = `${formatBytes(file.size)} · ${Math.round(fps * 100) / 100} fps`;
      if (videoDuration > 0) updateTrim(parseFloat(startSlider.value), parseFloat(endSlider.value));
    }).catch(() => { /* keep the guess */ });

    // Instant local preview while the file uploads in the background.
    objectUrl = URL.createObjectURL(file);
    video.src = objectUrl;
    show($("preview-wrap"), true);
    metadataTimer = setTimeout(previewUnavailable, 4000);

    startPreviewUpload(file);
  }

  video.addEventListener("loadedmetadata", () => {
    if (!selectedFile || !isFinite(video.duration) || video.duration <= 0) return;
    clearTimeout(metadataTimer);
    videoDuration = video.duration;
    startSlider.max = endSlider.max = videoDuration;
    startSlider.value = 0;
    endSlider.value = videoDuration;
    updateTrim(0, videoDuration);
    show($("preview-note"), false);
    show($("preview-wrap"), true);
    show($("trim-wrap"), true);
    show($("analyze-wrap"), true);
  });
  video.addEventListener("error", () => { if (selectedFile) previewUnavailable(); });

  function previewUnavailable() {
    clearTimeout(metadataTimer);
    if (!selectedFile || videoDuration > 0) return;
    show($("preview-wrap"), false);
    show($("trim-wrap"), false);
    show($("preview-note"), true);
    $("start-frame").value = "0";
    $("end-frame").value = "";
    show($("analyze-wrap"), true);
  }

  function startPreviewUpload(file) {
    const bar = $("upload-bar");
    const status = $("upload-status");
    show($("upload-progress"), true);
    bar.style.width = "0%";
    status.textContent = "Uploading… 0%";

    const xhr = new XMLHttpRequest();
    const handle = { xhr, promise: null, done: false, onProgress: null };
    const current = () => previewUpload === handle;

    handle.promise = new Promise((resolve) => {
      const finish = (ok) => { handle.done = true; resolve(ok); };
      const fail = () => {
        if (current()) { status.textContent = ""; show($("upload-progress"), false); }
        finish(false);
      };
      xhr.open("POST", "/upload_preview");
      xhr.upload.addEventListener("progress", (e) => {
        if (!e.lengthComputable || !current()) return;
        const pct = Math.round((e.loaded / e.total) * 100);
        bar.style.width = pct + "%";
        status.textContent = pct < 100 ? `Uploading… ${pct}%` : "Finishing upload…";
        if (handle.onProgress) handle.onProgress(pct);
      });
      xhr.addEventListener("load", () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (_) { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300 && data && data.filename) {
          if (current()) {
            previewFilename = data.filename;
            bar.style.width = "100%";
            status.textContent = "Uploaded. Ready to analyze.";
          }
          finish(true);
        } else {
          fail();
        }
      });
      xhr.addEventListener("error", fail);
      xhr.addEventListener("abort", fail);
      const body = new FormData();
      body.append("video", file);
      xhr.send(body);
    });
    previewUpload = handle;
  }

  function resetStage() {
    if (previewUpload && !previewUpload.done) previewUpload.xhr.abort();
    previewUpload = null;
    previewFilename = null;
    clearTimeout(metadataTimer);
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
    video.removeAttribute("src");
    video.load();
    videoDuration = 0;
    $("start-frame").value = "0";
    $("end-frame").value = "";
    ["preview-wrap", "preview-note", "trim-wrap", "analyze-wrap"].forEach((id) => show($(id), false));
    $("upload-status").textContent = "";
    $("upload-bar").style.width = "0%";
  }

  function clearFile() {
    resetStage();
    selectedFile = null;
    fileInput.value = "";
    show($("stage"), false);
    show(dropZone, true);
    $("results-section").classList.remove("visible");
    hideError();
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  // ── Trimmer ──
  const MIN_GAP = 0.1;
  startSlider.addEventListener("input", () => {
    let s = parseFloat(startSlider.value);
    const e = parseFloat(endSlider.value);
    if (s > e - MIN_GAP) { s = Math.max(0, e - MIN_GAP); startSlider.value = s; }
    seek(s);
    updateTrim(s, e);
  });
  endSlider.addEventListener("input", () => {
    const s = parseFloat(startSlider.value);
    let e = parseFloat(endSlider.value);
    if (e < s + MIN_GAP) { e = Math.min(videoDuration, s + MIN_GAP); endSlider.value = e; }
    seek(e);
    updateTrim(s, e);
  });
  function seek(t) { if (video.readyState >= 1) video.currentTime = t; }

  function updateTrim(startSec, endSec) {
    const dur = videoDuration || 1;
    $("trim-fill").style.left = (startSec / dur) * 100 + "%";
    $("trim-fill").style.right = (100 - (endSec / dur) * 100) + "%";
    $("start-time-label").textContent = startSec.toFixed(2) + "s";
    $("end-time-label").textContent = endSec.toFixed(2) + "s";
    const full = startSec <= 0.001 && endSec >= videoDuration - 0.001;
    $("trim-summary").textContent = full
      ? `Full video · ${(endSec - startSec).toFixed(2)}s`
      : `${startSec.toFixed(2)}s → ${endSec.toFixed(2)}s · ${(endSec - startSec).toFixed(2)}s`;
    // An untouched window sends no end frame, so the server analyzes the whole clip
    // regardless of frame rate.
    $("start-frame").value = full ? 0 : Math.round(startSec * videoFPS);
    $("end-frame").value = full ? "" : Math.round(endSec * videoFPS);
  }

  // ── Frame rate from the container ──
  // Reads the video track's sample table (moov > trak > mdia > minf > stbl > stts) and
  // returns average frames per second, or null if the file isn't ISO-BMFF / can't be read.
  async function readContainerFps(file) {
    const fourcc = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
    const read = async (start, len) => new DataView(await file.slice(start, start + len).arrayBuffer());

    let off = 0, moov = null;
    for (let i = 0; i < 400 && off + 8 <= file.size; i++) {
      const h = await read(off, 16);
      if (h.byteLength < 8) break;
      let size = h.getUint32(0), hdr = 8;
      const type = fourcc(h, 4);
      if (size === 1) { if (h.byteLength < 16) break; size = Number(h.getBigUint64(8)); hdr = 16; }
      else if (size === 0) size = file.size - off;
      if (size < hdr) break;
      if (type === "moov") { moov = { start: off + hdr, size: size - hdr }; break; }
      off += size;
    }
    if (!moov || moov.size <= 0 || moov.size > 64 * 1024 * 1024) return null;

    const dv = await read(moov.start, moov.size);
    const children = (start, end) => {
      const out = [];
      let o = start;
      while (o + 8 <= end) {
        let size = dv.getUint32(o), hdr = 8;
        const type = fourcc(dv, o + 4);
        if (size === 1) { if (o + 16 > end) break; size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
        else if (size === 0) size = end - o;
        if (size < hdr || o + size > end) break;
        out.push({ type, start: o + hdr, end: o + size });
        o += size;
      }
      return out;
    };
    const find = (box, type) => (box ? children(box.start, box.end).find((b) => b.type === type) : null);

    for (const trak of children(0, dv.byteLength)) {
      if (trak.type !== "trak") continue;
      const mdia = find(trak, "mdia");
      const hdlr = find(mdia, "hdlr");
      if (!hdlr || hdlr.start + 12 > hdlr.end || fourcc(dv, hdlr.start + 8) !== "vide") continue;
      const mdhd = find(mdia, "mdhd");
      if (!mdhd) continue;
      const tsOff = mdhd.start + (dv.getUint8(mdhd.start) === 1 ? 20 : 12);
      if (tsOff + 4 > mdhd.end) continue;
      const timescale = dv.getUint32(tsOff);
      const stts = find(find(find(mdia, "minf"), "stbl"), "stts");
      if (!stts || !timescale || stts.start + 8 > stts.end) continue;
      const n = dv.getUint32(stts.start + 4);
      if (stts.start + 8 + n * 8 > stts.end) continue;
      let samples = 0, ticks = 0;
      for (let i = 0; i < n; i++) {
        const count = dv.getUint32(stts.start + 8 + i * 8);
        const delta = dv.getUint32(stts.start + 12 + i * 8);
        samples += count;
        ticks += count * delta;
      }
      if (samples > 1 && ticks > 0) return (samples * timescale) / ticks;
    }
    return null;
  }

  // ── Analysis ──
  async function analyzeServe() {
    if (!selectedFile) return;
    hideError();
    $("results-section").classList.remove("visible");
    $("analyze-btn").disabled = true;
    showLoading(4, "Uploading", "Sending your video to the server.");

    try {
      // The server keeps one copy per analysis, so upload again if the last copy was used up.
      if (!previewFilename && (!previewUpload || previewUpload.done)) startPreviewUpload(selectedFile);
      // Wait for the upload if it is still running.
      if (previewUpload && !previewUpload.done) {
        previewUpload.onProgress = (pct) => setLoading(4 + pct * 0.26, "Uploading", `Sending your video to the server. ${pct}%`);
        await previewUpload.promise;
      }

      const formData = new FormData();
      if (previewFilename) formData.append("preview_filename", previewFilename);
      else formData.append("video", selectedFile);

      const startFrame = $("start-frame").value;
      const endFrame = $("end-frame").value;
      if (startFrame) formData.append("start_frame", startFrame);
      if (endFrame) formData.append("end_frame", endFrame);

      setLoading(32, "Tracking pose", "Locating 33 body landmarks on every frame.");
      creep(32, 90, [
        [50, "Measuring angles", "Computing joint angles frame by frame."],
        [72, "Almost there", "Longer clips and slow motion take a little more time."],
      ]);

      const response = await fetch("/analyze", { method: "POST", body: formData });
      stopCreep();

      let data = null;
      try { data = await response.json(); } catch (_) { /* gateway error pages are not JSON */ }

      if (!response.ok || !data) {
        // The server deletes the video after a failed run, so the next attempt must re-send it.
        previewFilename = null;
        if (data && data.error) throw new Error(data.error);
        if (response.status === 413) throw new Error("That video is too large for the server. Try a shorter clip.");
        if ([502, 503, 504].includes(response.status)) {
          throw new Error("The analysis timed out on the server. Trim to a shorter window (just the serve itself) and try again.");
        }
        throw new Error(`The server returned an unexpected response (HTTP ${response.status}). Please try again.`);
      }

      // The server deletes the video once analysis finishes.
      previewFilename = null;
      setLoading(100, "Complete", "Drawing your results.");
      await sleep(450);
      hideLoading();
      renderResults(data);
    } catch (err) {
      stopCreep();
      hideLoading();
      showError(err && err.message ? err.message : "Analysis failed. Please try again.");
    } finally {
      $("analyze-btn").disabled = false;
    }
  }

  // ── Loading overlay ──
  function showLoading(pct, stage, text) {
    $("loading-overlay").classList.add("visible");
    // The serve animation is SMIL, which ignores the CSS reduced-motion rule, so hold it on its first pose.
    const serve = document.querySelector(".loading-serve");
    if (serve && serve.pauseAnimations && window.matchMedia("(prefers-reduced-motion: reduce)").matches) serve.pauseAnimations();
    setLoading(pct, stage, text);
  }
  function setLoading(pct, stage, text) {
    const p = Math.max(0, Math.min(100, Math.round(pct)));
    $("loading-bar").style.width = p + "%";
    $("loading-pct").textContent = p + "%";
    if (stage) $("loading-stage").textContent = stage;
    if (text != null) $("loading-text").textContent = text;
  }
  function hideLoading() { $("loading-overlay").classList.remove("visible"); }

  // Progress eases toward a ceiling while the server works; it never claims to be done early.
  function creep(from, to, stages) {
    let pct = from;
    stopCreep();
    creepTimer = setInterval(() => {
      pct += (to - pct) * 0.035;
      const stage = [...stages].reverse().find((s) => pct >= s[0]);
      if (stage) setLoading(pct, stage[1], stage[2]);
      else setLoading(pct);
    }, 400);
  }
  function stopCreep() { clearInterval(creepTimer); creepTimer = null; }

  // ── Results ──
  function renderResults(data) {
    lastResult = data;
    const section = $("results-section");
    section.classList.add("visible");

    const { chart_data, summary, atp_benchmarks, feedback } = data;
    renderScorecard(summary, atp_benchmarks);
    renderDetails(summary, chart_data);
    renderFeedback(feedback || []);
    renderCharts(chart_data, atp_benchmarks, summary);

    requestAnimationFrame(() => section.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  const num = (v, d = 1) => (v == null || isNaN(v) ? "—" : Number(v).toFixed(d).replace(/\.0+$/, ""));

  function renderScorecard(summary, atp) {
    const grid = $("summary-grid");
    grid.innerHTML = "";

    const metrics = [
      { label: "Elbow at contact",   name: "Hitting-arm extension",       value: summary.r_elbow_contact,     bench: atp.r_elbow_angle,    unit: "°", d: 1, floor: 0, ceil: 180 },
      { label: "X-factor, peak",     name: "Shoulder–hip separation",     value: summary.x_factor_max,        bench: atp.x_factor,         unit: "°", d: 1, floor: 0, ceil: 180 },
      { label: "Knee bend at load",  name: "Deepest knee angle",          value: summary.r_knee_min,          bench: atp.r_knee_angle,     unit: "°", d: 1, floor: 0, ceil: 180 },
      { label: "Shoulder, peak",     name: "Hitting-arm elevation",       value: summary.r_shoulder_max,      bench: atp.r_shoulder_angle, unit: "°", d: 1, floor: 0, ceil: 180 },
      { label: "Shoulder tilt",      name: "Average across the window",   value: summary.shoulder_tilt_avg,   bench: atp.shoulder_tilt,    unit: "",  d: 1 },
      { label: "Weight transfer",    name: "Peak foot separation",        value: summary.weight_transfer_max, bench: atp.weight_transfer,  unit: "",  d: 3, floor: 0, ceil: 1 },
    ];

    metrics.forEach((m, i) => {
      if (m.value == null || !m.bench) return;
      const lo = m.bench.range_low, hi = m.bench.range_high, span = hi - lo;
      // Scale is padded around the tour range, but never past what the measure can physically be.
      let min = Math.min(lo - span * 0.8, m.value - span * 0.25);
      let max = Math.max(hi + span * 0.8, m.value + span * 0.25);
      if (m.floor != null) min = Math.max(min, m.floor);
      if (m.ceil != null) max = Math.min(max, m.ceil);
      const pos = (v) => Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100));

      const inRange = m.value >= lo && m.value <= hi;
      const chip = inRange ? ["in", "Within tour range"] : m.value < lo ? ["out", "Below tour range"] : ["out", "Above tour range"];

      const el = document.createElement("div");
      el.className = "gauge reveal-item";
      el.innerHTML = `
        <div class="gauge-top">
          <span class="gauge-label">${esc(m.label)}</span>
          <span class="chip ${chip[0]}">${chip[1]}</span>
        </div>
        <div class="gauge-val">${num(m.value, m.d)}${m.unit ? `<span>${m.unit}</span>` : ""}</div>
        <div class="gauge-name">${esc(m.name)}</div>
        <div class="gauge-track" role="img" aria-label="Your value ${num(m.value, m.d)}${m.unit}; tour range ${num(lo, m.d)} to ${num(hi, m.d)}${m.unit}">
          <div class="gauge-band" style="left:${pos(lo)}%;width:${pos(hi) - pos(lo)}%"></div>
          <div class="gauge-avg" style="left:${pos(m.bench.avg)}%"></div>
          <div class="gauge-dot" data-left="${pos(m.value)}"></div>
        </div>
        <div class="gauge-scale">
          <span>${num(min, m.d === 3 ? 2 : 0)}${m.unit}</span>
          <b>Tour ${num(lo, m.d)} – ${num(hi, m.d)}${m.unit}</b>
          <span>${num(max, m.d === 3 ? 2 : 0)}${m.unit}</span>
        </div>`;
      grid.appendChild(el);
      setTimeout(() => {
        el.classList.add("revealed");
        const dot = el.querySelector(".gauge-dot");
        dot.style.left = dot.dataset.left + "%";
      }, 120 + i * 90);
    });
  }

  function renderDetails(summary, chart) {
    const grid = $("details-grid");
    const items = [
      ["Frames analyzed", num(summary.frames_analyzed, 0), ""],
      ["Toss peak", num(summary.toss_peak * 100, 0) + "%", "of frame height"],
      ["Elbow, average", num(summary.r_elbow_avg, 1) + "°", "whole window"],
      ["X-factor, average", num(summary.x_factor_avg, 1) + "°", "whole window"],
    ];
    grid.innerHTML = items.map(([k, v, s]) =>
      `<div class="detail"><dt>${esc(k)}</dt><dd>${esc(v)}${s ? `<small>${esc(s)}</small>` : ""}</dd></div>`).join("");
  }

  function renderFeedback(feedback) {
    const list = $("feedback-grid");
    list.innerHTML = "";
    const labels = { good: "On track", ok: "Refine", improve: "Priority" };
    feedback.forEach((item, i) => {
      const status = labels[item.status] ? item.status : "ok";
      const li = document.createElement("li");
      li.className = "note reveal-item";
      li.innerHTML = `
        <div class="note-num">${String(i + 1).padStart(2, "0")}</div>
        <div>
          <div class="note-metric">${esc(item.metric)}</div>
          <span class="chip ${status}">${labels[status]}</span>
        </div>
        <p class="note-msg">${esc(item.message)}</p>`;
      list.appendChild(li);
      setTimeout(() => li.classList.add("revealed"), 300 + i * 110);
    });
  }

  // ── Charts ──
  const INK = "#0F1F19", GREEN = "#0E3B2E", MUTED = "#7C867F", GRID = "rgba(15,31,25,0.08)";
  const MONO = "'Geist Mono', ui-monospace, Menlo, monospace";

  // Shaded tour range + dashed tour average, drawn behind the line.
  const bandPlugin = {
    id: "tourBand",
    beforeDatasetsDraw(chart, _args, opts) {
      if (!opts || opts.low == null) return;
      const { ctx, chartArea: a, scales: { y } } = chart;
      const clamp = (v) => Math.max(a.top, Math.min(a.bottom, v));
      const yHi = clamp(y.getPixelForValue(opts.high));
      const yLo = clamp(y.getPixelForValue(opts.low));
      ctx.save();
      ctx.fillStyle = "rgba(196,221,44,0.26)";
      ctx.fillRect(a.left, yHi, a.right - a.left, yLo - yHi);
      if (opts.avg != null) {
        const yAvg = y.getPixelForValue(opts.avg);
        if (yAvg >= a.top && yAvg <= a.bottom) {
          ctx.strokeStyle = "rgba(14,59,46,0.55)";
          ctx.lineWidth = 1.2;
          ctx.setLineDash([5, 5]);
          ctx.beginPath(); ctx.moveTo(a.left, yAvg); ctx.lineTo(a.right, yAvg); ctx.stroke();
        }
      }
      ctx.restore();
    },
  };

  // Hairline crosshair on hover.
  const crosshairPlugin = {
    id: "crosshair",
    afterDatasetsDraw(chart) {
      const active = chart.tooltip && chart.tooltip.getActiveElements ? chart.tooltip.getActiveElements() : [];
      if (!active.length) return;
      const { ctx, chartArea: a } = chart;
      const x = active[0].element.x;
      ctx.save();
      ctx.strokeStyle = "rgba(15,31,25,0.3)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, a.top); ctx.lineTo(x, a.bottom); ctx.stroke();
      ctx.restore();
    },
  };

  function renderCharts(data, atp, summary) {
    if (typeof Chart === "undefined") {
      showError("Charts couldn't load (the chart library was blocked). Your scorecard and notes are still shown below.");
      return;
    }
    Object.values(charts).forEach((c) => c.destroy());
    charts = {};
    const t = data.time;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    function make(id, values, opts = {}) {
      const canvas = $(id);
      const ctx = canvas.getContext("2d");
      const grad = ctx.createLinearGradient(0, 0, 0, canvas.parentElement.clientHeight || 240);
      grad.addColorStop(0, "rgba(14,59,46,0.16)");
      grad.addColorStop(1, "rgba(14,59,46,0)");
      const b = opts.bench;
      const fmt = opts.fmt || ((v) => v);
      return new Chart(canvas, {
        type: "line",
        data: {
          labels: t,
          datasets: [{
            label: "Your serve",
            data: values,
            borderColor: GREEN,
            backgroundColor: grad,
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBackgroundColor: "#DDF247",
            pointHoverBorderColor: INK,
            pointHoverBorderWidth: 1.5,
            tension: 0.35,
            fill: true,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: reduce ? false : { duration: 1100, easing: "easeOutQuart" },
          interaction: { mode: "index", intersect: false },
          plugins: {
            legend: { display: false },
            tourBand: b ? { low: b.range_low, high: b.range_high, avg: b.avg } : {},
            tooltip: {
              backgroundColor: INK,
              titleColor: "rgba(244,240,231,0.6)",
              bodyColor: "#F4F0E7",
              titleFont: { family: MONO, size: 10, weight: "400" },
              bodyFont: { family: MONO, size: 12 },
              padding: 10,
              cornerRadius: 8,
              displayColors: false,
              callbacks: {
                title: (items) => `FRAME ${items[0].label}`,
                label: (item) => `${fmt(item.parsed.y)}${opts.unit || ""}`,
              },
            },
          },
          scales: {
            x: {
              border: { color: "rgba(15,31,25,0.22)" },
              grid: { display: false },
              ticks: { color: MUTED, maxTicksLimit: 7, maxRotation: 0, font: { family: MONO, size: 10 } },
              title: { display: true, text: "FRAME", color: MUTED, font: { family: MONO, size: 9.5 }, padding: { top: 6 } },
            },
            y: {
              min: opts.min, max: opts.max,
              border: { display: false },
              grid: { color: GRID },
              ticks: { color: MUTED, maxTicksLimit: 6, font: { family: MONO, size: 10 }, callback: (v) => `${fmt(v)}${opts.unit || ""}` },
            },
          },
        },
        plugins: [bandPlugin, crosshairPlugin],
      });
    }

    const r1 = (v) => Math.round(v * 10) / 10;
    const pct = (v) => Math.round(v * 100);
    const lowOf = (arr, cap) => {
      const lowest = arr.reduce((m, v) => (v != null && v < m ? v : m), Infinity);
      return isFinite(lowest) ? Math.min(cap, Math.floor(lowest / 20) * 20) : cap;
    };
    charts.elbow    = make("chart-elbow",    data.r_elbow_angle,    { bench: atp.r_elbow_angle,    min: lowOf(data.r_elbow_angle, 80),     max: 180, unit: "°", fmt: r1 });
    charts.xfactor  = make("chart-xfactor",  data.x_factor,         { bench: atp.x_factor,         min: 0,   unit: "°", fmt: r1 });
    charts.knee     = make("chart-knee",     data.r_knee_angle,     { bench: atp.r_knee_angle,     min: lowOf(data.r_knee_angle, 100),     max: 180, unit: "°", fmt: r1 });
    charts.shoulder = make("chart-shoulder", data.r_shoulder_angle, { bench: atp.r_shoulder_angle, min: lowOf(data.r_shoulder_angle, 40),  max: 180, unit: "°", fmt: r1 });
    charts.tilt     = make("chart-tilt",     data.shoulder_tilt,    { bench: atp.shoulder_tilt, fmt: r1 });
    charts.toss     = make("chart-toss",     data.l_wrist_height,   { min: 0, max: 1, unit: "%", fmt: pct });
    charts.weight   = make("chart-weight",   data.weight_transfer,  { bench: atp.weight_transfer, min: 0, fmt: (v) => Math.round(v * 1000) / 1000 });

    $("stat-elbow").textContent    = num(summary.r_elbow_max, 1) + "°";
    $("stat-xfactor").textContent  = num(summary.x_factor_max, 1) + "°";
    $("stat-knee").textContent     = num(summary.r_knee_min, 1) + "°";
    $("stat-shoulder").textContent = num(summary.r_shoulder_max, 1) + "°";
    $("stat-tilt").textContent     = num(summary.shoulder_tilt_avg, 1);
    $("stat-toss").textContent     = num(summary.toss_peak * 100, 0) + "%";
    $("stat-weight").textContent   = num(summary.weight_transfer_max, 3);

    ["card-elbow", "card-xfactor", "card-knee", "card-shoulder", "card-tilt", "card-toss", "card-weight"].forEach((id, i) => {
      setTimeout(() => $(id).classList.add("revealed"), 350 + i * 110);
    });
  }

  // Charts are sized in screen pixels, so give them a page-friendly size while printing.
  window.addEventListener("beforeprint", () => Object.values(charts).forEach((c) => c.resize(600, 220)));
  window.addEventListener("afterprint", () => Object.values(charts).forEach((c) => c.resize()));

  // ── CSV export ──
  function downloadCsv() {
    if (!lastResult) return;
    const d = lastResult.chart_data;
    const cols = ["time", "r_elbow_angle", "r_shoulder_angle", "shoulder_tilt", "l_wrist_height", "r_knee_angle", "x_factor", "weight_transfer"].filter((c) => Array.isArray(d[c]));
    const header = cols.map((c) => (c === "time" ? "frame" : c));
    const rows = d.time.map((_, i) => cols.map((c) => (d[c][i] == null ? "" : d[c][i])).join(","));
    const blob = new Blob([header.join(",") + "\n" + rows.join("\n") + "\n"], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "serve-analysis.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ── Errors ──
  function showError(msg) {
    $("error-msg").textContent = msg;
    show($("error-box"), true);
    $("error-box").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function hideError() { show($("error-box"), false); }
})();
