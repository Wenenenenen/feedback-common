// hemisphere.js
// 半球可见域解析积分核心（与 ref/hemisphere_ref.py 逐行对应）。
// 自行实现球面多边形 Girard 立体角与 Stokes 一阶向量积分，
// 不使用任何环境遮蔽 / 现成 AO 接口。

export const EPS = 1e-12;
export const AREA_FLOOR = 1e-14;
export const NO_DIRECTION = 1e-8;

// ---------- 三元组向量 ----------
export const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const vscale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vcross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const vnorm = (a) => Math.hypot(a[0], a[1], a[2]);

export function normalize(x) {
  const n = Math.hypot(x[0], x[1], x[2]);
  if (n < EPS) return null;
  return [x[0] / n, x[1] / n, x[2] / n];
}

export function frameFromZ(z) {
  z = normalize(z);
  let ref = [0, 0, 1];
  if (Math.abs(z[2]) > 0.9) ref = [1, 0, 0];
  const e1 = normalize(vcross(ref, z));
  const e2 = vcross(z, e1);
  return [e1, e2, z];
}

function dedup(poly) {
  const out = [];
  for (const v of poly) {
    if (!out.length || vnorm(vsub(v, out[out.length - 1])) > 1e-10) out.push(v);
  }
  if (out.length > 1 && vnorm(vsub(out[0], out[out.length - 1])) <= 1e-10) {
    out.pop();
  }
  return out;
}

function arcIntersect(a, b, h) {
  const da = vdot(a, h);
  const db = vdot(b, h);
  const denom = da - db;
  if (Math.abs(denom) < 1e-15) return null;
  const t = da / denom;
  if (t < -1e-10 || t > 1 + 1e-10) return null;
  return normalize(vadd(a, vscale(vsub(b, a), t)));
}

export function clipHalfspace(poly, h, inside) {
  if (!poly.length) return [];
  const out = [];
  let s = poly[poly.length - 1];
  let ds = vdot(s, h);
  let sIn = inside ? ds >= -EPS : ds <= EPS;
  for (const e of poly) {
    const de = vdot(e, h);
    const eIn = inside ? de >= -EPS : de <= EPS;
    if (eIn) {
      if (!sIn) {
        const x = arcIntersect(s, e, h);
        if (x) out.push(x);
      }
      out.push(e);
    } else if (sIn) {
      const x = arcIntersect(s, e, h);
      if (x) out.push(x);
    }
    s = e;
    sIn = eIn;
  }
  return dedup(out);
}

export function orientCcw(poly) {
  const k = poly.length;
  if (k < 3) return poly.slice();
  const b = poly[0];
  const a = poly[k - 1];
  const c = poly[1];
  const ua = vsub(a, vscale(b, vdot(a, b)));
  const uc = vsub(c, vscale(b, vdot(c, b)));
  const sign = vdot(b, vcross(ua, uc));
  if (Math.abs(sign) < 1e-18) {
    let s = [0, 0, 0];
    for (let i = 0; i < k; i++) s = vadd(s, vcross(poly[i], poly[(i + 1) % k]));
    const cen = normalize([
      poly.reduce((t, v) => t + v[0], 0),
      poly.reduce((t, v) => t + v[1], 0),
      poly.reduce((t, v) => t + v[2], 0),
    ]);
    if (cen && vdot(s, cen) > 0) return poly.slice().reverse();
    return poly.slice();
  }
  if (sign > 0) return poly.slice().reverse();
  return poly.slice();
}

function polygonHalfspaces(poly) {
  const hs = [];
  const k = poly.length;
  for (let i = 0; i < k; i++) {
    const c = normalize(vcross(poly[i], poly[(i + 1) % k]));
    if (c) hs.push(c);
  }
  return hs;
}

export function sphericalArea(poly) {
  const k = poly.length;
  if (k < 3) return 0;
  let total = 0;
  for (let i = 0; i < k; i++) {
    const a = poly[(i - 1 + k) % k];
    const b = poly[i];
    const c = poly[(i + 1) % k];
    const ua = vsub(a, vscale(b, vdot(a, b)));
    const uc = vsub(c, vscale(b, vdot(c, b)));
    const na = vnorm(ua);
    const nc = vnorm(uc);
    if (na < EPS || nc < EPS) continue;
    let cosang = (ua[0] * uc[0] + ua[1] * uc[1] + ua[2] * uc[2]) / (na * nc);
    if (cosang > 1) cosang = 1;
    if (cosang < -1) cosang = -1;
    total += Math.acos(cosang);
  }
  return total - (k - 2) * Math.PI;
}

export function vectorIntegral(poly) {
  let total = [0, 0, 0];
  const k = poly.length;
  for (let i = 0; i < k; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % k];
    const m = normalize(vcross(a, b));
    if (!m) continue;
    let cosT = vdot(a, b);
    if (cosT > 1) cosT = 1;
    if (cosT < -1) cosT = -1;
    const theta = Math.acos(cosT);
    total = vadd(total, vscale(m, theta));
  }
  return vscale(total, 0.5);
}

function projectTriangle(p, verts) {
  const u = [];
  for (const v of verts) {
    const d = normalize([v[0] - p[0], v[1] - p[1], v[2] - p[2]]);
    if (!d) return null;
    u.push(d);
  }
  if (!normalize(vcross(u[0], u[1]))) return null;
  if (!normalize(vcross(u[1], u[2]))) return null;
  const signed = vdot(vcross(u[0], u[1]), u[2]);
  if (Math.abs(signed) < 1e-14) return null; // 共面掠过，零立体角
  if (signed < 0) return [u[0], u[2], u[1]];
  return u;
}

function clipToHemisphere(sphTri, n) {
  let poly = clipHalfspace(sphTri, n, true);
  if (poly.length < 3) return null;
  poly = orientCcw(poly);
  if (sphericalArea(poly) < AREA_FLOOR) return null;
  return poly;
}

function hemispherePolygons(n) {
  const [e1, e2, nz] = frameFromZ(n);
  const k = 16;
  const tris = [];
  for (let i = 0; i < k; i++) {
    const a = vadd(
      vscale(e1, Math.cos((2 * Math.PI * i) / k)),
      vscale(e2, Math.sin((2 * Math.PI * i) / k))
    );
    const b = vadd(
      vscale(e1, Math.cos((2 * Math.PI * (i + 1)) / k)),
      vscale(e2, Math.sin((2 * Math.PI * (i + 1)) / k))
    );
    tris.push(orientCcw([nz, a, b]));
  }
  return tris;
}

function degenerate(poly) {
  const k = poly.length;
  if (k < 3) return true;
  for (let i = 0; i < k; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % k];
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    const dz = a[2] - b[2];
    if (dx * dx + dy * dy + dz * dz < 1e-20) return true;
  }
  return false;
}

function validPolygon(poly) {
  if (!poly || degenerate(poly)) return null;
  return orientCcw(poly);
}

function subtractConvex(fragments, blocker) {
  const hs = polygonHalfspaces(blocker);
  const result = [];
  for (const frag of fragments) {
    let disjoint = false;
    for (const [hx, hy, hz] of hs) {
      let allOut = true;
      for (const v of frag) {
        if (v[0] * hx + v[1] * hy + v[2] * hz > EPS) {
          allOut = false;
          break;
        }
      }
      if (allOut) {
        disjoint = true;
        break;
      }
    }
    if (disjoint) {
      result.push(frag);
      continue;
    }
    let fullyIn = true;
    for (const [hx, hy, hz] of hs) {
      let inside = true;
      for (const v of frag) {
        if (v[0] * hx + v[1] * hy + v[2] * hz < -EPS) {
          inside = false;
          break;
        }
      }
      if (!inside) {
        fullyIn = false;
        break;
      }
    }
    if (fullyIn) continue;
    let cur = frag;
    for (const c of hs) {
      const outside = validPolygon(clipHalfspace(cur, c, false));
      if (outside) result.push(outside);
      cur = clipHalfspace(cur, c, true);
      const checked = validPolygon(cur);
      if (!checked) {
        cur = null;
        break;
      }
      cur = checked;
    }
  }
  return result;
}

export function computeProbe(p, normal, triangles) {
  const n = normalize(normal);
  p = [Number(p[0]), Number(p[1]), Number(p[2])];
  const normTri = triangles.map((t) =>
    t.v.map((v) => [Number(v[0]), Number(v[1]), Number(v[2])])
  );

  const blockers = [];
  for (const verts of normTri) {
    const sph = projectTriangle(p, verts);
    if (!sph) continue;
    const poly = clipToHemisphere(sph, n);
    if (poly) blockers.push(poly);
  }

  if (!blockers.length) {
    const omega = 2 * Math.PI;
    const integ = vscale(n, Math.PI);
    return {
      visibleRatio: 1,
      vectorIntegral: integ,
      bentNormal: n,
      omega,
      fragments: [],
      blockers,
    };
  }

  let fragments = hemispherePolygons(n);
  for (const b of blockers) {
    fragments = subtractConvex(fragments, b);
    if (!fragments.length) break;
  }

  let omega = 0;
  let integ = [0, 0, 0];
  for (let frag of fragments) {
    frag = orientCcw(frag);
    const a = sphericalArea(frag);
    if (a < AREA_FLOOR) continue;
    omega += a;
    integ = vadd(integ, vectorIntegral(frag));
  }
  const length = vnorm(integ);
  const bent = length >= NO_DIRECTION ? vscale(integ, 1 / length) : null;
  return {
    visibleRatio: omega / (2 * Math.PI),
    vectorIntegral: integ,
    bentNormal: bent,
    omega,
    fragments,
    blockers,
  };
}

export function rayHit(triangles, p, d) {
  p = [Number(p[0]), Number(p[1]), Number(p[2])];
  const dn = normalize(d);
  if (!dn) return null;
  let best = null;
  for (const tri of triangles) {
    const v0 = tri.v[0].map(Number);
    const v1 = tri.v[1].map(Number);
    const v2 = tri.v[2].map(Number);
    const e1 = vsub(v1, v0);
    const e2 = vsub(v2, v0);
    const h = vcross(dn, e2);
    const det = vdot(e1, h);
    if (Math.abs(det) < 1e-14) continue;
    const f = 1 / det;
    const s = vsub(p, v0);
    const u = f * vdot(s, h);
    if (u < -1e-10 || u > 1 + 1e-10) continue;
    const q = vcross(s, e1);
    const v = f * vdot(dn, q);
    if (v < -1e-10 || u + v > 1 + 1e-10) continue;
    const t = f * vdot(e2, q);
    if (t <= 1e-12) continue;
    if (
      !best ||
      t < best.t - 1e-12 ||
      (Math.abs(t - best.t) <= 1e-12 && tri.id < best.triangleId)
    ) {
      best = { triangleId: tri.id, t, u, v };
    }
  }
  return best;
}
