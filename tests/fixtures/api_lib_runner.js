/* 前端 API 出口的行为对拍器（Node）。
 *
 * 用法：node api_lib_runner.js '<JSON>'
 *   JSON = { "impls": { "<名字>": "<函数源码>" }, "args": { "<名字>": [[实参...], ...] } }
 *   每个实参元组 × 每个场景跑一遍，输出 { "<名字>": [ {args, scenario, outcome, calls}, ... ] }。
 *
 * 场景覆盖：成功 / 失败 × JSON / 空体 / 非 JSON × detail 是字符串 / 对象；
 * 记录三样东西：返回值、抛出的错（message / status / code / detail）、fetch 收到的 (url, init)。
 * 迁移前后各跑一次，逐项比对——这就是 tests/fixtures/api_lib_expect.json 的来历。
 */
const data = JSON.parse(process.argv[2]);
globalThis.window = {};

const impls = {};
if (data.lib) {
  // 整个 lib 一起求值（出口之间共用传输层），再按名字取出口
  eval(data.lib);
  for (const name of data.exports || []) {
    impls[name] = globalThis.window.TingyinAPI[name];
  }
} else {
  for (const [name, src] of Object.entries(data.impls || {})) {
    impls[name] = eval('(' + src + ')');
  }
}

const SCENARIOS = [
  { id: 'ok-json', ok: true, status: 200, body: '{"a":1}' },
  { id: 'ok-empty', ok: true, status: 200, body: '' },
  { id: 'ok-text', ok: true, status: 200, body: 'hello' },
  { id: 'ok-null', ok: true, status: 200, body: 'null' },
  { id: 'ok-array', ok: true, status: 200, body: '[1,2]' },
  { id: 'bad-detail-string', ok: false, status: 400, body: '{"detail":"说人话"}' },
  { id: 'bad-detail-object', ok: false, status: 409, body: '{"detail":{"message":"m","code":"c"}}' },
  { id: 'bad-empty', ok: false, status: 500, body: '' },
  { id: 'bad-text', ok: false, status: 502, body: 'oops' },
];

function response(sc) {
  return {
    ok: sc.ok,
    status: sc.status,
    text: async () => sc.body,
    json: async () => {
      if (sc.body === '') throw new Error('空响应');
      return JSON.parse(sc.body);
    },
  };
}

function normalizeInit(init) {
  if (init === undefined) return '__undefined__';
  if (init === null) return '__null__';
  const out = {};
  for (const key of Object.keys(init).sort()) {
    const value = init[key];
    out[key] = value === undefined ? '__undefined__' : value;
  }
  return out;
}

async function runOne(fn, args, sc) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init: normalizeInit(init) });
    return response(sc);
  };
  const real = args.map((a) => (a === '__undefined__' ? undefined : a));
  let outcome;
  try {
    const value = await fn(...real);
    outcome = { ok: true, value: value === undefined ? '__undefined__' : value };
  } catch (err) {
    outcome = {
      ok: false,
      message: String(err && err.message),
      status: err && err.status === undefined ? null : err.status,
      code: err && err.code === undefined ? null : err.code,
      detail: err && err.detail === undefined ? null : err.detail,
    };
  }
  globalThis.fetch = prev;
  return { outcome, calls };
}

(async () => {
  const out = {};
  for (const [name, fn] of Object.entries(impls)) {
    const rows = [];
    for (const args of data.args[name] || [[]]) {
      for (const sc of SCENARIOS) {
        const result = await runOne(fn, args, sc);
        rows.push({ args, scenario: sc.id, outcome: result.outcome, calls: result.calls });
      }
    }
    out[name] = rows;
  }
  console.log(JSON.stringify(out));
})().catch((err) => { console.error(err); process.exit(1); });
