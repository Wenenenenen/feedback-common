# -*- coding: utf-8 -*-
"""解析参考实现：半球可见域立体角与一阶向量积分。

所有积分自行推导（球面多边形 Girard 角超 + Stokes 边叉公式），
不使用任何环境遮蔽接口。内部向量统一用纯 Python 三元组，
便于与网页端 JS 实现逐行对应，也避免热路径上的 numpy 标量开销。
"""
import math

EPS = 1e-12
AREA_FLOOR = 1e-14
NO_DIRECTION = 1e-8


# ---------- 三元组向量基础 ----------
def vadd(a, b):
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def vsub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def vscale(a, s):
    return (a[0] * s, a[1] * s, a[2] * s)


def vdot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def vcross(a, b):
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def vnorm(a):
    return math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2])


def normalize(x):
    n = math.sqrt(x[0] * x[0] + x[1] * x[1] + x[2] * x[2])
    if n < EPS:
        return None
    return (x[0] / n, x[1] / n, x[2] / n)


def frame_from_z(z):
    """绕单位向量 z 建立正交基 (e1, e2, z)。"""
    z = normalize(z)
    ref = (0.0, 0.0, 1.0)
    if abs(z[2]) > 0.9:
        ref = (1.0, 0.0, 0.0)
    e1 = normalize(vcross(ref, z))
    e2 = vcross(z, e1)
    return e1, e2, z


def dedup(poly):
    out = []
    for v in poly:
        if not out or vnorm(vsub(v, out[-1])) > 1e-10:
            out.append(v)
    if len(out) > 1 and vnorm(vsub(out[0], out[-1])) <= 1e-10:
        out.pop()
    return out


def arc_intersect(a, b, h):
    """大圆弧(a->b, 劣弧)与过原点平面 h（单位法向）的交点。

    用 a+t(b-a) 直线参数解，再归一化：对劣弧该点唯一落在弧上。
    弧与平面平行（含共面）时返回 None。
    """
    da = vdot(a, h)
    db = vdot(b, h)
    denom = da - db
    if abs(denom) < 1e-15:
        return None
    t = da / denom
    if t < -1e-10 or t > 1 + 1e-10:
        return None
    return normalize(vadd(a, vscale(vsub(b, a), t)))


def clip_halfspace(poly, h, inside=True):
    """Sutherland-Hodgman 球面裁剪。inside=True 保留 dot(v,h)>=-EPS 一侧。"""
    if not poly:
        return []
    out = []
    s = poly[-1]
    ds = vdot(s, h)
    s_in = (ds >= -EPS) if inside else (ds <= EPS)
    for e in poly:
        de = vdot(e, h)
        e_in = (de >= -EPS) if inside else (de <= EPS)
        if e_in:
            if not s_in:
                x = arc_intersect(s, e, h)
                if x is not None:
                    out.append(x)
            out.append(e)
        elif s_in:
            x = arc_intersect(s, e, h)
            if x is not None:
                out.append(x)
        s, s_in = e, e_in
    return dedup(out)


def orient_ccw(poly):
    """固定多边形正向（标定约定：该朝向下面积与向量积分取正号）。

    用首顶点处两条邻边切向与该顶点径向的局部混合积符号判定，
    避免大跨度多边形全局边叉和符号翻转。
    """
    k = len(poly)
    if k < 3:
        return list(poly)
    b = poly[0]
    a = poly[-1]
    c = poly[1]
    u_a = vsub(a, vscale(b, vdot(a, b)))
    u_c = vsub(c, vscale(b, vdot(c, b)))
    sign = vdot(b, vcross(u_a, u_c))
    if abs(sign) < 1e-18:  # 首顶点退化，回退到全局边叉和
        s = (0.0, 0.0, 0.0)
        for i in range(k):
            s = vadd(s, vcross(poly[i], poly[(i + 1) % k]))
        cen = normalize((sum(v[0] for v in poly),
                         sum(v[1] for v in poly),
                         sum(v[2] for v in poly)))
        if cen is not None and vdot(s, cen) > 0:
            return list(reversed(poly))
        return list(poly)
    if sign > 0:  # 标定：局部符号为负时积分取正
        return list(reversed(poly))
    return list(poly)


def polygon_halfspaces(poly):
    """正向多边形的半空间边界约束 c_j（内部 dot(v,c_j)>=0）。"""
    hs = []
    k = len(poly)
    for i in range(k):
        c = normalize(vcross(poly[i], poly[(i + 1) % k]))
        if c is not None:
            hs.append(c)
    return hs


def spherical_area(poly):
    """球面凸多边形立体角：内角和 - (k-2)π（Girard 定理推广）。

    顶点 b（前驱 a、后继 c）的内角为两条邻边在 b 点切平面上、
    均从 b 指向外的切向夹角。
    """
    k = len(poly)
    if k < 3:
        return 0.0
    total = 0.0
    for i in range(k):
        a = poly[(i - 1) % k]
        b = poly[i]
        c = poly[(i + 1) % k]
        u_a = vsub(a, vscale(b, vdot(a, b)))
        u_c = vsub(c, vscale(b, vdot(c, b)))
        na = vnorm(u_a)
        nc = vnorm(u_c)
        if na < EPS or nc < EPS:
            continue
        cosang = (u_a[0] * u_c[0] + u_a[1] * u_c[1] + u_a[2] * u_c[2]) / (na * nc)
        if cosang > 1.0:
            cosang = 1.0
        if cosang < -1.0:
            cosang = -1.0
        total += math.acos(cosang)
    return total - (k - 2) * math.pi


def vector_integral(poly):
    """球面多边形上 ∫_Ω d dΩ 的闭合公式（Stokes 推导）：
    I = 1/2 Σ_j θ_j · normalize(v_i × v_j)，θ_j 为边的圆心角。
    """
    total = (0.0, 0.0, 0.0)
    k = len(poly)
    for i in range(k):
        a = poly[i]
        b = poly[(i + 1) % k]
        m = normalize(vcross(a, b))
        if m is None:
            continue
        cos_t = vdot(a, b)
        if cos_t > 1.0:
            cos_t = 1.0
        if cos_t < -1.0:
            cos_t = -1.0
        theta = math.acos(cos_t)
        total = vadd(total, vscale(m, theta))
    return vscale(total, 0.5)


def project_triangle(p, verts):
    """三角片（顶点数组）相对测点 p 的球面三角形；共面（掠过）返回 None。"""
    u = []
    for v in verts:
        d = normalize((v[0] - p[0], v[1] - p[1], v[2] - p[2]))
        if d is None:
            return None  # 测点落在顶点上：零方向测度，不计
        u.append(d)
    if normalize(vcross(u[0], u[1])) is None:
        return None
    if normalize(vcross(u[1], u[2])) is None:
        return None
    signed = vdot(vcross(u[0], u[1]), u[2])
    if abs(signed) < 1e-14:
        return None  # 共面掠过，零立体角，不计
    if signed < 0:
        u = [u[0], u[2], u[1]]
    return u


def clip_to_hemisphere(sph_tri, n):
    """把球面凸多边形裁到法线前方半球，返回正向多边形或 None。"""
    poly = clip_halfspace(sph_tri, n, inside=True)
    if len(poly) < 3:
        return None
    poly = orient_ccw(poly)
    if spherical_area(poly) < AREA_FLOOR:
        return None
    return poly


def hemisphere_polygon(n):
    """前方半球的三角形扇分解：若干球面三角形之并为整个前半球。

    每个扇三角以极点 n 为公共顶点、底边为赤道相邻两点，均为非退化凸多边形。
    """
    e1, e2, n = frame_from_z(n)
    k = 16
    tris = []
    for i in range(k):
        a = vadd(vscale(e1, math.cos(2 * math.pi * i / k)),
                 vscale(e2, math.sin(2 * math.pi * i / k)))
        b = vadd(vscale(e1, math.cos(2 * math.pi * (i + 1) / k)),
                 vscale(e2, math.sin(2 * math.pi * (i + 1) / k)))
        tris.append(orient_ccw([n, a, b]))
    return tris


def _degenerate(poly):
    """廉价退化判定：顶点不足，或相邻顶点近乎重合。

    替代热路径上的完整 spherical_area；面积仅在最终积分时计算。
    """
    k = len(poly)
    if k < 3:
        return True
    for i in range(k):
        a = poly[i]
        b = poly[(i + 1) % k]
        dx = a[0] - b[0]
        dy = a[1] - b[1]
        dz = a[2] - b[2]
        if dx * dx + dy * dy + dz * dz < 1e-20:
            return True
    return False


def valid_polygon(poly):
    """重定向并廉价判定是否为非退化球面凸多边形。"""
    if poly is None or _degenerate(poly):
        return None
    return orient_ccw(poly)


def _polygon_outside(poly, h):
    """多边形是否整体位于半空间 h 的外侧（dot<=EPS），用于廉价排斥。"""
    hx, hy, hz = h
    for v in poly:
        if v[0] * hx + v[1] * hy + v[2] * hz > EPS:
            return False
    return True


def subtract_convex(fragments, blocker):
    """从碎片列表中减去凸球面多边形 blocker（半空间交集）。"""
    hs = polygon_halfspaces(blocker)
    result = []
    for frag in fragments:
        # 廉价排斥：碎片整体在 blocker 任一边界半空间外侧 => 不相交
        disjoint = False
        for (hx, hy, hz) in hs:
            all_out = True
            for v in frag:
                if v[0] * hx + v[1] * hy + v[2] * hz > EPS:
                    all_out = False
                    break
            if all_out:
                disjoint = True
                break
        if disjoint:
            result.append(frag)
            continue
        # 全包含判定：所有顶点在 blocker 所有半空间内
        fully_in = True
        for (hx, hy, hz) in hs:
            inside = True
            for v in frag:
                if v[0] * hx + v[1] * hy + v[2] * hz < -EPS:
                    inside = False
                    break
            if not inside:
                fully_in = False
                break
        if fully_in:
            continue  # 完全被遮挡
        # 逐级半空间分裂，收集外侧碎片，内侧继续进入下一条约束
        cur = frag
        for c in hs:
            outside = valid_polygon(clip_halfspace(cur, c, inside=False))
            if outside is not None:
                result.append(outside)
            cur = clip_halfspace(cur, c, inside=True)
            checked = valid_polygon(cur)
            if checked is None:
                cur = None
                break
            cur = checked
        # cur 残余完全位于 blocker 内，丢弃
    return result


def compute_probe(p, normal, triangles):
    """返回 (可见比例, 可见向量积分, 弯曲法线或 None, 可见立体角, 可见碎片)。"""
    n = normalize(tuple(normal))
    p = tuple(float(x) for x in p)
    norm_tri = []
    for tri in triangles:
        verts = [(float(v[0]), float(v[1]), float(v[2])) for v in tri["v"]]
        norm_tri.append(verts)

    blockers = []
    for verts in norm_tri:
        sph = project_triangle(p, verts)
        if sph is None:
            continue
        poly = clip_to_hemisphere(sph, n)
        if poly is not None:
            blockers.append(poly)

    if not blockers:
        omega = 2 * math.pi
        integ = vscale(n, math.pi)
        return omega / (2 * math.pi), integ, n, omega, []

    fragments = hemisphere_polygon(n)
    for b in blockers:
        fragments = subtract_convex(fragments, b)
        if not fragments:
            break

    omega = 0.0
    integ = (0.0, 0.0, 0.0)
    for frag in fragments:
        frag = orient_ccw(frag)
        a = spherical_area(frag)
        if a < AREA_FLOOR:
            continue
        omega += a
        integ = vadd(integ, vector_integral(frag))
    length = vnorm(integ)
    bent = vscale(integ, 1.0 / length) if length >= NO_DIRECTION else None
    return omega / (2 * math.pi), integ, bent, omega, fragments


def ray_hit(triangles, p, d):
    """Möller–Trumbore，t 严格为正、含边界；同距取编号最小。返回 dict 或 None。"""
    p = (float(p[0]), float(p[1]), float(p[2]))
    dn = normalize(tuple(d))
    if dn is None:
        return None
    best = None
    for tri in triangles:
        v0 = tuple(float(x) for x in tri["v"][0])
        v1 = tuple(float(x) for x in tri["v"][1])
        v2 = tuple(float(x) for x in tri["v"][2])
        e1 = vsub(v1, v0)
        e2 = vsub(v2, v0)
        h = vcross(dn, e2)
        det = vdot(e1, h)
        if abs(det) < 1e-14:
            continue  # 共面掠过不计
        f = 1.0 / det
        s = vsub(p, v0)
        u = f * vdot(s, h)
        if u < -1e-10 or u > 1 + 1e-10:
            continue
        q = vcross(s, e1)
        v = f * vdot(dn, q)
        if v < -1e-10 or u + v > 1 + 1e-10:
            continue
        t = f * vdot(e2, q)
        if t <= 1e-12:  # 严格正距离
            continue
        tid = tri["id"]
        if best is None or t < best["t"] - 1e-12 or (
            abs(t - best["t"]) <= 1e-12 and tid < best["triangle_id"]
        ):
            best = {"triangle_id": tid, "t": t, "u": u, "v": v}
    return best
