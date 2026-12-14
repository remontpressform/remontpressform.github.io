/* MADFORGE · 3D viewer
   Локальный Three.js, без CDN. Загружается лениво по клику на [data-viewer]. */

const THREE_URL = './vendor/three/three.module.min.js';
const GLTF_URL  = './vendor/three/GLTFLoader.js';
const ORBIT_URL = './vendor/three/OrbitControls.js';

const COLORS = {
  bg:       0x14191c,
  metal:    0xb8c4cc,
  metalDark:0x8a99a3,
  accent:   0xff9046,
  edge:     0x1a2227,
};

let THREE, GLTFLoader, OrbitControls, libsPromise;

function loadLibs() {
  if (!libsPromise) {
    libsPromise = Promise.all([
      import(THREE_URL),
      import(GLTF_URL),
      import(ORBIT_URL),
    ]).then(([t, g, o]) => {
      THREE = t;
      GLTFLoader = g.GLTFLoader;
      OrbitControls = o.OrbitControls;
    });
  }
  return libsPromise;
}

/* ── Один просмотрщик ─────────────────────────────────────── */

class ModelViewer {
  constructor(container, opts = {}) {
    this.el = container;
    this.opts = opts;
    this.disposed = false;
    this.ready = false;
    this.showEdges = false;
    this.explode = 0;
    this.wire = false;

    this.canvasWrap = container.querySelector('[data-viewer-canvas]') || container;
    this.statusEl   = container.querySelector('[data-viewer-status]');
    this.meshStore  = [];
    this.baseZ      = new Map();
    this.bbox       = null;
    /* ракурс камеры по умолчанию: изометрия сверху; data-cam="x,y,z" переопределяет */
    this.camDir     = this.parseCam(opts.camDir) || [0.72, 0.55, 0.55];
  }

  parseCam(str) {
    if (!str) return null;
    const v = String(str).split(',').map(Number);
    if (v.length !== 3 || v.some((n) => !isFinite(n)) || !v.some((n) => n !== 0)) return null;
    return v;
  }

  setStatus(text, isError = false) {
    if (!this.statusEl) return;
    this.statusEl.textContent = text;
    this.statusEl.classList.toggle('is-error', isError);
    this.statusEl.hidden = !text;
  }

  async init(url) {
    await loadLibs();
    if (this.disposed) return;

    const w = this.canvasWrap.clientWidth || 800;
    const h = this.canvasWrap.clientHeight || 480;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.renderer.domElement.setAttribute('aria-label', this.opts.ariaLabel || '3D-модель');
    this.renderer.domElement.setAttribute('role', 'img');
    this.renderer.domElement.tabIndex = 0;
    this.canvasWrap.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(COLORS.bg);

    this.camera = new THREE.PerspectiveCamera(38, w / h, 0.1, 5000);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.75;
    this.controls.zoomSpeed = 0.9;
    this.controls.panSpeed = 0.7;
    this.controls.minDistance = 10;
    this.controls.maxDistance = 4000;

    /* свет: ключевой сверху-слева, заполняющий, контровой */
    const key = new THREE.DirectionalLight(0xffffff, 2.6);
    key.position.set(-1.2, 1.6, 1.1);
    this.scene.add(key);

    const fill = new THREE.DirectionalLight(0xbcd0dc, 1.1);
    fill.position.set(1.4, 0.4, 0.9);
    this.scene.add(fill);

    const rim = new THREE.DirectionalLight(0xffb98a, 1.2);
    rim.position.set(0.2, -1.1, -1.2);
    this.scene.add(rim);

    this.scene.add(new THREE.HemisphereLight(0xcfe2ec, 0x1a2227, 0.55));

    this.loadModel(url);
    this.animate();

    window.addEventListener('resize', this.onResize);
    this.onResize();
    this.ready = true;
  }

  onResize = () => {
    if (this.disposed || !this.renderer) return;
    const w = this.canvasWrap.clientWidth;
    const h = this.canvasWrap.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  };

  loadModel(url) {
    this.setStatus(this.opts.loadingText || 'Загрузка модели…');
    const loader = new GLTFLoader();
    const token = (this._loadToken = (this._loadToken || 0) + 1);
    loader.load(
      url,
      (gltf) => {
        if (this.disposed || token !== this._loadToken) return;
        this.root = gltf.scene;

        /* материал: матовый металл сайта */
        this.root.traverse((o) => {
          if (!o.isMesh) return;
          /* подстраховка: без нормалей освещение даёт чёрный цвет */
          if (!o.geometry.attributes.normal) {
            o.geometry.computeVertexNormals();
          }
          const mat = new THREE.MeshStandardMaterial({
            color: COLORS.metal,
            metalness: 0.45,
            roughness: 0.5,
            /* CAD-вид: плоские грани без «мыла» по сглаженным нормалям */
            flatShading: true,
          });
          o.material = mat;
          o.userData.baseZ = o.position.z;
          o.userData.basePos = o.position.clone();
          this.meshStore.push(o);
        });

        this.scene.add(this.root);
        this.fitCamera();
        this.root.updateMatrixWorld(true);
        this.buildEdges();
        this.setStatus('');
        this.el.classList.add('is-ready');
        this.el.dispatchEvent(new CustomEvent('viewer:ready', { bubbles: true }));
      },
      (ev) => {
        if (ev.total) {
          const pct = Math.round((ev.loaded / ev.total) * 100);
          this.setStatus(`Загрузка ${pct}%`);
        }
      },
      (err) => {
        if (token !== this._loadToken) return;
        console.error('viewer load error', err);
        this.setStatus('Не удалось загрузить модель', true);
      }
    );
  }

  /* загрузка другой модели в тот же просмотрщик */
  load(url, opts) {
    if (!this.scene) return;
    if (opts && 'camDir' in opts) {
      this.opts.camDir = opts.camDir;
      this.camDir = this.parseCam(opts.camDir) || [0.72, 0.55, 0.55];
    }
    if (this.root) {
      this.scene.remove(this.root);
      this.meshStore.forEach((m) => {
        m.geometry?.dispose?.();
        m.material?.dispose?.();
      });
      this.meshStore = [];
    }
    if (this.edgeGroup) {
      this.scene.remove(this.edgeGroup);
      this.edgeGroup.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
      this.edgeGroup = null;
    }
    this.showEdges = false;
    this.explode = 0;
    this.el.classList.remove('is-ready');
    this.loadModel(url);
  }

  fitCamera() {
    const box = new THREE.Box3().setFromObject(this.root);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    this.bbox = box;
    this.center = center;

    const maxDim = Math.max(size.x, size.y, size.z);
    const fov = this.camera.fov * Math.PI / 180;
    const dist = (maxDim / 2) / Math.tan(fov / 2) * 1.55;

    this.defaultDist = dist;
    this.camera.position.set(
      center.x + dist * this.camDir[0],
      center.y + dist * this.camDir[1],
      center.z + dist * this.camDir[2]
    );
    this.camera.near = Math.max(dist / 500, 0.01);
    this.camera.far = dist * 12;
    this.camera.updateProjectionMatrix();

    this.controls.target.copy(center);
    this.controls.update();
  }

  /* ── Рёбра: LineSegments по EdgesGeometry ── */
  buildEdges() {
    this.edgeGroup = new THREE.Group();
    this.edgeGroup.name = 'edges';
    for (const mesh of this.meshStore) {
      const geo = new THREE.EdgesGeometry(mesh.geometry, 28);
      const mat = new THREE.LineBasicMaterial({ color: COLORS.accent, transparent: true, opacity: 0.55 });
      const lines = new THREE.LineSegments(geo, mat);
      lines.applyMatrix4(mesh.matrixWorld);
      lines.visible = false;
      mesh.userData.edgeLines = lines;
      this.edgeGroup.add(lines);
    }
    this.scene.add(this.edgeGroup);
  }

  toggleEdges(on) {
    this.showEdges = on;
    const visible = on && this.explode < 0.001;
    for (const m of this.meshStore) {
      if (m.userData.edgeLines) m.userData.edgeLines.visible = visible;
    }
  }

  /* ── Прозрачность ── */
  setOpacity(alpha) {
    for (const m of this.meshStore) {
      m.material.transparent = alpha < 0.999;
      m.material.opacity = alpha;
      m.material.depthWrite = alpha >= 0.999;
      m.material.needsUpdate = true;
    }
  }

  /* ── Разнесение по Y (вверх, Three.js Y-up) ──
     Вершины GLB лежат в мировых координатах, position узлов = 0,
     поэтому опорную высоту считаем по центру геометрии каждого меша. */
  setExplode(k) {
    this.explode = k;
    if (!this.meshStore.length || !this.bbox) return;
    const y0 = this.bbox.min.y;
    const span = this.bbox.max.y - this.bbox.min.y || 1;

    for (const m of this.meshStore) {
      if (!m.userData.basePos) m.userData.basePos = m.position.clone();
      m.geometry.computeBoundingBox();
      const gb = m.geometry.boundingBox;
      const cy = (gb.min.y + gb.max.y) / 2;
      const t = (cy - y0) / span;
      m.position.y = m.userData.basePos.y + span * k * 0.3 * t;
    }
    if (this.edgeGroup) {
      /* рёбра копируют матрицу меша — при разнесении просто скрываем */
      this.edgeGroup.children.forEach((l) => {
        l.visible = this.showEdges && k < 0.001;
      });
    }
  }

  /* ── Стандартные виды ── */
  setView(name) {
    if (!this.center) return;
    const c = this.center, d = this.defaultDist;
    const pos = {
      front: [c.x, c.y, c.z + d],
      back:  [c.x, c.y, c.z - d],
      top:   [c.x, c.y + d, c.z],
      bottom:[c.x, c.y - d, c.z],
      iso:   [c.x + d * this.camDir[0], c.y + d * this.camDir[1], c.z + d * this.camDir[2]],
      side:  [c.x + d, c.y, c.z],
    }[name];
    if (!pos) return;
    this.camera.position.set(...pos);
    this.controls.target.copy(c);
    this.controls.update();
  }

  reset() {
    this.setView('iso');
    this.setExplode(0);
    this.toggleEdges(false);
    this.setOpacity(1);
  }

  animate = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    this.controls?.dispose();
    this.renderer?.dispose();
    this.renderer?.domElement?.remove();
    this.scene?.traverse((o) => {
      o.geometry?.dispose?.();
      if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose?.());
      else o.material?.dispose?.();
    });
  }
}

/* ── Автоинициализация: ленивая загрузка по клику ─────────── */

function initCard(card) {
  const url = card.dataset.src;
  const container = card.querySelector('[data-viewer]');
  if (!url || !container || container.dataset.inited) return;
  container.dataset.inited = '1';

  const viewer = new ModelViewer(container, {
    ariaLabel: card.dataset.aria || '3D-модель',
    camDir: card.dataset.cam || '',
  });
  viewer.init(url).catch((e) => {
    console.error(e);
    viewer.setStatus('Не удалось инициализировать просмотрщик', true);
  });

  /* кнопки управления */
  const bind = (sel, fn) => {
    card.querySelectorAll(sel).forEach((btn) => {
      btn.addEventListener('click', () => {
        fn(btn);
        card.querySelectorAll(sel).forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
      });
    });
  };

  bind('[data-view]', (b) => viewer.setView(b.dataset.view));

  const edgeBtn = card.querySelector('[data-toggle="edges"]');
  if (edgeBtn) edgeBtn.addEventListener('click', () => {
    viewer.toggleEdges(!viewer.showEdges);
    edgeBtn.classList.toggle('is-active', viewer.showEdges);
  });

  const transpBtn = card.querySelector('[data-toggle="transparent"]');
  if (transpBtn) transpBtn.addEventListener('click', () => {
    const on = !transpBtn.classList.contains('is-active');
    transpBtn.classList.toggle('is-active', on);
    viewer.setOpacity(on ? 0.42 : 1);
  });

  const expBtn = card.querySelector('[data-toggle="explode"]');
  if (expBtn) {
    /* состояние берём из вьюера: его сбрасывают «Сброс» и смена вкладки */
    expBtn.addEventListener('click', () => {
      const on = viewer.explode < 0.001;
      viewer.setExplode(on ? 1 : 0);
      expBtn.classList.toggle('is-active', on);
    });
  }

  const resetBtn = card.querySelector('[data-toggle="reset"]');
  if (resetBtn) resetBtn.addEventListener('click', () => {
    viewer.reset();
    card.querySelectorAll('[data-toggle]:not([data-toggle="reset"])')
      .forEach((b) => b.classList.remove('is-active'));
  });

  /* показываем панель инструментов */
  const tools = card.querySelector('[data-viewer-tools]');
  if (tools) tools.hidden = false;

  /* вкладки: переключение модели */
  const tabs = card.querySelectorAll('[data-model]');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      if (tab.classList.contains('is-active')) return;
      tabs.forEach((t) => {
        t.classList.remove('is-active');
        t.setAttribute('aria-selected', 'false');
      });
      tab.classList.add('is-active');
      tab.setAttribute('aria-selected', 'true');

      const url = tab.dataset.model;
      if (url) viewer.load(url, { camDir: tab.dataset.cam || '' });

      /* сбрасываем визуальные состояния кнопок toggle */
      card.querySelectorAll('[data-toggle]').forEach((b) => b.classList.remove('is-active'));
      /* разнесение отключается атрибутом data-explode="0" на вкладке */
      const exp = card.querySelector('[data-toggle="explode"]');
      if (exp) exp.disabled = tab.dataset.explode === '0';
    });
  });

  /* у детали без сборки разнесение не имеет смысла — data-explode="0" */
  const expBtn0 = card.querySelector('[data-toggle="explode"]');
  const activeTab0 = card.querySelector('[data-model].is-active');
  const explodeOff0 = activeTab0
    ? activeTab0.dataset.explode === '0'
    : card.dataset.explode === '0';
  if (expBtn0 && explodeOff0) expBtn0.disabled = true;

  card.dispatchEvent(new CustomEvent('viewer:initialized', { bubbles: true }));
}

function bootViewers() {
  document.querySelectorAll('[data-viewer-card]').forEach((card) => {
    const trigger = card.querySelector('[data-viewer-start]');
    const container = card.querySelector('[data-viewer]');
    if (!trigger || !container) return;

    /* вкладки до запуска: меняем постер и активную модель */
    const preTabs = card.querySelectorAll('[data-model]');
    preTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const poster = tab.dataset.poster;
        const p = card.querySelector('.viewer-poster');
        if (p && poster) p.style.backgroundImage = `url('${poster}')`;
        if (!container.dataset.inited) {
          preTabs.forEach((t) => {
            t.classList.remove('is-active');
            t.setAttribute('aria-selected', 'false');
          });
          tab.classList.add('is-active');
          tab.setAttribute('aria-selected', 'true');
          card.dataset.src = tab.dataset.model;
          card.dataset.aria = tab.dataset.aria || card.dataset.aria;
          card.dataset.cam = tab.dataset.cam || '';
        }
      });
    });

    trigger.addEventListener('click', () => {
      trigger.hidden = true;
      container.hidden = false;
      card.classList.add('is-open');
      /* даём браузеру применить размеры */
      requestAnimationFrame(() => requestAnimationFrame(() => initCard(card)));
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootViewers);
} else {
  bootViewers();
}
