#!/usr/bin/env python3
"""独立参考校验（shapely/GEOS 精确裁剪 + 独立滤波/合成复算 + PNG 导出）。"""
import json, os, math
import numpy as np
from PIL import Image
from shapely.geometry import Polygon, box
from shapely.ops import unary_union

REF = '/home/wendy/jianzhi/feedback-tasks/truetype-outline-raster/work/refdata'
OUTIMG = '/home/wendy/jianzhi/feedback-tasks/truetype-outline-raster/work/refpng'
os.makedirs(OUTIMG, exist_ok=True)

def read_f64(path):
    return np.frombuffer(open(path, 'rb').read(), dtype='<f8').copy()

def rgba_to_png(rgba_path, png_path, W, H):
    Image.frombytes('RGBA', (W, H), open(rgba_path, 'rb').read()).save(png_path)

def flatten_quad(a, c, b, tol=1e-4, depth=0, out=None):
    if out is None: out = []
    dx, dy = b[0]-a[0], b[1]-a[1]
    L = math.hypot(dx, dy) or 1e-12
    dist = abs((c[0]-a[0])*dy - (c[1]-a[1])*dx) / L
    if dist <= tol or depth >= 10:
        out.append((a[0], a[1], b[0], b[1])); return out
    m01 = ((a[0]+c[0])/2, (a[1]+c[1])/2); m12 = ((c[0]+b[0])/2, (c[1]+b[1])/2)
    m = ((m01[0]+m12[0])/2, (m01[1]+m12[1])/2)
    flatten_quad(a, m01, m, tol, depth+1, out)
    flatten_quad(m, m12, b, tol, depth+1, out)
    return out

def chain_polygon(chain):
    pts = []
    for seg in chain:
        a = tuple(seg['a']); b = tuple(seg['b']); c = tuple(seg['c']) if seg['c'] else None
        if c is None:
            if not pts: pts.append(a)
            pts.append(b)
        else:
            for (x0,y0,x1,y1) in flatten_quad(a, c, b):
                if not pts: pts.append((x0,y0))
                pts.append((x1,y1))
    if len(pts) < 3: return None, 0.0
    poly = Polygon(pts)
    if not poly.is_valid: poly = poly.buffer(0)
    area2 = sum(pts[i][0]*pts[(i+1)%len(pts)][1] - pts[(i+1)%len(pts)][0]*pts[i][1] for i in range(len(pts)))
    sign = 1.0 if area2 >= 0 else -1.0
    return poly, sign

def ref_coverage_signed(chains, W, H, K):
    """有符号面积和（winding 积分）→ |S|*K；适用于每点 winding∈{0,±1} 的字形。"""
    cols = W*K
    acc = np.zeros((H, cols), dtype=np.float64)
    built = [chain_polygon(ch) for ch in chains]
    built = [(p, s) for (p, s) in built if p is not None]
    for poly, sign in built:
        minx, miny, maxx, maxy = poly.bounds
        k0 = max(0, int(math.floor(minx*K))); k1 = min(cols-1, int(math.floor(maxx*K)))
        j0 = max(0, int(math.floor(miny))); j1 = min(H-1, int(math.floor(maxy)))
        for j in range(j0, j1+1):
            yt, yb = float(j), float(j+1)
            for k in range(k0, k1+1):
                cell = box(k/K, yt, (k+1)/K, yb)
                inter = poly.intersection(cell)
                if not inter.is_empty:
                    acc[j, k] += sign * inter.area
    return np.abs(acc) * K

def compare_case(seg_json, cov_f64, label):
    meta = json.load(open(seg_json)); W,H,K = meta['W'], meta['H'], meta['K']
    js = read_f64(cov_f64).reshape(H, W*K)
    ref = ref_coverage_signed(meta['chains'], W, H, K)
    diff = np.abs(js - ref)
    mx = float(diff.max()); mean = float(diff.mean()); over = int((diff > 1/512 + 1e-9).sum())
    print(f'[{label}] {W}x{H} K={K} maxDiff={mx:.6f} mean={mean:.2e} cells>1/512={over}')
    if over:
        idx = np.unravel_index(np.argmax(diff), diff.shape)
        print('   worst', idx, 'js=%.6f ref=%.6f' % (js[idx], ref[idx]))
    return mx, over

# PNG 导出
rgba_to_png(f'{REF}/full_render_rgb.rgba', f'{OUTIMG}/full_render_rgb.png', 1024, 512)
rgba_to_png(f'{REF}/full_render_gray.rgba', f'{OUTIMG}/full_render_gray.png', 1024, 512)
rgba_to_png(f'{REF}/g9_lcd.rgba', f'{OUTIMG}/g9_lcd.png', 120, 120)
for gid in range(11):
    rgba_to_png(f'{REF}/glyph_compact_short_g{gid}.rgba', f'{OUTIMG}/glyph_g{gid}.png', 220, 220)
print('PNGs ->', OUTIMG)

worst = 0.0; failures = []
for gid in range(11):
    mx, over = compare_case(f'{REF}/glyph_compact_short_g{gid}_seg.json',
                           f'{REF}/glyph_compact_short_g{gid}_cov.f64', f'g{gid}')
    worst = max(worst, mx)
    if gid != 10 and over: failures.append(f'g{gid}')
mx9, over9 = compare_case(f'{REF}/g9_lcd_seg.json', f'{REF}/g9_lcd_cov.f64', 'g9-lcd-K3')
worst = max(worst, mx9)
if over9: failures.append('g9-lcd')
print('\nWORST exact-case max diff = %.6f (budget 0.001953)' % worst)
print('FAILURES:', failures or 'none')

# ---- 合成同号重叠矩形：验证 JS 非零 union 语义（用 Node 侧不好直接调，这里用 shapely 给期望）----
# 两个同向重叠矩形 A=[0,0,2,2], B=[1,0,3,2]，单元网格 3x2（K=1），逐单元 union 覆盖
A = box(0,0,2,2); B = box(1,0,3,2); U = unary_union([A,B])
grid_ref = np.zeros((2,3))
for j in range(2):
    for i in range(3):
        grid_ref[j,i] = U.intersection(box(i,j,i+1,j+1)).area
print('synthetic overlap union ref grid:\n', grid_ref)

# ---- 独立复现 LCD 滤波 + 线性光合成，核对 JS RGBA ----
def s2l(c): return np.where(c<=0.04045, c/12.92, ((c+0.055)/1.055)**2.4)
def l2s(v):
    s = np.where(v<=0.0031308, 12.92*v, 1.055*np.power(np.maximum(v,0),1/2.4)-0.055)
    return np.round(np.clip(s,0,1)*255).astype(np.uint8)
fg = np.array([18,22,34.0]); bg = np.array([255,255,255.0]); fgL = s2l(fg/255); bgL = s2l(bg/255)
kern = np.array([1/9,2/9,3/9,2/9,1/9])

def check_composite(cov_path, rgba_path, W, H, K, label):
    cov = read_f64(cov_path).reshape(H, W*K)
    filt = np.zeros_like(cov)
    for j in range(H):
        filt[j] = np.convolve(cov[j], kern, mode='same')  # 核对称
    if K == 3:
        chans = [filt[:,0::3], filt[:,1::3], filt[:,2::3]]
    else:
        chans = [cov, cov, cov]
    out = np.zeros((H,W,4), np.uint8); out[:,:,3]=255
    for ci,ch in enumerate(chans):
        out[:,:,ci] = l2s(fgL[ci]*ch + bgL[ci]*(1-ch))
    js = np.frombuffer(open(rgba_path,'rb').read(), np.uint8).reshape(H,W,4)
    pd = np.abs(out.astype(int)-js.astype(int))
    print(f'[{label}] composite maxPixDiff={int(pd.max())} channelPixels>1: {int((pd[:,:,:3]>1).sum())}')

check_composite(f'{REF}/g9_lcd_cov.f64', f'{REF}/g9_lcd.rgba', 120,120,3,'g9-lcd')
check_composite(f'{REF}/full_cov_rgb.f64', f'{REF}/full_render_rgb.rgba', 1024,512,3,'full-rgb')
check_composite(f'{REF}/full_cov_gray.f64', f'{REF}/full_render_gray.rgba', 1024,512,1,'full-gray')
