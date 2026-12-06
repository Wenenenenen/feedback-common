// 运行: node tests/run_tests.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { conform } from '../js/engine.js';
import { parseTC, formatTC } from '../js/timecode.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => JSON.parse(readFileSync(join(here, '..', 'examples', name), 'utf8'));

let passed = 0, failed = 0;
function ok(cond, name, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name} ${extra}`); }
}
const ser = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `${x}n` : x));
function eq(a, b, name) {
  ok(ser(a) === ser(b), name, `期望 ${ser(b)} 实际 ${ser(a)}`);
}
function section(s) { console.log(`\n== ${s} ==`); }

// ---------- 时间码 ----------
section('时间码解析与格式化');
eq(parseTC('01:00:00:00', '24'), 86400n, 'NDF 24 整点');
eq(parseTC('00:00:05:00', '24'), 120n, 'NDF 24 五秒');
eq(parseTC('00:01:00;02', '29.97_df'), 1800n, 'DF 首分钟边界');
eq(parseTC('00:10:00;00', '29.97_df'), 17982n, 'DF 整十分钟');
eq(parseTC('00:00:55;00', '29.97_df'), 1650n, 'DF 55 秒');
eq(parseTC('00:02:05;00', '29.97_df'), 3746n, 'DF 2 分 5 秒');
for (const bad of ['00:01:00;00', '00:01:00;01', '00:23:00;01']) {
  let threw = false;
  try { parseTC(bad, '29.97_df'); } catch { threw = true; }
  ok(threw, `非法丢帧码拒收 ${bad}`);
}
ok(parseTC('00:10:00;00', '29.97_df') === 17982n, '整十分钟 00;00 合法');
// 全帧号往返
{
  let allOk = true;
  const totals = { '24': 86400 * 24, '25': 86400 * 25, '29.97_df': 2589408, '29.97_ndf': 86400 * 30, '30': 86400 * 30 };
  for (const [key, total] of Object.entries(totals)) {
    const samples = [0, 1, 2, 1797, 1798, 1799, 1800, 1801, 17981, 17982, total - 1, total - 2];
    for (let k = 0; k < 200; k++) samples.push(Math.floor(Math.random() * total));
    for (const f of samples) {
      const back = parseTC(formatTC(BigInt(f), key), key);
      if (back !== BigInt(f)) { allOk = false; console.error(`    往返失败 ${key} ${f}: ${formatTC(BigInt(f), key)} -> ${back}`); }
    }
  }
  ok(allOk, '五种帧率时间码往返一致（含边界与随机采样）');
}
eq(formatTC(-1n, '24'), '23:59:59:23', '负帧号取模回绕');

// ---------- 样例 1: basic_timeline ----------
section('basic_timeline（转场延展 / 遮挡 / 29.97 源）');
{
  const r = conform(load('basic_timeline.json'));
  ok(r.ok, '计算成功', JSON.stringify(r.errors));
  eq(r.shortages.length, 1, '短缺 1 项');
  eq(r.shortages[0], { clip_id: 'C2', reel_id: 'R01', head_short: 0, tail_short: 12, req_in: 89136, req_out: 89292 }, 'C2 尾部短缺 12 帧');
  eq(r.pullList.length, 3, '拉片 3 段');
  eq(r.pullList[0], { reel_id: 'R01', in_frame: 86412, out_frame: 86568, in_tc: '01:00:00:12', out_tc: '01:00:07:00', source_clips: ['C1'] }, 'R01 第一段（C1 两可见段按 gap=24 合并）');
  eq(r.pullList[1], { reel_id: 'R01', in_frame: 89136, out_frame: 89280, in_tc: '01:01:54:00', out_tc: '01:02:00:00', source_clips: ['C2'] }, 'R01 第二段（钳制到卷尾）');
  eq(r.pullList[2], { reel_id: 'R02', in_frame: 216135, out_frame: 216225, in_tc: '02:00:04:15', out_tc: '02:00:07:15', source_clips: ['C3'] }, 'R02 段（29.97 源精确折算，handle=15）');
  // C1 被 C3 遮住 [48,96)：可见 [0,48) 与 [96,132)（同一 clip 的多个原子段合并看）
  const visOf = (r, path) => r.display.items.filter((it) => it.path === path)
    .flatMap((it) => it.visible.map((v) => [v.tin, v.tout]));
  eq(visOf(r, 'C1'), [[0, 48], [96, 108], [108, 132]], 'C1 可见段被上层裁成两段');
  eq(visOf(r, 'C2'), [[108, 132], [132, 240]], 'C2 可见段（转场窗提前至 108）');
  // 调参: handle=0 时 C2 不再短缺
  const r0 = conform(load('basic_timeline.json'), { handleFrames: 0, gapMerge: 24 });
  eq(r0.shortages.length, 0, 'handle=0 时无短缺');
  eq(r0.pullList.find((p) => p.source_clips.includes('C2')).out_frame, 89280, 'handle=0 拉片仍钳制卷尾');
}

// ---------- 样例 2: nested_df_demo ----------
section('nested_df_demo（嵌套 / 丢帧 / 2x 变速）');
{
  const r = conform(load('nested_df_demo.json'));
  ok(r.ok, '计算成功', JSON.stringify(r.errors));
  eq(r.shortages.length, 0, '无短缺');
  eq(r.pullList.length, 1, '拉片 1 段');
  eq(r.pullList[0], { reel_id: 'DF_A', in_frame: 1728, out_frame: 1872, in_tc: '00:00:57;18', out_tc: '00:01:02;14', source_clips: ['N1/SC1'] }, '嵌套 2x 变速展开（handle_src=12）');
}

// ---------- 倒放 ----------
section('倒放（负变速）');
{
  const input = {
    target_fps: '24', default_handle_frames: 10, default_gap_merge: 0,
    reels: [{ id: 'R', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:01:40:00' }],
    sequences: {
      main: {
        fps: '24',
        tracks: [{
          id: 'V1',
          clips: [{
            id: 'RV', kind: 'media', ref_id: 'R',
            rec_in: '00:00:00:00', rec_out: '00:00:04:04', // 100 帧
            src_in: '00:00:20:20', speed_num: -1, speed_den: 1, has_alpha: false,
          }],
          transitions: [],
        }],
      },
    },
  };
  const r = conform(input);
  ok(r.ok, '倒放计算成功', JSON.stringify(r.errors));
  eq(r.pullList[0].in_frame, 390, '倒放 req_in = 500-100-10');
  eq(r.pullList[0].out_frame, 510, '倒放 req_out = 500+10');
  eq(r.pullList[0].in_tc, '00:00:16:06', '倒放 in_tc');
  eq(r.pullList[0].out_tc, '00:00:21:06', '倒放 out_tc');
  eq(r.shortages.length, 0, '倒放无短缺');
}
// 嵌套倒放
{
  const input = {
    target_fps: '24', default_handle_frames: 0, default_gap_merge: 0,
    reels: [{ id: 'R', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:03:28:08' }], // 5000 帧
    sequences: {
      sub: {
        fps: '24',
        tracks: [{
          id: 'S1',
          clips: [{
            id: 'SC', kind: 'media', ref_id: 'R',
            rec_in: '00:00:00:00', rec_out: '00:00:04:04', // [0,100)
            src_in: '00:00:41:16', speed_num: 1, speed_den: 1, has_alpha: false, // 1000
          }],
          transitions: [],
        }],
      },
      main: {
        fps: '24',
        tracks: [{
          id: 'V1',
          clips: [{
            id: 'N', kind: 'nested', ref_id: 'sub',
            rec_in: '00:00:08:08', rec_out: '00:00:12:12', // [200,300)
            src_in: '00:00:04:04', speed_num: -1, speed_den: 1, has_alpha: false, // 子时间 100 起倒放
          }],
          transitions: [],
        }],
      },
    },
  };
  const r = conform(input);
  ok(r.ok, '嵌套倒放计算成功', JSON.stringify(r.errors));
  eq(r.pullList.length, 1, '嵌套倒放拉片 1 段');
  eq([r.pullList[0].in_frame, r.pullList[0].out_frame], [1000, 1100], '嵌套倒放源区间 [1000,1100)');
  eq(r.pullList[0].source_clips, ['N/SC'], '嵌套路径片段名');
}

// ---------- 遮挡规则 ----------
section('遮挡（透明/转场不遮挡）');
{
  const mk = (alpha) => ({
    target_fps: '24', default_handle_frames: 0, default_gap_merge: 0,
    reels: [
      { id: 'RA', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:10:00:00' },
      { id: 'RB', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:10:00:00' },
    ],
    sequences: {
      main: {
        fps: '24',
        tracks: [
          { id: 'V1', clips: [{ id: 'A', kind: 'media', ref_id: 'RA', rec_in: '00:00:00:00', rec_out: '00:00:10:00', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false }], transitions: [] },
          { id: 'V2', clips: [{ id: 'B', kind: 'media', ref_id: 'RB', rec_in: '00:00:00:00', rec_out: '00:00:10:00', src_in: '00:01:00:00', speed_num: 1, speed_den: 1, has_alpha: alpha }], transitions: [] },
        ],
      },
    },
  });
  const opaque = conform(mk(false));
  eq(opaque.pullList.length, 1, '不透明上层完全遮挡下层');
  eq(opaque.pullList[0].reel_id, 'RB', '仅上层入清单');
  eq(opaque.stats.fullyOccluded, 1, '下层完全遮挡计数');
  const alpha = conform(mk(true));
  eq(alpha.pullList.length, 2, 'alpha 上层不遮挡，两层都入清单');
}
// 转场窗内不遮挡下层
{
  const input = {
    target_fps: '24', default_handle_frames: 0, default_gap_merge: 0,
    reels: [
      { id: 'RA', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:10:00:00' },
      { id: 'RB', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:10:00:00' },
    ],
    sequences: {
      main: {
        fps: '24',
        tracks: [
          { id: 'V1', clips: [{ id: 'A', kind: 'media', ref_id: 'RA', rec_in: '00:00:00:00', rec_out: '00:00:10:00', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false }], transitions: [] },
          {
            id: 'V2',
            clips: [
              { id: 'B1', kind: 'media', ref_id: 'RB', rec_in: '00:00:00:00', rec_out: '00:00:05:00', src_in: '00:01:00:00', speed_num: 1, speed_den: 1, has_alpha: false },
              { id: 'B2', kind: 'media', ref_id: 'RB', rec_in: '00:00:05:00', rec_out: '00:00:10:00', src_in: '00:02:00:00', speed_num: 1, speed_den: 1, has_alpha: false },
            ],
            transitions: [{ id: 'T', left_clip_id: 'B1', right_clip_id: 'B2', kind: 'dissolve', duration: 24, align: 'center' }],
          },
        ],
      },
    },
  };
  const r = conform(input);
  ok(r.ok, '转场遮挡用例计算成功', JSON.stringify(r.errors));
  const a = r.display.items.find((it) => it.path === 'A');
  eq(a.visible.map((v) => [v.tin, v.tout]), [[108, 132]], '下层仅转场窗 [108,132) 内可见');
}

// ---------- 短缺方向 ----------
section('短缺（头部/尾部精确帧数）');
{
  const input = {
    target_fps: '24', default_handle_frames: 12, default_gap_merge: 0,
    reels: [{ id: 'R', fps: '24', min_tc: '00:00:04:04', max_tc_exclusive: '00:00:08:08' }], // [100,200)
    sequences: {
      main: {
        fps: '24',
        tracks: [{
          id: 'V1',
          clips: [{ id: 'C', kind: 'media', ref_id: 'R', rec_in: '00:00:00:00', rec_out: '00:00:00:10', src_in: '00:00:04:04', speed_num: 1, speed_den: 1, has_alpha: false }],
          transitions: [],
        }],
      },
    },
  };
  const r = conform(input);
  eq(r.shortages.length, 1, '短缺 1 项');
  eq(r.shortages[0].head_short, 12, '头部短缺 12 帧');
  eq(r.shortages[0].tail_short, 0, '尾部不短缺');
  eq(r.pullList[0].in_frame, 100, '拉片钳制到卷头');
}

// ---------- 非法输入拒收 ----------
section('非法输入拒收（指出编号）');
{
  const badDF = load('basic_timeline.json');
  badDF.reels[0].min_tc = '00:01:00;01';
  badDF.reels[0].fps = '29.97_df';
  const r1 = conform(badDF);
  ok(!r1.ok && r1.errors.some((e) => e.ids.includes('R01')), '非法丢帧码指出原卷 R01');

  const cyc = {
    target_fps: '24', default_handle_frames: 0, default_gap_merge: 0,
    reels: [{ id: 'R', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:10:00:00' }],
    sequences: {
      main: { fps: '24', tracks: [{ id: 'V1', clips: [{ id: 'N1', kind: 'nested', ref_id: 'sa', rec_in: '00:00:00:00', rec_out: '00:00:01:00', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false }], transitions: [] }] },
      sa: { fps: '24', tracks: [{ id: 'V1', clips: [{ id: 'N2', kind: 'nested', ref_id: 'sb', rec_in: '00:00:00:00', rec_out: '00:00:01:00', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false }], transitions: [] }] },
      sb: { fps: '24', tracks: [{ id: 'V1', clips: [{ id: 'N3', kind: 'nested', ref_id: 'sa', rec_in: '00:00:00:00', rec_out: '00:00:01:00', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false }], transitions: [] }] },
    },
  };
  const r2 = conform(cyc);
  ok(!r2.ok && r2.errors.some((e) => e.code === 'nest_cycle' && e.ids.includes('sa') && e.ids.includes('sb')), '循环引用指出序列 sa/sb');

  // 超深: 17 层链
  const deep = { target_fps: '24', default_handle_frames: 0, default_gap_merge: 0, reels: [{ id: 'R', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:10:00:00' }], sequences: {} };
  for (let d = 0; d < 17; d++) {
    const id = d === 0 ? 'main' : `s${d}`;
    const next = `s${d + 1}`;
    deep.sequences[id] = {
      fps: '24',
      tracks: [{
        id: 'V1',
        clips: [d < 16
          ? { id: `N${d}`, kind: 'nested', ref_id: next, rec_in: '00:00:00:00', rec_out: '00:00:01:00', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false }
          : { id: 'M', kind: 'media', ref_id: 'R', rec_in: '00:00:00:00', rec_out: '00:00:01:00', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false }],
        transitions: [],
      }],
    };
  }
  const r3 = conform(deep);
  ok(!r3.ok && r3.errors.some((e) => e.code === 'nest_depth'), '嵌套深度超 16 拒收');

  const badT = load('basic_timeline.json');
  badT.sequences.main.tracks[0].transitions[0].duration = 300; // 居中窗 [-30,270) 越出两侧片段
  const r4 = conform(badT);
  ok(!r4.ok && r4.errors.some((e) => e.code === 'transition_range' && e.ids.includes('T1')), '转场窗口越界指出 T1');

  const badAdj = load('basic_timeline.json');
  badAdj.sequences.main.tracks[0].clips[1].rec_in = '00:00:06:00';
  const r5 = conform(badAdj);
  ok(!r5.ok && r5.errors.some((e) => e.code === 'transition_adjacent' && e.ids.includes('T1')), '转场两侧不相邻指出 T1');

  // C2 左右两端转场窗重叠: T1(C1→C2) 窗 [96,144)，T2(C2→C3) 窗 [140,340)
  const overlap = load('basic_timeline.json');
  const tr = overlap.sequences.main.tracks[0];
  tr.clips.push({ id: 'C3b', kind: 'media', ref_id: 'R01', rec_in: '00:00:10:00', rec_out: '00:00:20:00', src_in: '01:00:30:00', speed_num: 1, speed_den: 1, has_alpha: false });
  tr.transitions[0].duration = 48;
  tr.transitions.push({ id: 'T2', left_clip_id: 'C2', right_clip_id: 'C3b', kind: 'wipe', duration: 200, align: 'center' });
  const r6 = conform(overlap);
  ok(!r6.ok && r6.errors.some((e) => e.code === 'transition_overlap' && e.ids.includes('T2') && e.ids.includes('T1')), '同片段两端转场窗重叠指出 T1/T2');
}

// ---------- 拉片合并间隙 ----------
section('拉片合并间隙可调');
{
  const input = {
    target_fps: '24', default_handle_frames: 0, default_gap_merge: 10,
    reels: [{ id: 'R', fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: '00:10:00:00' }],
    sequences: {
      main: {
        fps: '24',
        tracks: [{
          id: 'V1',
          clips: [
            { id: 'C1', kind: 'media', ref_id: 'R', rec_in: '00:00:00:00', rec_out: '00:00:00:10', src_in: '00:00:00:00', speed_num: 1, speed_den: 1, has_alpha: false },
            { id: 'C2', kind: 'media', ref_id: 'R', rec_in: '00:00:00:10', rec_out: '00:00:00:20', src_in: '00:00:00:15', speed_num: 1, speed_den: 1, has_alpha: false },
          ],
          transitions: [],
        }],
      },
    },
  };
  const r10 = conform(input);
  eq(r10.pullList.length, 1, '间隙 5 <= gap 10 合并');
  eq([r10.pullList[0].in_frame, r10.pullList[0].out_frame], [0, 25], '合并区间');
  eq(r10.pullList[0].source_clips, ['C1', 'C2'], '合并来源片段');
  const r0 = conform(input, { handleFrames: 0, gapMerge: 0 });
  eq(r0.pullList.length, 2, 'gap=0 不合并');
}

// ---------- 性能: 8 万条片段+转场 ----------
section('性能（16 轨 / 8 万条，满额重算）');
{
  const reels = [];
  for (let r = 0; r < 32; r++) {
    reels.push({ id: `R${String(r).padStart(2, '0')}`, fps: '24', min_tc: '00:00:00:00', max_tc_exclusive: formatTC(200000n, '24') });
  }
  const tracks = [];
  let items = 0;
  for (let t = 0; t < 16; t++) {
    const clips = [];
    const transitions = [];
    for (let c = 0; c < 4000; c++) {
      const recIn = c * 24;
      clips.push({
        id: `T${t}C${c}`, kind: 'media', ref_id: `R${String(t % 32).padStart(2, '0')}`,
        rec_in: formatTC(BigInt(recIn), '24'), rec_out: formatTC(BigInt(recIn + 24), '24'),
        src_in: formatTC(BigInt((c * 24) % 199000), '24'),
        speed_num: 1, speed_den: 1, has_alpha: false,
      });
      items++;
      if (c < 1000) {
        transitions.push({ id: `T${t}X${c}`, left_clip_id: `T${t}C${c}`, right_clip_id: `T${t}C${c + 1}`, kind: 'dissolve', duration: 4, align: 'center' });
        items++;
      }
    }
    tracks.push({ id: `V${t + 1}`, clips, transitions });
  }
  eq(items, 80000, '构造 8 万条片段与转场');
  const input = { target_fps: '24', default_handle_frames: 12, default_gap_merge: 24, reels, sequences: { main: { fps: '24', tracks } } };
  const t0 = performance.now();
  const r = conform(input);
  const ms = performance.now() - t0;
  ok(r.ok, '满额计算成功', JSON.stringify(r.errors && r.errors.slice(0, 3)));
  ok(ms < 2000, `满额重算 ${ms.toFixed(0)}ms < 2000ms`);
  console.log(`    原子片段 ${r.stats.atoms}，拉片 ${r.stats.pullCount} 段，短缺 ${r.stats.shortageCount} 项`);
}

console.log(`\n${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
