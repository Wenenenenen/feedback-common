/*
 * 列检台双栏测录
 *
 * 关键约束：
 * 1. 同一节车厢（W01..W06）全局同时最多只有一条在途测录请求——两栏同看一节时
 *    共享同一个 single-flight 请求，而不是各发一次。
 * 2. 每栏只渲染“本次选择”的结果：选择带代次标记，退订旧订阅，迟到/失效响应
 *    永远不能覆盖当前所选车厢。
 * 3. Hub 按订阅栏数引用计数：一栏换走只退掉自己的订阅，另一栏仍在看的车厢请求
 *    继续保留并照常出数；最后一栏离开某节车厢时立即 abort，在途请求在毫秒级
 *    归零（远小于 200ms 预算）。
 * 4. 重新选回一节仍在等待的车厢时，直接挂到仍在途的共享请求上，结果会投递给
 *    这次新选择的栏。
 */

const WAGON_CODES = Object.freeze(['W01', 'W02', 'W03', 'W04', 'W05', 'W06']);

class WagonFeedHub {
  constructor() {
    /** @type {Map<string, FeedEntry>} code -> 共享在途/刚完成的请求条目 */
    this._entries = new Map();
  }

  /**
   * 订阅某节车厢的测录。多个栏订阅同一 code 时复用同一条请求。
   * @param {string} code 车厢编号
   * @param {(entry: FeedEntry) => void} listener 状态回调
   * @returns {() => void} 退订函数；最后一个订阅者离开时取消请求
   */
  subscribe(code, listener) {
    let entry = this._entries.get(code);
    if (!entry) {
      entry = this._start(code);
      this._entries.set(code, entry);
    }
    entry.listeners.add(listener);

    return () => {
      entry.listeners.delete(listener);
      if (
        entry.listeners.size === 0 &&
        entry.state === 'loading' &&
        this._entries.get(code) === entry
      ) {
        // 两栏都已离开这节车厢：立即撤销在途请求，让网络/服务端在途计数归零。
        this._entries.delete(code);
        entry.controller.abort();
      }
    };
  }

  _start(code) {
    const controller = new AbortController();
    const entry = {
      code,
      controller,
      listeners: new Set(),
      state: 'loading', // loading | ok | error | aborted
      data: null,
      error: null,
    };

    fetch('/feed/' + code, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('测录请求失败 HTTP ' + response.status);
        const data = await response.json();
        entry.data = data;
        entry.state = 'ok';
        this._notify(entry);
      })
      .catch((error) => {
        // 主动取消（最后一个订阅者离开）：没有订阅者需要结果，静默收口。
        if (controller.signal.aborted || (error && error.name === 'AbortError')) {
          entry.state = 'aborted';
          return;
        }
        entry.state = 'error';
        entry.error = error;
        this._notify(entry);
      })
      .finally(() => {
        // 结算后从登记表移除；之后再选这节车厢会发起新的请求。
        if (this._entries.get(code) === entry) this._entries.delete(code);
      });

    return entry;
  }

  _notify(entry) {
    for (const listener of Array.from(entry.listeners)) {
      try {
        listener(entry);
      } catch (err) {
        console.error('测录订阅回调异常', err);
      }
    }
  }

  /** 当前仍在途的车厢编号（供页面自检 / QA 观察）。 */
  pendingCodes() {
    return Array.from(this._entries.values())
      .filter((entry) => entry.state === 'loading')
      .map((entry) => entry.code);
  }
}

/**
 * 创建一个栏（本次列检 / 旁路复核）。
 * 栏自己持有“当前选择 + 选择代次”，负责把 Hub 状态画到 output 上。
 */
function createPane({ root, title, paneId, hub }) {
  const section = document.createElement('section');
  section.className = 'pane';
  section.dataset.pane = paneId;
  section.innerHTML =
    '<h2><span class="pane-dot" aria-hidden="true"></span>' +
    title +
    '</h2>' +
    '<div class="shared-note" hidden></div>' +
    '<label class="wagon-select-label">车厢' +
    '<select aria-label="' + title + '车厢选择" data-role="select">' +
    '<option value="">未选</option>' +
    WAGON_CODES.map((code) => '<option value="' + code + '">' + code + '</option>').join('') +
    '</select></label>' +
    '<output class="reading" data-role="output" data-state="idle" aria-live="polite" aria-busy="false">请选择车厢</output>';

  const select = section.querySelector('select');
  const output = section.querySelector('output');
  const sharedNote = section.querySelector('.shared-note');

  let selectedCode = '';
  let generation = 0;
  let unsubscribe = null;

  const paint = {
    idle() {
      output.dataset.state = 'idle';
      output.setAttribute('aria-busy', 'false');
      output.textContent = '请选择车厢';
    },
    waiting(code) {
      output.dataset.state = 'loading';
      output.setAttribute('aria-busy', 'true');
      // 沿用既有等待文案（带具体车厢号）；转圈与 aria-busy 进一步表明仍在读取。
      output.textContent = '读取 ' + code;
    },
    reading(data) {
      output.dataset.state = 'ok';
      output.setAttribute('aria-busy', 'false');
      output.textContent = data.code + ' · ' + data.mm + ' mm';
    },
    failed() {
      output.dataset.state = 'error';
      output.setAttribute('aria-busy', 'false');
      output.textContent = '读取失败';
    },
  };

  function choose(code) {
    // 先退订上一次选择：引用计数下降，必要时 Hub 会取消旧车厢请求。
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }

    selectedCode = code;
    section.dataset.code = code;
    const token = ++generation;

    if (!code) {
      paint.idle();
      return;
    }

    paint.waiting(code);

    // 挂到该车厢的共享请求上：若请求已在途（含另一栏正看着），这次选择直接
    // 等同一份结果；若没有，则由 Hub 发起唯一的新请求。
    unsubscribe = hub.subscribe(code, (entry) => {
      // 代次 + 当前选择双重校验：只绘制“本次选择”的结果。
      if (token !== generation || selectedCode !== code) return;
      if (entry.state === 'ok') paint.reading(entry.data);
      else if (entry.state === 'error') paint.failed();
      // aborted 不会投递给仍订阅的栏（退订即触发取消），这里防御性忽略。
    });
  }

  select.addEventListener('change', () => choose(select.value));
  root.appendChild(section);

  return { section, select, output, sharedNote, choose };
}

const hub = new WagonFeedHub();
// 暴露一个只读观察口，方便端到端自检 / QA 脚本核对在途车厢。
window.__wagonFeedHub = hub;

const root = document.querySelector('#panes');
const primary = createPane({ root, title: '本次列检', paneId: 'primary', hub });
const bypass = createPane({ root, title: '旁路复核', paneId: 'bypass', hub });

// 两栏选了同一节车厢时给出可见的“同看”标记（放在标题之外，保持 h2 文案稳定）。
function syncSharedTag() {
  const code = primary.select.value;
  const same = code !== '' && code === bypass.select.value;
  for (const pane of [primary, bypass]) {
    pane.section.classList.toggle('is-shared', same);
    pane.sharedNote.hidden = !same;
    pane.sharedNote.textContent = same ? '两栏正在同看 ' + code : '';
  }
}
primary.select.addEventListener('change', syncSharedTag);
bypass.select.addEventListener('change', syncSharedTag);
syncSharedTag();
