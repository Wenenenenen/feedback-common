/* ==================================================================
   utes UI: editable model, live settlement, import/export.
   Runs in the same module scope as the engine above.
   ================================================================== */

const SAMPLE_DOCUMENT_TEXT = JSON.stringify(
  {
    horizon: "1000000000000",
    pools: [
      { id: "a", unit: 10, period: [3, 0, 6], on: true, phase: 0, upgrades: [[2, 2], [5, 3]] },
      { id: "b", unit: 7, period: [4, 1], on: false, phase: 0, upgrades: [[8, 2]] },
    ],
    settings: [
      { tick: "4", pool: "b", on: true },
      { tick: "8", pool: "a", phase: 1 },
    ],
    queries: [{ at: "10" }, { firstTotal: "30" }],
  },
  null,
  2
);

const MAX = { pools: 64, period: 64, upgrades: 1024, settings: 2048, queries: 512 };

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, "");
    else if (v !== false && v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
};

/* ---------------------------------------------------------------- */
/* State                                                             */
/* ---------------------------------------------------------------- */

let model = null;
let lastSolve = null;
let viewTick = "0";
let statusMessage = null; // { kind: 'error'|'info', lines: [] }
let runToken = 0;

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function loadModelFromDocument(document) {
  model = toEditableModel(document);
}

function ensureDefaults() {
  if (!model || model.pools.length === 0) {
    loadModelFromDocument(parseExactJson(SAMPLE_DOCUMENT_TEXT));
  }
}

/* ---------------------------------------------------------------- */
/* Numeric helpers (display only; never used for math)               */
/* ---------------------------------------------------------------- */

/** Format a non-negative decimal string with thousands separators. */
function groupDigits(str) {
  const s = String(str);
  if (!/^-?\d+$/.test(s)) return s;
  const neg = s.startsWith("-");
  const digits = neg ? s.slice(1) : s;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return neg ? "-" + grouped : grouped;
}

/** Short, human scale for very large bead/tick counts. */
function abbrInt(str) {
  const s = String(str);
  if (!/^\d+$/.test(s)) return s;
  if (s.length <= 12) return groupDigits(s);
  const exp = s.length - 1;
  const mantissa = (Number(s.slice(0, 4)) / 1000).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
  return `${mantissa}×10^${exp}`;
}

function isAllDigits(str) {
  return typeof str === "string" && /^\d+$/.test(str.trim());
}

/* ---------------------------------------------------------------- */
/* Rendering: pools                                                  */
/* ---------------------------------------------------------------- */

function renderPools() {
  const list = $("poolList");
  list.replaceChildren();
  const seen = new Map();
  for (const p of model.pools) seen.set(p.id, (seen.get(p.id) || 0) + 1);

  model.pools.forEach((pool, idx) => {
    const card = el("div", { class: "pool-card" });

    const top = el("div", { class: "pool-top" });
    const idInput = el("input", {
      class: "id",
      value: pool.id,
      "aria-label": "池 id",
      spellcheck: "false",
      oninput: (e) => {
        const oldId = pool.id;
        const newId = e.target.value;
        pool.id = newId;
        for (const s of model.settings) {
          if (s.pool === oldId) s.pool = newId;
        }
        renderSettingRows();
        renderPoolBadges();
        scheduleSolve();
      },
    });
    top.append(idInput);
    if ((seen.get(pool.id) || 0) > 1) {
      const badge = el("span", { class: "dup-badge", "data-dup": pool.id, text: "id 重复" });
      top.append(badge);
    }

    const onSwitch = el("label", { class: "switch" }, [
      el("input", {
        type: "checkbox",
        checked: pool.on,
        onchange: (e) => {
          pool.on = e.target.checked;
          scheduleSolve();
        },
      }),
      "初始启用",
    ]);
    top.append(onSwitch);

    const del = el("button", {
      class: "icon small",
      type: "button",
      title: "删除该池",
      "aria-label": "删除池",
      text: "✕",
      onclick: () => {
        model.pools.splice(idx, 1);
        renderAll();
      },
    });
    del.style.marginLeft = "auto";
    top.append(del);
    card.append(top);

    const grid = el("div", { class: "pool-grid" });
    grid.append(
      labeledInput("unit", "单位 unit", pool.unit, (v) => {
        pool.unit = v;
        scheduleSolve();
      }),
      labeledInput("phase", "初始相位", pool.phase, (v) => {
        pool.phase = v;
        scheduleSolve();
      }),
      labeledInput("periodLen", "周期长度", String(pool.period.length), (v) => {
        const n = Math.max(1, Math.min(MAX.period, parseInt(v, 10) || 1));
        while (pool.period.length < n) pool.period.push("0");
        while (pool.period.length > n) pool.period.pop();
        renderPools();
        scheduleSolve();
      })
    );
    card.append(grid);

    const periodWrap = el("div", {});
    periodWrap.append(el("div", { class: "subhead", text: "周期基础量（每拍）" }));
    const periodRow = el("div", { class: "period-row" });
    pool.period.forEach((val, j) => {
      periodRow.append(
        el("input", {
          class: "cell",
          value: val,
          "aria-label": `第 ${j} 拍基础量`,
          inputmode: "numeric",
          spellcheck: "false",
          oninput: (e) => {
            pool.period[j] = e.target.value;
            scheduleSolve();
          },
        })
      );
    });
    periodWrap.append(periodRow);
    card.append(periodWrap);

    const upWrap = el("div", {});
    upWrap.append(el("div", { class: "subhead", text: "升级门槛 → 倍率" }));
    const upList = el("div", { class: "upgrades-list" });
    if (pool.upgrades.length === 0) {
      upList.append(el("div", { class: "row-empty", text: "无升级门槛" }));
    }
    pool.upgrades.forEach((pair, j) => {
      const row = el("div", { class: "upgrade-row" });
      row.append(
        el("input", {
          value: pair[0],
          "aria-label": "门槛",
          inputmode: "numeric",
          spellcheck: "false",
          oninput: (e) => {
            pool.upgrades[j][0] = e.target.value;
            scheduleSolve();
          },
        }),
        el("span", { class: "arrow", text: "→" }),
        el("input", {
          value: pair[1],
          "aria-label": "倍率",
          inputmode: "numeric",
          spellcheck: "false",
          oninput: (e) => {
            pool.upgrades[j][1] = e.target.value;
            scheduleSolve();
          },
        }),
        el("button", {
          class: "icon small",
          type: "button",
          text: "✕",
          "aria-label": "删除门槛",
          onclick: () => {
            pool.upgrades.splice(j, 1);
            renderPools();
            scheduleSolve();
          },
        })
      );
      upList.append(row);
    });
    upWrap.append(upList);
    const addUpg = el("button", {
      class: "small ghost",
      type: "button",
      text: "＋ 门槛",
      style: "margin-top:0.45rem;",
      onclick: () => {
        let last = 0n;
        if (pool.upgrades.length) {
          try {
            last = BigInt(pool.upgrades[pool.upgrades.length - 1][0]);
          } catch {
            last = 0n;
          }
        }
        pool.upgrades.push([(last + 10n).toString(), "2"]);
        renderPools();
        scheduleSolve();
      },
    });
    upWrap.append(addUpg);
    card.append(upWrap);

    list.append(card);
  });
  updateCounts();
}

function renderPoolBadges() {
  const seen = new Map();
  for (const p of model.pools) seen.set(p.id, (seen.get(p.id) || 0) + 1);
  $("poolList").querySelectorAll(".pool-card").forEach((card, idx) => {
    const pool = model.pools[idx];
    if (!pool) return;
    let badge = card.querySelector(".dup-badge");
    if ((seen.get(pool.id) || 0) > 1) {
      if (!badge) {
        badge = el("span", { class: "dup-badge", text: "id 重复" });
        card.querySelector(".pool-top").insertBefore(badge, card.querySelector(".switch"));
      }
    } else if (badge) {
      badge.remove();
    }
  });
}

function labeledInput(cls, label, value, oninput) {
  return el("label", { class: "field" }, [
    el("span", { text: label }),
    el("input", {
      class: cls,
      value,
      inputmode: "numeric",
      spellcheck: "false",
      oninput: (e) => oninput(e.target.value),
    }),
  ]);
}

/* ---------------------------------------------------------------- */
/* Rendering: settings & queries                                     */
/* ---------------------------------------------------------------- */

function poolOptions(selected) {
  return model.pools.map((p) =>
    el("option", { value: p.id, selected: p.id === selected }, [p.id || "(未命名)"])
  );
}

// Cap how many setting rows are mounted at once. Each row carries a pool
// <select>, and thousands of native selects are slow to lay out. The list is
// purely an editor for `model.settings`; the rest stay in the model.
const SETTINGS_PAGE = 200;
let settingsShown = SETTINGS_PAGE;

function renderSettingRows() {
  const wrap = $("settingRows");
  wrap.replaceChildren();
  const total = model.settings.length;
  if (total === 0) {
    wrap.append(el("div", { class: "row-empty", text: "尚未添加设置。" }));
  }
  const shown = Math.min(total, Math.max(settingsShown, SETTINGS_PAGE));
  // Build the option set once per render and clone it into each select.
  const optionTemplate = document.createElement("template");
  const protoSelect = document.createElement("select");
  for (const p of model.pools) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.id || "(未命名)";
    protoSelect.append(opt);
  }
  optionTemplate.content.append(protoSelect);

  const frag = document.createDocumentFragment();
  for (let idx = 0; idx < shown; idx++) {
    const s = model.settings[idx];
    const row = el("div", { class: "row-item setting-row" });
    const poolSelect = protoSelect.cloneNode(true);
    poolSelect.value = s.pool;
    poolSelect.addEventListener("change", (e) => {
      s.pool = e.target.value;
      scheduleSolve();
    });
    row.append(
      el("input", {
        value: s.tick,
        "aria-label": "设置拍",
        inputmode: "numeric",
        spellcheck: "false",
        oninput: (e) => {
          s.tick = e.target.value;
          scheduleSolve();
        },
      }),
      poolSelect,
      selectEl(
        [
          el("option", { value: "on", selected: s.field === "on" }, ["开关"]),
          el("option", { value: "phase", selected: s.field === "phase" }, ["相位"]),
        ],
        (v) => {
          s.field = v;
          if (v === "on") s.value = true;
          else s.value = "0";
          renderSettingRows();
          scheduleSolve();
        }
      ),
      s.field === "on"
        ? selectEl(
            [
              el("option", { value: "1", selected: s.value === true }, ["启用"]),
              el("option", { value: "0", selected: s.value !== true }, ["暂停"]),
            ],
            (v) => {
              s.value = v === "1";
              scheduleSolve();
            }
          )
        : el("input", {
            value: s.value,
            "aria-label": "相位值",
            inputmode: "numeric",
            spellcheck: "false",
            oninput: (e) => {
              s.value = e.target.value;
              scheduleSolve();
            },
          }),
      el("button", {
        class: "del icon small",
        type: "button",
        text: "✕",
        "aria-label": "删除设置",
        onclick: () => {
          model.settings.splice(idx, 1);
          renderAll();
        },
      })
    );
    frag.append(row);
  }
  wrap.append(frag);
  if (shown < total) {
    wrap.append(
      el("button", {
        class: "ghost small",
        type: "button",
        text: `显示更多（已显示 ${shown} / ${total}）`,
        style: "margin-top:0.5rem;",
        onclick: () => {
          settingsShown = shown + SETTINGS_PAGE;
          renderSettingRows();
        },
      })
    );
  }
  updateCounts();
}

function selectEl(options, onchange) {
  const sel = el("select", {
    onchange: (e) => onchange(e.target.value),
  });
  for (const o of options) sel.append(o);
  return sel;
}

function renderQueryRows() {
  const wrap = $("queryRows");
  wrap.replaceChildren();
  if (model.queries.length === 0) {
    wrap.append(el("div", { class: "row-empty", text: "尚未添加查询。" }));
  }
  model.queries.forEach((q, idx) => {
    const row = el("div", { class: "row-item query-row" });
    row.append(
      selectEl(
        [
          el("option", { value: "at", selected: q.kind === "at" }, ["拍首状态"]),
          el("option", { value: "firstTotal", selected: q.kind === "firstTotal" }, ["总珠首达"]),
        ],
        (v) => {
          q.kind = v;
          renderQueryRows();
          scheduleSolve();
        }
      ),
      el("input", {
        value: q.value,
        "aria-label": q.kind === "at" ? "查询拍" : "目标总珠",
        inputmode: "numeric",
        spellcheck: "false",
        oninput: (e) => {
          q.value = e.target.value;
          scheduleSolve();
        },
      }),
      el("button", {
        class: "del icon small",
        type: "button",
        text: "✕",
        "aria-label": "删除查询",
        onclick: () => {
          model.queries.splice(idx, 1);
          renderAll();
        },
      })
    );
    wrap.append(row);
  });
  updateCounts();
}

function updateCounts() {
  const poolChip = $("poolCount");
  poolChip.textContent = `池 ${model.pools.length} / ${MAX.pools}`;
  poolChip.classList.toggle("over", model.pools.length > MAX.pools);

  const upgTotal = model.pools.reduce((a, p) => a + p.upgrades.length, 0);
  const settingChip = $("settingCount");
  settingChip.textContent = `设置 ${model.settings.length} / ${MAX.settings} · 门槛 ${upgTotal} / ${MAX.upgrades}`;
  settingChip.classList.toggle("over", model.settings.length > MAX.settings || upgTotal > MAX.upgrades);

  const queryChip = $("queryCount");
  queryChip.textContent = `查询 ${model.queries.length} / ${MAX.queries}`;
  queryChip.classList.toggle("over", model.queries.length > MAX.queries);
}

/* ---------------------------------------------------------------- */
/* Solve + render results                                            */
/* ---------------------------------------------------------------- */

let solveTimer = null;
function scheduleSolve() {
  if (solveTimer) clearTimeout(solveTimer);
  solveTimer = setTimeout(runSolve, 60);
}

function showNotices() {
  const box = $("notices");
  box.replaceChildren();
  if (!statusMessage) return;
  const cls = statusMessage.kind === "error" ? "notice error" : "notice info";
  const node = el("div", { class: cls }, [el("strong", { text: statusMessage.title })]);
  if (statusMessage.lines && statusMessage.lines.length) {
    const ul = el("ul", {});
    for (const line of statusMessage.lines) ul.append(el("li", {}, [line]));
    node.append(ul);
  }
  box.append(node);
}

function toBigSafely(str) {
  if (typeof str === "string" && /^\d+$/.test(str.trim())) return BigInt(str.trim());
  return null;
}

function validateModel() {
  const errors = [];
  if (model.pools.length > MAX.pools) errors.push(`池子 ${model.pools.length} 个，超过上限 ${MAX.pools}。`);
  if (model.settings.length > MAX.settings) errors.push(`设置 ${model.settings.length} 条，超过上限 ${MAX.settings}。`);
  if (model.queries.length > MAX.queries) errors.push(`查询 ${model.queries.length} 条，超过上限 ${MAX.queries}。`);
  const upgTotal = model.pools.reduce((a, p) => a + p.upgrades.length, 0);
  if (upgTotal > MAX.upgrades) errors.push(`升级门槛合计 ${upgTotal} 个，超过上限 ${MAX.upgrades}。`);

  const ids = new Set();
  model.pools.forEach((p, i) => {
    if (!p.id) errors.push(`第 ${i + 1} 个池子缺少 id。`);
    else if (ids.has(p.id)) errors.push(`池 id「${p.id}」重复。`);
    ids.add(p.id);
    if (toBigSafely(p.unit) === null || BigInt(p.unit) <= 0n) errors.push(`池「${p.id || i + 1}」的 unit 必须是正整数。`);
    if (p.period.length > MAX.period) errors.push(`池「${p.id}」周期长度超过 ${MAX.period}。`);
    p.period.forEach((v, j) => {
      if (toBigSafely(v) === null) errors.push(`池「${p.id}」第 ${j} 拍基础量「${v}」不是非负整数。`);
    });
    if (toBigSafely(p.phase) === null) errors.push(`池「${p.id}」初始相位「${p.phase}」不是非负整数。`);
    let last = null;
    p.upgrades.forEach((u, j) => {
      const th = toBigSafely(u[0]);
      const mul = toBigSafely(u[1]);
      if (th === null || th <= 0n) errors.push(`池「${p.id}」第 ${j + 1} 个门槛必须是正整数。`);
      if (mul === null || mul <= 0n) errors.push(`池「${p.id}」第 ${j + 1} 个倍率必须是正整数。`);
      if (th !== null) {
        if (last !== null && th <= last) errors.push(`池「${p.id}」门槛必须严格递增（第 ${j + 1} 个）。`);
        last = th;
      }
    });
  });
  model.settings.forEach((s, i) => {
    if (toBigSafely(s.tick) === null) errors.push(`第 ${i + 1} 条设置的拍「${s.tick}」不是非负整数。`);
    if (!ids.has(s.pool)) errors.push(`第 ${i + 1} 条设置指向不存在的池「${s.pool}」。`);
    if (s.field === "phase" && toBigSafely(s.value) === null) errors.push(`第 ${i + 1} 条设置的相位「${s.value}」不是非负整数。`);
  });
  model.queries.forEach((q, i) => {
    if (toBigSafely(q.value) === null) errors.push(`第 ${i + 1} 条查询的值「${q.value}」不是非负整数。`);
  });
  if (toBigSafely(model.horizon) === null) errors.push(`horizon「${model.horizon}」不是非负整数。`);
  return errors;
}

function runSolve() {
  if (solveTimer) {
    clearTimeout(solveTimer);
    solveTimer = null;
  }
  ensureDefaults();
  const errors = validateModel();
  if (errors.length) {
    statusMessage = { kind: "error", title: "还不能核算，请先修正：", lines: errors.slice(0, 12) };
    showNotices();
    $("results").replaceChildren(el("div", { class: "row-empty", text: "修正输入后自动重新核算。" }));
    return;
  }
  statusMessage = null;
  showNotices();

  const doc = modelToDocument(model);
  let solved;
  const t0 = performance.now();
  try {
    const aquarium = new Aquarium(doc);
    solved = aquarium.solve({ viewTick });
  } catch (err) {
    statusMessage = { kind: "error", title: "核算失败：", lines: [err.message] };
    showNotices();
    return;
  }
  const wall = performance.now() - t0;
  lastSolve = { solved, wall, model: clone(model) };

  // Mark the solve complete before the (sometimes heavy) DOM render, so the
  // measured time reflects the computation and the status is immediate.
  const status = $("statusLine");
  const unreached = solved.results.filter((r) => r.type === "firstTotal" && !r.reached).length;
  const parts = [
    el("span", { class: "ok", text: "● 已核算" }),
    ` · ${solved.stats.segments} 段 · ${solved.stats.upgradeEvents} 次升级 · ${solved.stats.solveMs.toFixed(1)} ms`,
  ];
  if (unreached) {
    parts.push(el("span", { style: "color:var(--coral)", text: ` · ${unreached} 条反查未在 horizon 内达到` }));
  }
  status.replaceChildren(...parts);

  renderResults(solved, wall);
}

function renderResults(solved, wall) {
  const { results, stats, endState, upgradeSchedule } = solved;
  const resWrap = $("results");
  resWrap.replaceChildren();

  const atCount = results.filter((r) => r.type === "at").length;
  const firstCount = results.length - atCount;

  const strip = el("div", { class: "stat-strip" });
  strip.append(
    statTile("终点总珠 · horizon", abbrInt(endState.totalBeads.toString()), true, "wide"),
    statTile("查询", `${results.length}`, false),
    statTile("升级事件", `${stats.upgradeEvents}`, false),
    statTile("周期段", `${stats.segments}`, false)
  );
  resWrap.append(strip);

  if (results.length === 0) {
    resWrap.append(el("div", { class: "row-empty", text: "还没有查询。在上方添加「拍首状态」或「总珠首达」。" }));
  }

  // Build into a fragment and mount once; with 512 snapshot tables this keeps
  // layout to a single pass instead of one per card.
  const frag = document.createDocumentFragment();

  // Compact table of unreached reverse lookups, shown before the detail cards.
  const unreached = results.filter((r) => r.type === "firstTotal" && !r.reached);
  if (unreached.length) {
    const box = el("div", { class: "query-result" });
    box.append(
      el("div", { class: "qr-head" }, [
        el("span", { class: "tag firstTotal", text: "未达到" }),
        el("span", { text: `${unreached.length} 条总珠首达在 horizon 内未达到` }),
      ])
    );
    const targets = unreached.map((r) => groupDigits(r.target.toString()));
    box.append(
      el("div", { class: "target-list", text: targets.join(" · ") })
    );
    frag.append(box);
  }

  for (const r of results) {
    const card = el("div", { class: "query-result" });
    if (r.type === "at") {
      card.append(
        el("div", { class: "qr-head" }, [
          el("span", { class: "tag", text: "拍首状态" }),
          el("span", { text: `T = ${groupDigits(r.tick)}` }),
          el("span", { class: "answer", text: `总珠 ${groupDigits(r.totalBeads.toString())}` }),
        ]),
        renderSnapshotTable(r)
      );
    } else {
      const missed = !r.reached;
      card.append(
        el("div", { class: "qr-head" }, [
          el("span", { class: "tag firstTotal", text: "总珠首达" }),
          el("span", { text: `目标 ${groupDigits(r.target.toString())}` }),
          el(
            "span",
            { class: missed ? "answer unreached" : "answer" },
            [missed ? "horizon 内未达到" : `首达于 T = ${groupDigits(r.tick.toString())}`]
          ),
        ])
      );
      if (!missed) {
        card.append(
          el("div", { class: "row-empty", style: "margin-top:0.3rem;" }, [
            `已结算 ${groupDigits(r.tick.toString())} 拍，总珠恰达目标的那一拍。`,
          ])
        );
      }
    }
    frag.append(card);
  }
  resWrap.append(frag);

  renderUpgradeTimeline(upgradeSchedule);
  renderPoolSummary(endState, upgradeSchedule, stats);

  $("timing").textContent = `跳时 ${stats.solveMs.toFixed(1)} ms · 计时 ${wall.toFixed(1)} ms`;

  const meta = $("meta");
  meta.replaceChildren(
    el("span", {}, [el("b", { text: "horizon " }), groupDigits(model.horizon)]),
    el("span", {}, [el("b", { text: "池 " }), String(model.pools.length)]),
    el("span", {}, [el("b", { text: "设置 " }), String(model.settings.length)]),
    el("span", {}, [el("b", { text: "段 " }), String(stats.segments)]),
    el("span", {}, [el("b", { text: "升级 " }), String(stats.upgradeEvents)])
  );

  renderViewState(solved.viewState);
}

function statTile(k, v, accent, extraClass) {
  return el("div", { class: extraClass ? `stat ${extraClass}` : "stat" }, [
    el("div", { class: "k", text: k }),
    el("div", { class: accent ? "v accent" : "v", text: v }),
  ]);
}

function renderSnapshotTable(snap) {
  const wrap = el("div", { class: "table-wrap" });
  const table = el("table", { class: "pools" });
  const thead = el("thead", {}, [
    el("tr", {}, [
      el("th", { text: "池" }),
      el("th", { text: "珠" }),
      el("th", { text: "余量" }),
      el("th", { text: "倍率" }),
      el("th", { text: "状态" }),
      el("th", { text: "相位" }),
      el("th", { text: "已升级" }),
    ]),
  ]);
  const tbody = el("tbody", {});
  for (const p of snap.pools) {
    tbody.append(
      el("tr", {}, [
        el("td", { text: p.id }),
        el("td", { text: groupDigits(p.beads.toString()) }),
        el("td", { text: groupDigits(p.remainder.toString()) }),
        el("td", { class: "multi-chip", text: `×${groupDigits(p.multiplier.toString())}` }),
        el(
          "td",
          {},
          [el("span", { class: p.enabled ? "pill on" : "pill off", text: p.enabled ? "启用" : "暂停" })]
        ),
        el("td", { text: p.phase.toString() }),
        el("td", { text: p.upgradesApplied.toString() }),
      ])
    );
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function renderPoolSummary(endState, schedule, stats) {
  const wrap = $("poolSummary");
  wrap.replaceChildren();
  const table = el("table", { class: "pools" });
  table.append(
    el("thead", {}, [
      el("tr", {}, [
        el("th", { text: "池" }),
        el("th", { text: "珠" }),
        el("th", { text: "余量" }),
        el("th", { text: "倍率" }),
        el("th", { text: "升级拍" }),
      ]),
    ])
  );
  const tbody = el("tbody", {});
  for (const p of endState.pools) {
    const events = schedule[p.id] || [];
    const ticks = events.map((e) => groupDigits(e.effectiveTick.toString()));
    const tickText = ticks.length ? ticks.join(" / ") : "—";
    tbody.append(
      el("tr", {}, [
        el("td", { text: p.id }),
        el("td", { text: abbrInt(p.beads.toString()) }),
        el("td", { text: groupDigits(p.remainder.toString()) }),
        el("td", { class: "multi-chip", text: `×${groupDigits(p.multiplier.toString())}` }),
        el("td", {
          class: "tick-cell",
          text: tickText,
          title: events.length ? events.map((e) => `门槛 ${e.threshold} → ×${e.multiplier} @ 第 ${e.effectiveTick} 拍`).join("\n") : "无升级",
        }),
      ])
    );
  }
  table.append(tbody);
  const scroll = el("div", { class: "table-wrap" });
  scroll.append(table);
  wrap.append(scroll);
}

function renderUpgradeTimeline(schedule) {  const wrap = $("upgradeTimeline");
  wrap.replaceChildren();
  const entries = Object.entries(schedule).filter(([, ev]) => ev.length > 0);
  if (entries.length === 0) {
    wrap.append(el("div", { class: "row-empty", text: "horizon 内没有触发任何升级。" }));
    return;
  }
  const box = el("div", { class: "upg-timeline" });
  for (const [id, events] of entries) {
    const poolBox = el("div", { class: "upg-pool" }, [el("div", { class: "name", text: id })]);
    const list = el("div", { class: "upg-events" });
    for (const e of events) {
      list.append(
        el("div", { class: "upg-event" }, [
          el("span", { text: `累计 ${groupDigits(e.threshold.toString())} → ×${groupDigits(e.multiplier.toString())}` }),
          el("span", { class: "tick", text: `生效于 ${groupDigits(e.effectiveTick.toString())} 拍` }),
        ])
      );
    }
    poolBox.append(list);
    box.append(poolBox);
  }
  wrap.append(box);
}

function renderViewState(snap) {
  const box = $("viewState");
  box.replaceChildren();
  if (!snap) return;
  box.append(
    el("div", { class: "qr-head", style: "margin-bottom:0.6rem;" }, [
      el("span", { class: "tag", text: "拍首" }),
      el("span", { text: `T = ${groupDigits(viewTick)}` }),
      el("span", { class: "answer", text: `总珠 ${groupDigits(snap.totalBeads.toString())}` }),
    ]),
    renderSnapshotTable(snap)
  );
}

/* ---------------------------------------------------------------- */
/* Import / export                                                   */
/* ---------------------------------------------------------------- */

function parseJsonText(text) {
  const trimmed = text.trim();
  if (!trimmed) throw new InputError("文本框为空。");
  return parseExactJson(trimmed);
}

function applyDocument(document, message) {
  try {
    loadModelFromDocument(document);
  } catch (err) {
    statusMessage = { kind: "error", title: "导入失败：", lines: [err.message] };
    showNotices();
    return;
  }
  // Validate by constructing the engine once.
  try {
    // eslint-disable-next-line no-new
    new Aquarium(modelToDocument(model));
  } catch (err) {
    statusMessage = { kind: "error", title: "导入的文件不符合规则：", lines: [err.message] };
    showNotices();
    renderAll();
    return;
  }
  statusMessage = { kind: "info", title: message, lines: [] };
  showNotices();
  renderAll();
}

function exportSettingsText() {
  const doc = buildSettingsExport(model);
  return JSON.stringify(doc, null, 2);
}

function exportResultsText() {
  if (!lastSolve) return null;
  const { solved } = lastSolve;
  const doc = buildResultsExport(
    solved.stats.horizon,
    solved.results,
    solved.upgradeSchedule,
    solved.endState
  );
  return JSON.stringify(doc, null, 2);
}

function downloadOrCopy(text, filename) {
  // Artifact viewers block <a download>; copying always works and is the
  // primary path. We also try a download for local use, ignoring failure.
  $("ioText").value = text;
  copyText(text, `已放入文本框（${filename}）。可点「复制文本框」保存。`);
  try {
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    /* ignore */
  }
}

function copyText(text, okMessage) {
  const done = () => toast(okMessage || "已复制。");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => {
      selectIoText();
      toast("无法直接复制，已选中文本，请按 Ctrl/⌘+C。");
    });
  } else {
    selectIoText();
    toast("已选中文本，请按 Ctrl/⌘+C。");
  }
}

function selectIoText() {
  const ta = $("ioText");
  ta.focus();
  ta.select();
}

let toastTimer = null;
function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 2600);
}

/* ---------------------------------------------------------------- */
/* Wiring                                                            */
/* ---------------------------------------------------------------- */

function renderAll() {
  ensureDefaults();
  renderPools();
  renderSettingRows();
  renderQueryRows();
  $("horizonInput").value = model.horizon;
  runSolve();
}

function bind() {
  $("runBtn").addEventListener("click", runSolve);
  $("resetBtn").addEventListener("click", () => {
    loadModelFromDocument(parseExactJson(SAMPLE_DOCUMENT_TEXT));
    statusMessage = { kind: "info", title: "已载入示例。", lines: [] };
    showNotices();
    renderAll();
  });
  $("horizonInput").addEventListener("input", (e) => {
    model.horizon = e.target.value;
    scheduleSolve();
  });

  $("addPool").addEventListener("click", () => {
    if (model.pools.length >= MAX.pools) {
      toast(`最多 ${MAX.pools} 个池子。`);
      return;
    }
    let n = model.pools.length + 1;
    const ids = new Set(model.pools.map((p) => p.id));
    while (ids.has(`pool${n}`)) n++;
    model.pools.push({
      id: `pool${n}`,
      unit: "1",
      period: ["1"],
      on: true,
      phase: "0",
      upgrades: [],
    });
    renderPools();
    scheduleSolve();
  });

  $("addSettingOn").addEventListener("click", () => {
    model.settings.push({ tick: "0", pool: model.pools[0]?.id || "", field: "on", value: false });
    renderSettingRows();
    scheduleSolve();
  });
  $("addSettingPhase").addEventListener("click", () => {
    model.settings.push({ tick: "0", pool: model.pools[0]?.id || "", field: "phase", value: "0" });
    renderSettingRows();
    scheduleSolve();
  });
  $("addQueryAt").addEventListener("click", () => {
    model.queries.push({ kind: "at", value: "0" });
    renderQueryRows();
    scheduleSolve();
  });
  $("addQueryFirst").addEventListener("click", () => {
    model.queries.push({ kind: "firstTotal", value: "1" });
    renderQueryRows();
    scheduleSolve();
  });

  $("importBtn").addEventListener("click", () => {
    let document;
    try {
      document = parseJsonText($("ioText").value);
    } catch (err) {
      statusMessage = { kind: "error", title: "JSON 无法解析：", lines: [err.message] };
      showNotices();
      return;
    }
    applyDocument(document, "已导入。");
  });

  $("exportSettingsBtn").addEventListener("click", () => {
    downloadOrCopy(exportSettingsText(), "aquarium-settings.json");
  });
  $("exportResultsBtn").addEventListener("click", () => {
    const text = exportResultsText();
    if (!text) {
      toast("还没有可导出的核算结果。");
      return;
    }
    downloadOrCopy(text, "aquarium-results.json");
  });
  $("copyBtn").addEventListener("click", () => {
    copyText($("ioText").value || "");
  });

  $("fileBtn").addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      $("ioText").value = String(reader.result || "");
      try {
        const document = parseExactJson(String(reader.result || ""));
        applyDocument(document, `已导入 ${file.name}。`);
      } catch (err) {
        statusMessage = { kind: "error", title: "文件无法解析：", lines: [err.message] };
        showNotices();
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });

  $("viewBtn").addEventListener("click", () => {
    viewTick = $("viewTick").value;
    runSolve();
  });
  $("viewTick").addEventListener("input", (e) => {
    viewTick = e.target.value;
    scheduleSolve();
  });
}

/* ---------------------------------------------------------------- */
/* Boot                                                              */
/* ---------------------------------------------------------------- */

function boot() {
  bind();
  loadModelFromDocument(parseExactJson(SAMPLE_DOCUMENT_TEXT));
  renderAll();
}

if (typeof window !== "undefined") {
  window.__aquariumReady = true;
  boot();
}
