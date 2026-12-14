/* MADFORGE · разбор управляющих программ (ISO G-код) — без зависимостей.
   Модуль чисто вычислительный: им пользуются и просмотрщик gcode.js,
   и офлайн-скрипты (превью).

   Поддерживается:
     движение    G0 (быстрый ход), G1 (линейная), G2/G3 (дуги: I/J/K или R)
     плоскость   G17 (XY), G18 (ZX), G19 (YZ)
     единицы     G20 (дюймы), G21 (мм)
     координаты  G90 (абсолютные), G91 (относительные), G92 (установка нуля)
     подача      F; G94/G98 — мм/мин, G95/G99 — мм/об (нужны обороты S)
     пауза       G4 P… (секунды)
     прочее      S (обороты), T (инструмент), M (игнорируются; M2/M30 — конец)
     комментарии «( … )» и «; … …»

   Внутри всё в миллиметрах. Параметр xMode: 'dia' — координата X задана
   диаметром (токарная обработка), в расчёт берётся радиус X/2. Значения R, I, K
   при этом не масштабируются — как на стойках ЧПУ.
*/

const AXES = ['x', 'y', 'z'];
const IDX = { x: 0, y: 1, z: 2 };

/* плоскости: (a, b) — координаты внутри плоскости (правая тройка a×b=c),
   offs — смещения центра дуги в порядке [a, b] */
const PLANES = {
  17: { a: 'x', b: 'y', c: 'z', offs: ['i', 'j'] },
  18: { a: 'z', b: 'x', c: 'y', offs: ['k', 'i'] },
  19: { a: 'y', b: 'z', c: 'x', offs: ['j', 'k'] },
};

export function parseGCode(text, opts = {}) {
  const xMode = opts.xMode === 'dia' ? 0.5 : 1;
  const rapidRate = opts.rapidRate > 0 ? opts.rapidRate : 12000; // мм/мин, оценка для G0
  const defaultFeed = opts.defaultFeed > 0 ? opts.defaultFeed : 500; // мм/мин, если F не задана
  const arcChord = opts.arcChord > 0 ? opts.arcChord : 1.2; // максимальная хорда дуги, мм

  let state = [0, 0, 0];
  let motion = 0;        // 0 — G0 (по умолчанию), 1 — G1, 2 — G2, 3 — G3
  let plane = 17;
  let unit = 1;          // 1 — мм, 25.4 — дюйм
  let absMode = true;    // G90
  let feedMode = 'min';  // 'min' — мм/мин, 'rev' — мм/об
  let feed = 0;          // F в единицах программы
  let spindle = 0;       // S, об/мин
  let dwellMin = 0;      // паузы G4

  const segments = [];
  const stats = {
    cutLen: 0, rapidLen: 0, arcCount: 0,
    minutes: 0, count: 0, feedChanges: 0,
    min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity],
  };

  const feedRate = () => {
    if (feed <= 0) return defaultFeed;
    const base = feed * unit; // мм или мм/об
    if (feedMode === 'rev') return spindle > 0 ? base * spindle : base * 60; // без S — считаем как мин⁻¹
    return base;
  };

  const noteBounds = (p) => {
    for (let i = 0; i < 3; i++) {
      if (p[i] < stats.min[i]) stats.min[i] = p[i];
      if (p[i] > stats.max[i]) stats.max[i] = p[i];
    }
  };

  function pushSeg(p0, p1, rapid) {
    const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-9)) return;
    const rate = rapid ? rapidRate : feedRate();
    const minutes = len / rate;
    segments.push({ p0: [p0[0], p0[1], p0[2]], p1: [p1[0], p1[1], p1[2]], rapid, len, minutes });
    stats.count++;
    stats.minutes += minutes;
    if (rapid) stats.rapidLen += len; else stats.cutLen += len;
    noteBounds(p0); noteBounds(p1);
  }

  /* дуга: возвращает список точек (без стартовой, включая конечную) */
  function arcPoints(start, end, cw, planeDef, words) {
    const ai = IDX[planeDef.a], bi = IDX[planeDef.b], ci = IDX[planeDef.c];
    const sa = start[ai], sb = start[bi];
    const ea = end[ai], eb = end[bi];
    const rWord = words.R;
    let ca, cb;

    if (rWord !== undefined) {
      const dx = ea - sa, dy = eb - sb;
      const d = Math.hypot(dx, dy);
      if (d < 1e-9) return null; // полная окружность возможна только через I/J/K
      let R = rWord * unit;
      const absR = Math.abs(R);
      if (absR < d / 2) R = (R < 0 ? -1 : 1) * (d / 2); // вырожденная дуга → полуокружность
      const h = Math.sqrt(Math.max(0, absR * absR - (d / 2) * (d / 2)));
      const mx = (sa + ea) / 2, my = (sb + eb) / 2;
      const nx = -dy / d, ny = dx / d; // левая нормаль к ходу
      const s = (cw ? -1 : 1) * (R < 0 ? -1 : 1);
      ca = mx + nx * h * s;
      cb = my + ny * h * s;
    } else {
      const oa = (words[planeDef.offs[0].toUpperCase()] || 0) * unit;
      const ob = (words[planeDef.offs[1].toUpperCase()] || 0) * unit;
      if (!oa && !ob) return null;
      ca = sa + oa;
      cb = sb + ob;
    }

    const r0 = Math.hypot(sa - ca, sb - cb);
    if (r0 < 1e-9) return null;
    const a0 = Math.atan2(sb - cb, sa - ca);
    const a1 = Math.atan2(eb - cb, ea - ca);
    const full = Math.hypot(ea - sa, eb - sb) < 1e-7;

    let delta = a1 - a0;
    if (full) {
      delta = cw ? -2 * Math.PI : 2 * Math.PI;
    } else if (cw) {
      if (delta >= -1e-9) delta -= 2 * Math.PI;
    } else {
      if (delta <= 1e-9) delta += 2 * Math.PI;
    }

    let step = Math.PI / 9; // не больше 20° на сегмент
    if (2 * r0 > arcChord) step = Math.min(step, 2 * Math.asin(arcChord / (2 * r0)));
    const n = Math.max(2, Math.min(720, Math.ceil(Math.abs(delta) / step)));

    const c0 = start[ci], c1 = end[ci];
    const pts = [];
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const ang = a0 + delta * t;
      const p = [0, 0, 0];
      p[ai] = ca + r0 * Math.cos(ang);
      p[bi] = cb + r0 * Math.sin(ang);
      p[ci] = c0 + (c1 - c0) * t;
      if (i === n) { p[ai] = ea; p[bi] = eb; p[ci] = c1; }
      pts.push(p);
    }
    return pts;
  }

  const lines = String(text).replace(/\r/g, '').split('\n');
  let ended = false;

  for (let li = 0; li < lines.length && !ended; li++) {
    let line = lines[li].replace(/\([^)]*\)/g, ' ').replace(/;.*$/, ' ');
    if (!line.trim() || /%/.test(line)) continue;

    const words = {};
    const gcodes = [];
    const re = /([A-Za-z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/g;
    let m;
    while ((m = re.exec(line))) {
      const k = m[1].toUpperCase(), v = parseFloat(m[2]);
      if (!isFinite(v)) continue;
      if (k === 'G') gcodes.push(v);
      else if (k === 'M') { if (v === 2 || v === 30) ended = true; }
      else if (k in words) words[k] = v;
      else words[k] = v;
    }

    /* сначала модальные команды строки */
    for (const g of gcodes) {
      switch (g) {
        case 0: motion = 0; break;
        case 1: motion = 1; break;
        case 2: motion = 2; break;
        case 3: motion = 3; break;
        case 17: case 18: case 19: plane = g; break;
        case 20: unit = 25.4; break;
        case 21: unit = 1; break;
        case 90: absMode = true; break;
        case 91: absMode = false; break;
        case 94: case 98: feedMode = 'min'; break;
        case 95: case 99: feedMode = 'rev'; break;
        case 92: {
          /* установка нуля: текущее положение = заданным координатам */
          for (const ax of AXES) {
            const w = words[ax.toUpperCase()];
            if (w === undefined) continue;
            state[IDX[ax]] = w * unit * (ax === 'x' ? xMode : 1);
          }
          break;
        }
        default: break; // G4, G28, G40…G59, G43, G49 и т. п. — без влияния на траекторию
      }
    }

    if (words.S !== undefined) spindle = words.S;
    if (words.F !== undefined) { feed = words.F; stats.feedChanges++; }
    if (gcodes.includes(4) && words.P !== undefined) dwellMin += words.P / 60;

    /* есть ли координаты движения */
    const hasAxis = words.X !== undefined || words.Y !== undefined || words.Z !== undefined;
    if (!hasAxis) continue;

    const target = [state[0], state[1], state[2]];
    for (const ax of AXES) {
      const w = words[ax.toUpperCase()];
      if (w === undefined) continue;
      const k = unit * (ax === 'x' ? xMode : 1);
      target[IDX[ax]] = absMode ? w * k : state[IDX[ax]] + w * k;
    }

    if (motion === 2 || motion === 3) {
      const pts = arcPoints(state, target, motion === 2, PLANES[plane] || PLANES[17], words);
      if (!pts) {
        pushSeg(state, target, false);
      } else {
        stats.arcCount++;
        let prev = state;
        for (const p of pts) { pushSeg(prev, p, false); prev = p; }
      }
    } else {
      pushSeg(state, target, motion === 0);
    }
    state = target;
  }

  stats.minutes += dwellMin;

  if (!isFinite(stats.min[0])) {
    stats.min = [0, 0, 0];
    stats.max = [0, 0, 0];
  }

  return {
    segments,
    stats,
    end: state,
  };
}

/* удобные форматтеры для интерфейса */
export function fmtLen(mm) {
  if (mm < 995) return `${Math.round(mm)} мм`;
  return `${(mm / 1000).toFixed(2).replace('.', ',')} м`;
}

export function fmtTime(min) {
  const s = Math.max(0, Math.round(min * 60));
  const m = Math.floor(s / 60), r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}
