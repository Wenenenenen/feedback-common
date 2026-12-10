// 管廊铭牌初核：两步流程彼此独立。
// 第一步：现场抄下的编号 -> “确认草稿”，任何时候都可编辑、可确认。
// 第二步：仅在主动点击“查原登记”时才加载原登记；并发查询只认最后一次；
//        失败后“重试”仍查询最后一次提交的编号，而不是输入框里的新草稿。
const input = document.querySelector('#code');
const draftOut = document.querySelector('#draft');
const resultOut = document.querySelector('#result');
const retainBtn = document.querySelector('#retain');
const checkBtn = document.querySelector('#check');
const retryBtn = document.querySelector('#retry');

const mode = new URLSearchParams(location.search).get('speed'); // 'slow' | 'retry' | null
const CODE_RE = /^K-(\d{1,4})$/;

let querySeq = 0;              // 查询提交序号：只有最新一次查询允许写入结果栏
let lastSubmittedCode = null;  // 最近一次主动查询提交的编号，重试固定使用它
let registerPromise = null;    // 登记模块加载承诺（在途或已成功）；失败时清空以允许重试
let requestAttempt = 0;        // 登记请求序号，驱动服务端 ?attempt= 分支

const inputCode = () => input.value.trim().toUpperCase();

// 确认草稿：只更新草稿栏，绝不回写输入框，因此值、光标与选区都不受影响。
function confirmDraft() {
  draftOut.textContent = '草稿 ' + input.value.trim();
}

// 原登记按需加载：首次查询才发起脚本下载；在途查询复用同一承诺；失败后允许重新加载。
function loadRegister() {
  if (registerPromise) return registerPromise;
  requestAttempt += 1;
  const path = mode === 'slow'
    ? '/register-slow.js?attempt=' + requestAttempt
    : mode === 'retry'
      ? '/register-retry.js?attempt=' + requestAttempt
      : '/register.js';
  const promise = import(path).then(
    (mod) => mod.default,
    (err) => { registerPromise = null; throw err; },
  );
  registerPromise = promise;
  return promise;
}

async function queryRegister(code) {
  const seq = ++querySeq;
  lastSubmittedCode = code;
  retryBtn.hidden = true;
  const match = CODE_RE.exec(code);
  if (!match) {
    // 格式不符不可能命中登记，直接给出结论，不发起登记脚本下载；
    // 序号已递增，若此前有在途查询，其结果也会因过期而被丢弃。
    resultOut.textContent = code + ' · 无登记';
    return;
  }
  resultOut.textContent = '正在查询 ' + code + ' …';
  try {
    const index = await loadRegister();
    if (seq !== querySeq) return; // 加载期间已有更新的提交，本次结果作废
    const entry = index[Number(match[1]) - 1];
    resultOut.textContent = code + ' · ' + (entry || '无登记');
  } catch {
    if (seq !== querySeq) return; // 过期失败同样不得覆盖最新一次查询的状态
    resultOut.textContent = '原登记暂不可用';
    retryBtn.hidden = false;
  }
}

// 鼠标按下按钮时阻止默认的焦点转移，让输入框保留焦点、光标位置与选区。
for (const btn of [retainBtn, checkBtn, retryBtn]) {
  btn.addEventListener('mousedown', (event) => event.preventDefault());
}

// 监听器在模块求值时立即绑定，不再等待原登记加载完成。
retainBtn.addEventListener('click', confirmDraft);
checkBtn.addEventListener('click', () => queryRegister(inputCode()));
retryBtn.addEventListener('click', () => {
  if (lastSubmittedCode !== null) queryRegister(lastSubmittedCode);
});
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    confirmDraft();
  }
});
