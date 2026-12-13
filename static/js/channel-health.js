/* 执行渠道的「可执行状态」（2026-11-29 用户：「应用的执行渠道也没有可执行状态」）
 *
 * 应用详情页的渠道下拉、调试运行页的「本次渠道」下拉、以及它们旁边的状态点，
 * 用的是同一段判定——只写这一份，别在页面里各抄一遍（改口径时只改这里）。
 *
 * 数据形状 = 服务端 `channels._health_of()`，由 `/api/app-exec?...&probe=1` 下发到
 * 每一行的 `health` 字段：`{online, idle, nodes, online_nodes, queue, local, ...}`。
 * 没带 health（没探测）时如实报「探测中」，不假装在线——假装正常比不显示更糟。
 */
(function () {
  'use strict';

  function num(v) { return Number(v) || 0; }

  /* 一行渠道 → 状态。cls 给 CSS 上色，ok=null 表示「还不知道」。
     「排队」算可用（会等，但跑得成），只有连不上才算不可用——与画布弹层同口径。 */
  function of(channel) {
    var h = channel && channel.health;
    if (!h) return { known: false, ok: null, cls: '', text: '探测中' };
    if (!h.online) {
      return { known: true, ok: false, cls: 'off',
               text: num(h.nodes) ? '离线' : '无可用节点' };
    }
    var busy = num(h.queue) + num(h.local);
    if (!busy) return { known: true, ok: true, cls: 'idle', text: '闲置' };
    return { known: true, ok: true, cls: 'busy', text: '排队 ' + busy };
  }

  /* 原生 <select> 的 <option> 里没法放彩色标记，只能拼在文字后面：
     `仙云宫-1 · 1 台 · 离线`。状态未知就不拼，别让人看到「探测中」四个字
     占着选项名字。 */
  function suffix(channel) {
    var st = of(channel);
    return st.known ? ' · ' + st.text : '';
  }

  /* 旁边那颗状态点：文字说「可用 / 不可用」，颜色只是加速识别。
     排队的机器写「可用 · 排队 2」，用户才知道是要等而不是坏了。
     直接改传进来的元素（渲染一次、之后只改文字与类名），不拼 HTML——页面重排时
     不会把节点换掉，事件与 id 都还在。 */
  function paint(el, st) {
    if (!el) return;
    if (!st || !st.known) {
      el.className = 'chstat';
      el.innerHTML = '<i></i>状态未知';
      return;
    }
    el.className = 'chstat cl-' + st.cls;
    el.innerHTML = '<i></i>' + (st.ok ? '可用' : '不可用') + ' · ' + st.text;
  }

  /* 选中的这条在这个列表里找不到（渠道被删/停用）时，按「未知」处理而不是报错。 */
  function row(rows, id) {
    var want = String(id || '');
    for (var i = 0; i < (rows || []).length; i++) {
      if (String((rows[i] || {}).id || '') === want) return rows[i];
    }
    return null;
  }

  window.ChannelHealth = { of: of, suffix: suffix, paint: paint, row: row };
})();
