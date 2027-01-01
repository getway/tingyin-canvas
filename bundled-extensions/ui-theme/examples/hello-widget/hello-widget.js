/* hello-widget — 主页组件最小示例，规范见 ../../WIDGETS.md
 * 接入：把本文件作为插件脚本注入主页（ctx.script），或本地调试时
 * 在主页控制台粘贴执行，然后「自定义工作台」勾选「示例组件」。 */
window.TingyinWidgets.register({
  id: 'hello-widget',
  name: '示例组件',
  icon: '👋',
  sizes: ['s', 'm'],
  defaultSize: 's',
  slot: 'home',
  permissions: ['storage'],
  description: '第三方组件示例'
}, function (ctx) {
  var n = ctx.config.clicks || 0;
  ctx.el.innerHTML = '<div style="font-size:13.5px;color:var(--ui-text);margin-bottom:12px">' +
    '你好，我是按规范接入的示例组件 👋</div>' +
    '<button type="button" style="border:1px solid var(--ui-border);background:transparent;' +
    'color:var(--ui-text);border-radius:999px;padding:5px 14px;cursor:pointer">点我计数：' + n + '</button>';
  ctx.el.querySelector('button').onclick = function () {
    n++; ctx.saveConfig({ clicks: n });
    this.textContent = '点我计数：' + n;
  };
  return { destroy: function () {} };
});
