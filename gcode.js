/* MADFORGE · просмотрщик управляющих программ (G-код)
   Локальный Three.js, без CDN. Ленивая загрузка по клику на [data-gcode-start]. */

import { parseGCode, fmtLen, fmtTime } from './gcode-parse.js';

const THREE_URL = './vendor/three/three.module.min.js';
const ORBIT_URL = './vendor/three/OrbitControls.js';
const LSEG2_URL = './vendor/three/LineSegments2.js';
const LGEO_URL  = './vendor/three/LineSegmentsGeometry.js';
const LMAT_URL  = './vendor/three/LineMaterial.js';

const COLORS = {
  bg:        0x14191c,
  rapidBase: 0x44535c, // быстрые хода — приглушённый серо-синий
  rapidPast: 0x93a8b4, // пройденные быстрые хода
  cutBase:   0x9c5a2b, // рабочий ход впереди — тёмный акцент
  cutPast:   0xff9046, // пройденный рабочий ход — акцент сайта
};

let THREE, OrbitControls, LineSegments2, LineSegmentsGeometry, LineMaterial, libsPromise;

function loadLibs() {
  if (!libsPromise) {
    libsPromise = Promise.all([
      import(THREE_URL),
      import(ORBIT_URL),
      import(LSEG2_URL),
      import(LGEO_URL),
      import(LMAT_URL),
    ]).then(([t, o, l2, lg, lm]) => {
      THREE = t;
      OrbitControls = o.OrbitControls;
      LineSegments2 = l2.LineSegments2;
      LineSegmentsGeometry = lg.LineSegmentsGeometry;
      LineMaterial = lm.LineMaterial;
    });
  }
  return libsPromise;
}

/* CAD Z-up → Three Y-up: (x, y, z) → (x, z, −y) */
const toThree = (p) => [p[0], p[2], -p[1]];
/* токарный режим: ось станка (CAD Z) — горизонтально, диаметр (CAD X) — вверх */
const toThreeLathe = (p) => [p[2], p[0], -p[1]];

/* ── Один просмотрщик траектории ─────────────────────────── */

class PathViewer {
  constructor(container, opts = {}) {
    this.el = container;
    this.opts = opts;
    this.disposed = false;
    this.data = null;        // { segments, stats }
    this.playT = 0;          // 0..1 — доля времени программы
    this.playing = false;
    this.speed = 1;
    this.showRapid = true;
    this.cutMesh = null;
    this.rapidMesh = null;
    this.tip = null;
    this.animStart = 0;
    this.animFrom = 0;

    this.statusEl = this.el.querySelector('[data-gcode-status]');
    this.map = toThree;
  }

  setStatus(text, isError = false) {
    if (!this.statusEl) return;
    this.statusEl.textContent = text;
    this.statusEl.classList.toggle('is-error', isError);
    this.statusEl.hidden = !text;
  }

  async init() {
    await loadLibs();
    if (this.disposed) return;

    const w = this.el.clientWidth || 800;
    const h = this.el.clientHeight || 480;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.domElement.setAttribute('aria-label', this.opts.ariaLabel || 'Траектория управляющей программы');
    this.renderer.domElement.setAttribute('role', 'img');
    this.renderer.domElement.tabIndex = 0;
    this.el.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(COLORS.bg);
    this.scene.add(new THREE.HemisphereLight(0xcfe2ec, 0x1a2227, 0.9));

    this.group = new THREE.Group();
    this.scene.add(this.group);

    this.camera = new THREE.PerspectiveCamera(38, w / h, 0.1, 5000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.75;
    this.controls.zoomSpeed = 0.9;
    this.controls.panSpeed = 0.7;

    this.animate();
    window.addEventListener('resize', this.onResize);
    this.onResize();
    this.el.classList.add('is-ready');
  }

  onResize = () => {
    if (this.disposed || !this.renderer) return;
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.cutMesh?.material?.resolution?.set(w, h);
    this.rapidMesh?.material?.resolution?.set(w, h);
  };

  clearGroup() {
    for (let i = this.group.children.length - 1; i >= 0; i--) {
      const o = this.group.children[i];
      this.group.remove(o);
      o.geometry?.dispose?.();
      o.material?.dispose?.();
    }
    this.cutMesh = this.rapidMesh = this.tip = null;
  }

  setData(data, opts = {}) {
    this.data = data;
    this.playT = 0;
    this.playing = false;
    this.map = opts.axis === 'lathe' ? toThreeLathe : toThree;
    this.clearGroup();

    const total = data.stats.minutes || 1;
    const cutPos = [], cutT = [];
    const rapPos = [], rapT = [];
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    let acc = 0;

    const grow = (p) => {
      for (let i = 0; i < 3; i++) {
        if (p[i] < mn[i]) mn[i] = p[i];
        if (p[i] > mx[i]) mx[i] = p[i];
      }
    };

    for (const s of data.segments) {
      const t0 = acc / total;
      acc += s.minutes;
      const t1 = Math.min(1, acc / total);
      const a = this.map(s.p0), b = this.map(s.p1);
      grow(a); grow(b);
      if (s.rapid) {
        rapPos.push(a[0], a[1], a[2], b[0], b[1], b[2]);
        rapT.push(t0, t1);
      } else {
        cutPos.push(a[0], a[1], a[2], b[0], b[1], b[2]);
        cutT.push(t0, t1);
      }
    }
    const bounds = isFinite(mn[0]) ? { min: mn, max: mx } : { min: [0, 0, 0], max: [10, 10, 10] };

    this.cutTimes = new Float32Array(cutT);
    this.rapTimes = new Float32Array(rapT);
    this.cutMesh = this.makeLines(cutPos, cutT, COLORS.cutBase, 2.2);
    this.rapidMesh = this.makeLines(rapPos, rapT, COLORS.rapidBase, 1.5);

    const dim = Math.max(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2], 1);
    const r = Math.max(0.6, dim * 0.012);
    this.tip = new THREE.Mesh(
      new THREE.SphereGeometry(r, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xffffff })
    );
    this.tip.visible = false;
    this.group.add(this.tip);

    /* тонкая рамка габаритов — ориентир в пространстве */
    const box = new THREE.Box3(
      new THREE.Vector3(bounds.min[0], bounds.min[1], bounds.min[2]),
      new THREE.Vector3(bounds.max[0], bounds.max[1], bounds.max[2])
    );
    this.boundsHelper = new THREE.Box3Helper(box, new THREE.Color(0x2c3740));
    this.boundsHelper.material.transparent = true;
    this.boundsHelper.material.opacity = 0.9;
    this.group.add(this.boundsHelper);

    this.fitCamera(bounds);
    this.applyProgress(0);
  }

  makeLines(pos, times, baseHex, width) {
    if (!pos.length) return null;
    const geo = new LineSegmentsGeometry();
    geo.setPositions(pos);

    const n = times.length;
    const base = new THREE.Color(baseHex);
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      col[i * 3] = base.r; col[i * 3 + 1] = base.g; col[i * 3 + 2] = base.b;
    }
    geo.setColors(col);

    const mat = new LineMaterial({
      linewidth: width,
      vertexColors: true,
      transparent: true,
      opacity: 1,
    });
    mat.resolution.set(this.el.clientWidth || 800, this.el.clientHeight || 480);

    const ls = new LineSegments2(geo, mat);
    ls.userData.colorBuffer = geo.attributes.instanceColorStart.data;
    ls.userData.baseColor = base;
    ls.userData.colCount = n;
    this.group.add(ls);
    return ls;
  }

  fitCamera(bounds) {
    const cx = (bounds.min[0] + bounds.max[0]) / 2;
    const cy = (bounds.min[1] + bounds.max[1]) / 2;
    const cz = (bounds.min[2] + bounds.max[2]) / 2;
    const maxDim = Math.max(
      bounds.max[0] - bounds.min[0],
      bounds.max[1] - bounds.min[1],
      bounds.max[2] - bounds.min[2],
      1
    );

    this.center = new THREE.Vector3(cx, cy, cz);
    const fov = (this.camera.fov * Math.PI) / 180;
    const dist = (maxDim / 2 / Math.tan(fov / 2)) * 1.55;
    this.defaultDist = dist;

    this.camera.near = Math.max(dist / 500, 0.01);
    this.camera.far = dist * 12;
    this.camera.updateProjectionMatrix();
    this.setView('iso');
  }

  setView(name) {
    if (!this.center) return;
    const c = this.center, d = this.defaultDist;
    const pos = {
      iso:   [c.x + d * 0.72, c.y + d * 0.55, c.z + d * 0.55],
      front: [c.x, c.y, c.z + d],
      side:  [c.x + d, c.y, c.z],
      top:   [c.x, c.y + d, c.z],
    }[name];
    if (!pos) return;
    this.camera.position.set(pos[0], pos[1], pos[2]);
    this.controls.target.copy(c);
    this.controls.update();
  }

  setProgress(t) {
    this.playT = Math.max(0, Math.min(1, t));
    this.applyProgress(this.playT);
  }

  /* перекраска: пройденные участки — акцентом, впереди — приглушённые */
  paint(mesh, times, pastHex) {
    if (!mesh) return;
    const buf = mesh.userData.colorBuffer;
    const arr = buf.array;
    const n = mesh.userData.colCount; // число концов (2 на сегмент)
    const past = new THREE.Color(pastHex);
    const base = mesh.userData.baseColor;
    /* до запуска и в конце — вся траектория одним ярким цветом; в процессе
       пройденная часть — ярче, впереди — приглушённая */
    const full = this.playT <= 0 || this.playT >= 1;
    const lim = this.playT;
    for (let i = 0; i < n; i++) {
      const c = (full || times[i] <= lim + 1e-9) ? past : base;
      arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b;
    }
    buf.needsUpdate = true;
  }

  applyProgress(t) {
    if (!this.data) return;
    if (this.rapidMesh) this.rapidMesh.visible = this.showRapid;
    this.paint(this.cutMesh, this.cutTimes, COLORS.cutPast);
    if (this.showRapid) this.paint(this.rapidMesh, this.rapTimes, COLORS.rapidPast);

    if (this.tip) {
      const p = this.pointAt(t);
      this.tip.visible = !!p && t > 0 && t < 1;
      if (p && this.tip.visible) this.tip.position.set(p[0], p[1], p[2]);
    }
  }

  /* положение инструмента на доле времени t (в координатах Three) */
  pointAt(t) {
    const segs = this.data?.segments;
    if (!segs || !segs.length) return null;
    const total = this.data.stats.minutes || 1;
    const target = total * t;
    let acc = 0;
    for (const s of segs) {
      if (acc + s.minutes >= target) {
        const f = s.minutes > 0 ? (target - acc) / s.minutes : 1;
        const p = [
          s.p0[0] + (s.p1[0] - s.p0[0]) * f,
          s.p0[1] + (s.p1[1] - s.p0[1]) * f,
          s.p0[2] + (s.p1[2] - s.p0[2]) * f,
        ];
        return this.map(p);
      }
      acc += s.minutes;
    }
    return this.map(segs[segs.length - 1].p1);
  }

  play() {
    if (this.playT >= 1) this.playT = 0;
    this.playing = true;
    this.animFrom = this.playT;
    this.animStart = performance.now();
  }

  pause() { this.playing = false; }

  setSpeed(x) { this.speed = x; }

  animate = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.animate);
    if (this.playing && this.data) {
      const durMs = 24000 / (this.speed || 1);
      const dt = (performance.now() - this.animStart) / durMs;
      const t = Math.min(1, this.animFrom + dt);
      this.setProgress(t);
      if (t >= 1) {
        this.playing = false;
        this.el.dispatchEvent(new CustomEvent('gcode:ended', { bubbles: true }));
      }
      this.el.dispatchEvent(new CustomEvent('gcode:progress', { bubbles: true, detail: { t } }));
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    this.clearGroup();
    this.controls?.dispose();
    this.renderer?.dispose();
    this.renderer?.domElement?.remove();
  }
}

/* ── Автоинициализация: ленивая загрузка по клику ─────────── */

const SOURCE_CACHE = new Map();

function loadSource(url) {
  if (!SOURCE_CACHE.has(url)) {
    SOURCE_CACHE.set(url, fetch(url).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    }));
  }
  return SOURCE_CACHE.get(url);
}

function fillStats(card, stats) {
  const set = (k, v) => {
    const el = card.querySelector(`[data-gcode-stat="${k}"]`);
    if (el) el.textContent = v;
  };
  set('cut', fmtLen(stats.cutLen));
  set('rapid', fmtLen(stats.rapidLen));
  set('time', fmtTime(stats.minutes));
  set('segs', String(stats.count));
  set('arcs', stats.arcCount ? String(stats.arcCount) : '—');
}

function initCard(card) {
  const container = card.querySelector('[data-gcode-stage]');
  const url = card.dataset.gcodeSrc;
  if (!container || !url || container.dataset.inited) return;
  container.dataset.inited = '1';

  const viewer = new PathViewer(container, { ariaLabel: card.dataset.gcodeAria || '' });
  card._viewer = viewer;

  const playBtn = card.querySelector('[data-gcode-play]');
  const slider = card.querySelector('[data-gcode-slider]');
  const timeEl = card.querySelector('[data-gcode-time]');
  const speedBtns = card.querySelectorAll('[data-gcode-speed]');
  const rapidBtn = card.querySelector('[data-gcode-rapid]');
  const viewBtns = card.querySelectorAll('[data-gcode-view]');

  const setPlayLabel = (playing) => {
    if (!playBtn) return;
    playBtn.textContent = playing ? 'Пауза' : 'Пуск';
    playBtn.classList.toggle('is-active', playing);
  };

  const syncSlider = () => {
    if (slider) slider.value = String(Math.round(viewer.playT * 1000));
    if (timeEl) {
      const min = (viewer.data?.stats?.minutes || 0) * viewer.playT;
      timeEl.textContent = fmtTime(min);
    }
  };

  card.addEventListener('gcode:progress', syncSlider);
  card.addEventListener('gcode:ended', () => { setPlayLabel(false); syncSlider(); });

  const load = (sourceUrl, xMode, aria, axis) => {
    viewer.setStatus('Загрузка программы…');
    return loadSource(sourceUrl).then((text) => {
      const data = parseGCode(text, { xMode });
      viewer.setData(data, { axis });
      viewer.opts.ariaLabel = aria || '';
      viewer.renderer?.domElement?.setAttribute('aria-label', aria || 'Траектория управляющей программы');
      viewer.setStatus('');
      card.classList.add('is-loaded');
      fillStats(card, data.stats);
      card.querySelectorAll('[data-gcode-tools]').forEach((el) => { el.hidden = false; });
      card.dispatchEvent(new CustomEvent('gcode:loaded', { bubbles: true, detail: { data } }));
      syncSlider();
    }).catch((e) => {
      console.error(e);
      viewer.setStatus('Не удалось загрузить программу', true);
    });
  };

  viewer.init()
    .then(() => { viewer.onResize(); })
    .then(() => load(url, card.dataset.xMode === 'dia' ? 'dia' : 'abs', card.dataset.gcodeAria, card.dataset.axis || ''));

  playBtn?.addEventListener('click', () => {
    if (viewer.playing) { viewer.pause(); setPlayLabel(false); }
    else { viewer.play(); setPlayLabel(true); }
  });

  slider?.addEventListener('input', () => {
    viewer.pause();
    setPlayLabel(false);
    viewer.setProgress(Number(slider.value) / 1000);
    syncSlider();
  });

  speedBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      speedBtns.forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      viewer.setSpeed(Number(btn.dataset.gcodeSpeed) || 1);
    });
  });

  if (rapidBtn) {
    rapidBtn.classList.toggle('is-active', viewer.showRapid);
    rapidBtn.addEventListener('click', () => {
      viewer.showRapid = !viewer.showRapid;
      rapidBtn.classList.toggle('is-active', viewer.showRapid);
      viewer.applyProgress(viewer.playT);
    });
  }

  viewBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      viewBtns.forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      viewer.setView(btn.dataset.gcodeView);
    });
  });

  card.querySelector('[data-gcode-reset]')?.addEventListener('click', () => {
    viewer.pause();
    setPlayLabel(false);
    viewer.setProgress(0);
    viewer.setView('iso');
    syncSlider();
  });

  /* вкладки: другая программа в том же просмотрщике */
  const tabs = card.querySelectorAll('[data-gcode-model]');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      if (tab.classList.contains('is-active')) return;
      tabs.forEach((t) => { t.classList.remove('is-active'); t.setAttribute('aria-selected', 'false'); });
      tab.classList.add('is-active');
      tab.setAttribute('aria-selected', 'true');

      viewer.pause();
      setPlayLabel(false);
      card.dataset.gcodeSrc = tab.dataset.gcodeModel;
      card.dataset.xMode = tab.dataset.xMode || '';
      card.dataset.axis = tab.dataset.axis || '';
      card.dataset.gcodeAria = tab.dataset.gcodeAria || '';
      if (slider) slider.value = '0';
      if (timeEl) timeEl.textContent = '00:00';
      load(tab.dataset.gcodeModel, tab.dataset.xMode === 'dia' ? 'dia' : 'abs', tab.dataset.gcodeAria, tab.dataset.axis || '');
    });
  });
}

function bootGcode() {
  document.querySelectorAll('[data-gcode-card]').forEach((card) => {
    const trigger = card.querySelector('[data-gcode-start]');
    const stage = card.querySelector('[data-gcode-stage]');
    if (!trigger || !stage) return;

    /* вкладки до запуска: меняем подпись-подсказку и активную программу */
    const preTabs = card.querySelectorAll('[data-gcode-model]');
    preTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        if (!stage.dataset.inited) {
          preTabs.forEach((t) => { t.classList.remove('is-active'); t.setAttribute('aria-selected', 'false'); });
          tab.classList.add('is-active');
          tab.setAttribute('aria-selected', 'true');
          card.dataset.gcodeSrc = tab.dataset.gcodeModel;
          card.dataset.xMode = tab.dataset.xMode || '';
          card.dataset.axis = tab.dataset.axis || '';
          card.dataset.gcodeAria = tab.dataset.gcodeAria || '';
          const note = card.querySelector('[data-gcode-hint]');
          if (note && tab.dataset.hint) note.textContent = tab.dataset.hint;
        }
      });
    });

    trigger.addEventListener('click', () => {
      trigger.hidden = true;
      stage.hidden = false;
      card.classList.add('is-open');
      requestAnimationFrame(() => requestAnimationFrame(() => initCard(card)));
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootGcode);
} else {
  bootGcode();
}

export { PathViewer, initCard, bootGcode };
