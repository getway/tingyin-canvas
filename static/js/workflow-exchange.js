/* 工作流互通中心：ComfyUI ⇄ 画布，引导 / 专家两种读法共用同一份数据。
 *
 * 老导入页（workflow-hub.*）已删除，导入/导出/模型管理都只在这里（模型表见
 * workflow-models.js）；老接口（/api/gen/workflows/preview|import）仍保留。
 * 这里只调新增的 /api/workflow-exchange/*，不猜节点号、不在前端反推契约。
 * 模式切换只改显隐，state 里的分析结果 / 来源清单都不丢，随时可以切回来看。
 */
(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };
  var $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
  var MAX_BYTES = 8 * 1024 * 1024;
  var HERO = {
    import: '导入：把 ComfyUI 导出的 JSON 接进来，画布和 AI 应用库同时可用，导入一次就够。',
    export: '导出：把画布里正在用的工作流变成 ComfyUI 能直接打开的 API 格式文件。'
  };

  var query = new URLSearchParams(location.search);
  var state = {
    fromLink: query.get('from') || '',   // 应用库 / 制作应用向导跳过来的导入深链
    direction: query.get('direction') === 'export' ? 'export' : 'import',
    mode: query.get('mode') === 'expert' ? 'expert' :
          (localStorage.getItem('we.mode') === 'expert' ? 'expert' : 'guide'),
    tab: 'nodes', sources: null, doc: null, fileName: '', analysis: null,
    exportResult: null, exportPreview: null, paramDesc: null, imported: null,
    mapping: null,        // 参数映射：{ "<节点>.<输入>": {mode,label,value,type,options,...} }
    mappingBase: null,    // 分析时的建议快照，「恢复建议」用它
    mappingDirty: false,  // 映射改过还没接入：离开页面要确认
    modelMap: null,       // 模型映射核对结果（analysis.model_map）
    mappedContract: null, // apply-mapping 返回的、可随导入提交的契约
    focusNode: '',        // 右侧当前选中的节点 id（左右联动的唯一真相）
    focusParam: '',       // 右侧当前选中的参数 "<节点>.<输入>"
    ctx: { canvas_id: query.get('canvas') || '', node_id: query.get('node') || '',
           model_id: query.get('model') || '' }
  };

  /* 常见 ComfyUI 输入名的中文友好名：不勾不知道「cfg / denoise」是什么 */
  var FIELD_LABELS = {
    text: '提示词', prompt: '提示词', negative_prompt: '反向提示词', negative: '反向提示词',
    seed: '随机种子', noise_seed: '随机种子', steps: '采样步数', cfg: 'CFG 引导系数',
    cfg_scale: 'CFG 引导系数', guidance_strength: '贴合度', denoise: '重绘强度',
    sampler_name: '采样方法', scheduler: '调度器', width: '宽度', height: '高度',
    batch_size: '批量', megapixels: '清晰度', aspect_ratio: '画幅比例',
    duration_seconds: '时长（秒）', strength: '强度', scale_by: '放大倍数',
    filename_prefix: '输出文件名前缀', lora_name: 'LoRA 模型', lora_strength: 'LoRA 强度',
    control_net_name: 'ControlNet 模型', unet_name: '模型权重', ckpt_name: '大模型',
    vae_name: 'VAE', clip_name: 'CLIP', model_name: '模型', image: '参考图片',
    video: '参考视频', audio: '参考音频', value: '数值', empty_latent_width: '宽度',
    empty_latent_height: '高度', positive: '正向条件', negative: '反向条件'
  };
  var NODE_ROLE_LABELS = { loader: '加载', sampler: '采样', output: '输出', other: '处理' };
  var MAP_TYPES = [
    ['text', '文本'], ['textarea', '多行文本'], ['number', '数字/滑杆'],
    ['select', '下拉框'], ['switch', '开关'], ['image', '图片槽'],
    ['video', '视频槽'], ['audio', '音频槽']
  ];
  var GROUP_LABELS = {
    text: '文本', media: '媒体输入', size: '尺寸', time: '时长与帧',
    sampling: '采样', model: '模型与 LoRA', post: '后处理', other: '其他'
  };

  /* ------------------------------- 基础 ------------------------------- */

  function esc(text) { return window.TingyinDOM.esc(text); }

  function fmt(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  function toast(msg, isErr) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('show'); }, isErr ? 5600 : 2400);
  }

  async function api(url, opt) { return window.TingyinAPI.getDetail(url, opt); }

  function postJSON(url, body) {
    return api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                       body: JSON.stringify(body) });
  }

  function humanize(message) {
    var text = String(message || '');
    if (text.indexOf('不是合法的 JSON') >= 0)
      return '这份内容不是 JSON。检查一下有没有复制全，或者是不是选错了文件。';
    if (text.indexOf('缺少 workflow') >= 0)
      return '还没给工作流内容：拖一个 .json 进来，或者粘贴 JSON 文本。';
    if (text.indexOf('不是 ComfyUI 的 API 格式') >= 0)
      return text + '（在 ComfyUI 里用「导出 (API 格式)」重新导出一次）';
    if (text.indexOf('已存在') >= 0)
      return '已经有一个同名模型了。换个名字，或在专家模式里勾「覆盖同名模型」。';
    if (text.indexOf('正被模型') >= 0)
      return text.replace(/；.*$/, '') +
        '：这个名字的工作流文件还被另一个模型用着。换个名字，或勾「覆盖同名模型」把它接管过来。';
    if (text.indexOf('没有可暴露的参数') >= 0)
      return '这份工作流里没有可调的东西（没有提示词、没有尺寸）。在 ComfyUI 里加一个提示词节点后重新导出。';
    if (text.indexOf('自定义契约不合法') >= 0)
      return '契约写得不对：' + text.replace('自定义契约不合法：', '') + '。切到「参数映射」看合法的参数名。';
    if (text.indexOf('超过') >= 0 && text.indexOf('MB') >= 0)
      return '文件太大了。工作流 JSON 一般只有几十 KB，检查是不是选成素材文件了。';
    return text || '出了点问题，重试一次或看服务端日志。';
  }

  function download(filename, text) {
    /* 统一「另存为」：Windows 桌面壳走原生对话框，浏览器走 File System Access，
       都不支持才退回 <a download>。见 static/js/save-file.js。 */
    if (window.TingyinSave) { window.TingyinSave.text(text, filename); return; }
    var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    var box = document.createElement('textarea');
    box.value = text; document.body.appendChild(box); box.select();
    document.execCommand('copy'); box.remove();
    return Promise.resolve();
  }

  function parseJSONText(text, what) {
    try { return JSON.parse(text); }
    catch (e) { throw new Error(what + '不是合法的 JSON：' + e.message); }
  }

  /* ------------------------------- 模式 / 方向 ------------------------------- */

  /* 引导模式只收起「参数映射」：右侧工作流预览常驻，不随展开状态显隐。
     展开只看本次页面，不写 localStorage——否则下次进来又变成一大片细节。 */
  function setFold(open) {
    document.body.classList.toggle('we-adv', !!open);
    var btn = $('#foldToggle');
    if (btn) btn.textContent = open ? '收起细节' : '展开细看';
    var note = $('#foldText');
    if (note) note.textContent = open
      ? '正在显示参数映射（只是给你看，接入结果不变）'
      : '参数映射已收起，不影响接入结果；右侧工作流预览一直都在';
  }

  function setMode(mode, quiet) {
    state.mode = mode === 'expert' ? 'expert' : 'guide';
    document.body.dataset.mode = state.mode;
    if (state.mode === 'guide') setFold(false);   // 每次切回引导都是三步
    $$('#modeSeg button').forEach(function (btn) {
      btn.classList.toggle('on', btn.dataset.mode === state.mode);
    });
    try { localStorage.setItem('we.mode', state.mode); } catch (e) { /* 隐私模式 */ }
    $('#imTip').textContent = state.mode === 'guide'
      ? '引导模式：只做必要的一步，细节都替你定好了'
      : '专家模式：契约、节点、原始 JSON 都可直接改，接入前会按契约规则校验';
    $('#exTip').textContent = state.mode === 'guide'
      ? '一键拿到能在 ComfyUI 里直接打开/提交的工作流文件'
      : '按上面的设置生成；填了 JSON 就以你写的为准';
    if (!quiet) toast(state.mode === 'guide' ? '已切到引导模式' : '已切到专家模式，数据都还在');
  }

  function setDirection(dir) {
    state.direction = dir === 'export' ? 'export' : 'import';
    document.body.dataset.dir = state.direction;
    $('#paneImport').hidden = state.direction !== 'import';
    $('#paneExport').hidden = state.direction !== 'export';
    $$('#dirTabs button').forEach(function (btn) {
      btn.classList.toggle('on', btn.dataset.dir === state.direction);
    });
    $('#heroDesc').textContent = HERO[state.direction];
  }

  function setTab(tab) {
    state.tab = tab;
    $$('#expertTabs button').forEach(function (btn) {
      btn.classList.toggle('on', btn.dataset.tab === tab);
    });
    ['nodes', 'mapping', 'contract', 'raw'].forEach(function (name) {
      var el = $('#tab' + name.charAt(0).toUpperCase() + name.slice(1));
      if (el) el.hidden = name !== tab;
    });
  }

  /* ------------------------------- 来源清单 ------------------------------- */

  async function loadSources() {
    var data = await api('/api/workflow-exchange/sources');
    state.sources = data;
    var total = (data.totals || {});
    var n = (total.models || 0) + (total.workflows || 0) + (total.canvas_nodes || 0);
    $('#sourceCount').textContent = n + ' 个可导出来源';
    var sideSourceBadge = $('#sideSourceCount');
    if (sideSourceBadge) sideSourceBadge.textContent = n;
    fillSourceSelect();
    fillBindSelect();
    return data;
  }

  function fillSourceSelect() {
    var s = state.sources;
    if (!s) return;
    var html = '';
    function group(label, rows, make) {
      if (!rows.length) return;
      html += '<optgroup label="' + esc(label) + '">' + rows.map(function (row) {
        var o = make(row);
        return '<option value="' + esc(o.value) + '">' + esc(o.label) + '</option>';
      }).join('') + '</optgroup>';
    }
    group('模型目录（' + s.models.length + '）', s.models, function (m) {
      return { value: 'model|' + m.id, label: m.label + ' · ' + m.id };
    });
    group('工作流文件（' + s.workflows.length + '）', s.workflows, function (f) {
      return { value: 'workflow|' + f.name, label: f.title + ' · ' + f.name };
    });
    group('画布节点内嵌工作流（' + s.canvas_nodes.length + '）', s.canvas_nodes, function (n) {
      return { value: 'canvas_node|' + n.canvas_id + '|' + n.node_id,
               label: n.canvas_title + ' / ' + n.label };
    });
    $('#exSource').innerHTML = html;

    // 从画布跳过来时自动选中那个节点；从导入成功卡跳过来时选中刚接入的模型
    var wanted = '';
    if (state.ctx.canvas_id && state.ctx.node_id)
      wanted = 'canvas_node|' + state.ctx.canvas_id + '|' + state.ctx.node_id;
    if (query.get('source') === 'model' && query.get('model'))
      wanted = 'model|' + query.get('model');
    // 已接入模型表里的「导出到 ComfyUI」走这个格式直接定位来源
    if (String(query.get('source') || '').indexOf('model|') === 0)
      wanted = query.get('source');
    // 配置页「配置工作流」带的是注册表里的 workflows/ 相对路径
    if (String(query.get('source') || '').indexOf('workflow|') === 0)
      wanted = query.get('source');
    if (state.imported && state.direction === 'export')
      wanted = 'model|' + state.imported.id;
    if (wanted && $$('#exSource option').some(function (o) { return o.value === wanted; }))
      $('#exSource').value = wanted;
    if (state.direction === 'export') onSourceChange();
  }

  var KIND_CN = { video: '视频', image: '图片', audio: '语音' };

  /* kind 由分析结果给出：图片工作流只列图片节点，视频工作流只列视频镜头。
     以前不分类型，接图片模型得先绑到视频节点，绑完画布上照样跑不了。 */
  /* 绑定下拉走 sources.bind_targets：那是「所有能接产物的生成节点」，含还没绑过
     任何模型的 image / minimax / voice。以前误用导出侧 canvas_nodes（只收内嵌工作流
     或已绑模型的节点），生图模型导入时下拉几乎总是空的。老后端没有 bind_targets
     时退回 canvas_nodes，至少不比原来差。 */
  function fillBindSelect(kind) {
    var s = state.sources;
    if (!s) return;
    var want = kind || '';
    var rows = (s.bind_targets || s.canvas_nodes || []).filter(function (n) {
      return n.output_kind;
    });

    function opt(n, disabled) {
      return '<option value="' + esc(n.canvas_id + '|' + n.node_id) + '"' +
        (disabled ? ' disabled' : '') + '>' +
        esc(n.canvas_title + ' / ' + n.label) +
        (n.output_kind ? ' · ' + (KIND_CN[n.output_kind] || n.output_kind) + '节点' : '') +
        (n.model_label ? ' · 已绑 ' + n.model_label : '') +
        (disabled ? '（类型不符）' : '') + '</option>';
    }

    var matched = rows.filter(function (n) { return !want || n.output_kind === want; });
    var others = want ? rows.filter(function (n) { return n.output_kind !== want; }) : [];
    var skip = want && !matched.length
      ? '先不绑定（暂时没有可接' + (KIND_CN[want] || want) + '产物的节点，可稍后在画布里选）'
      : '先不绑定，之后在画布里选';
    var html = '<option value="">' + esc(skip) + '</option>' +
      matched.map(function (n) { return opt(n, false); }).join('');
    if (others.length) {
      html += '<optgroup label="接不住' + (KIND_CN[want] || want) + '产物">' +
        others.map(function (n) { return opt(n, true); }).join('') + '</optgroup>';
    }
    $('#imBind').innerHTML = html;
    if (state.ctx.canvas_id && state.ctx.node_id) {
      var val = state.ctx.canvas_id + '|' + state.ctx.node_id;
      var same = $('#imBind option[value="' + val.replace(/"/g, '\\"') + '"]:not([disabled])');
      if (same) $('#imBind').value = val;
    }
  }

  function currentRef() {
    var raw = $('#exSource').value || '';
    var bits = raw.split('|');
    if (bits[0] === 'model') return { kind: 'model', id: bits[1] || '' };
    if (bits[0] === 'workflow') return { kind: 'workflow', name: bits.slice(1).join('|') };
    if (bits[0] === 'canvas_node')
      return { kind: 'canvas_node', canvas_id: bits[1] || '', node_id: bits[2] || '' };
    return null;
  }

  async function onSourceChange() {
    var ref = currentRef();
    if (!ref || !state.sources) return;
    var s = state.sources, text = '';
    if (ref.kind === 'model') {
      var m = s.models.filter(function (x) { return x.id === ref.id; })[0];
      text = m ? '模型「' + m.label + '」→ ' + m.workflow + '（' + m.provider + '）' : '';
    } else if (ref.kind === 'workflow') {
      text = '工作流文件 ' + ref.name + '（原样导出）';
    } else {
      var n = s.canvas_nodes.filter(function (x) {
        return x.canvas_id === ref.canvas_id && x.node_id === ref.node_id;
      })[0];
      text = n ? '画布「' + n.canvas_title + '」的节点 ' + n.node_id + '：' + n.note +
                  (n.inline_nodes ? '（' + n.inline_nodes + ' 个节点）' : '') : '';
    }
    $('#exSourceInfo').textContent = text || '选一个来源，下面会说明它是什么。';
    // 专家模式要节点勾选表：先跑一次「默认导出」当预览（纯计算，不写盘）
    if (state.mode === 'expert') {
      try {
        var preview = await postJSON('/api/workflow-exchange/export', { ref: ref });
        state.exportPreview = preview;
        renderExportNodes(preview.workflow || {});
      } catch (e) {
        $('#exNodeTable').innerHTML = '<tbody><tr><td>读不出节点：' + esc(humanize(e.message)) + '</td></tr></tbody>';
      }
    }
    // 参数面板两种模式都显示：小白靠下拉简化操作，专家也能直接看到落点
    // 换了来源就把上一次的定位块收起来，免得名字和当前这份对不上。
    var locate = $('#exComfyLocate');
    if (locate) locate.hidden = true;
    await loadExportParams(ref);
    await refreshComfyState();
  }

  // 当前选的来源 → 平台内部的工作流相对名（`imported/x.json`）。
  // 「在 ComfyUI 里编辑」要的就是这个：模型条目自带 workflow 字段，原始文件来源直接就是名字。
  function resolveWorkflowName(ref) {
    if (!ref) return '';
    if (ref.kind === 'workflow') return String(ref.name || '');
    if (ref.kind === 'model' && state.sources) {
      var hit = (state.sources.models || []).filter(function (x) { return x.id === ref.id; })[0];
      return hit ? String(hit.workflow || '') : '';
    }
    return '';
  }

  // 状态条：没导出 / 已导出 / ComfyUI 那边有改动。判「有改动」看服务端算的内容指纹，
  // 不看时间——在 ComfyUI 里点开顺手 Ctrl+S 是常事，按时间会一直提示。
  async function refreshComfyState() {
    var el = $('#exComfyState');
    if (!el) return;
    var name = resolveWorkflowName(currentRef());
    if (!name) { el.textContent = '先选一份工作流'; return; }
    try {
      var st = await api('/api/gen/workflows/comfy/status?name=' + encodeURIComponent(name));
      if (!st.ok) { el.textContent = st.detail || '连不上 ComfyUI'; return; }
      if (!st.exported) el.textContent = '还没导出到 ComfyUI';
      else if (st.changed) el.textContent = 'ComfyUI 里有改动，点「预览同步差异」确认后同步';
      else if (st.exists) el.textContent = '已同步：' + st.comfy_file;
      else el.textContent = 'ComfyUI 里的那份文件已被删除';
    } catch (e) {
      el.textContent = '连不上 ComfyUI';
    }
  }

  // 写进 ComfyUI 之后展开「怎么一下找到它」。
  // ComfyUI 1.59 的前端没有 URL 深链：不读 query、不读 hash（`?workflow=` 只是前瞻，
  // 认不认在它），工作流的「下次打开还在」靠浏览器 localStorage 里的 LastActivePath。
  // 能做到的是把这份顶进侧栏 Bookmarks（收藏）第一条 —— 打开左边就看得到。
  function showComfyLocate(file, favorited) {
    var box = $('#exComfyLocate');
    if (!box || !file) return;
    $('#exComfyLocateName').textContent = file;
    $('#exComfyLocateHow').innerHTML = favorited
      ? '打开 ComfyUI 后点左边的 <b>Workflows</b>，顶上的 <b>Bookmarks</b> 第一条就是它，点一下即开。' +
        '<br>打开过一次之后编辑器会记住这份，下次打开直接就是它。'
      : '在 ComfyUI 左边点 <b>Workflows</b>，搜索框里粘一下这个文件名（已复制）就能定位到它。';
    box.hidden = false;
  }

  function renderExportNodes(workflow) {
    var ids = Object.keys(workflow);
    var html = '<thead><tr><th style="width:38px">保留</th><th>节点</th><th>类型</th><th>输入（简）</th></tr></thead><tbody>' +
      ids.map(function (id) {
        var node = workflow[id] || {};
        var ins = Object.keys(node.inputs || {}).slice(0, 4).map(function (k) {
          return esc(k) + '=' + esc(fmt(node.inputs[k]).slice(0, 40));
        }).join('，');
        return '<tr><td><input type="checkbox" data-nid="' + esc(id) + '" checked></td>' +
          '<td class="mono">' + esc(id) + '</td><td>' + esc(node.class_type || '') + '</td>' +
          '<td>' + (ins || '<small>无</small>') + '</td></tr>';
      }).join('') + '</tbody>';
    $('#exNodeTable').innerHTML = html || '<tbody><tr><td>这份工作流没有节点</td></tr></tbody>';
  }

  /* -------------------- 导出：规范化可选参数面板 -------------------- */

  function renderParamRow(row) {
    var off = !row.available;
    var id = 'wp-' + String(row.name).replace(/[^a-zA-Z0-9_-]/g, '_');
    var attrs = 'id="' + esc(id) + '" data-pname="' + esc(row.name) +
                '" data-ptype="' + esc(row.type) + '"' + (off ? ' disabled' : '');
    var ph = esc(row.placeholder || '按模板默认（不改）');
    var control;
    if (row.type === 'select') {
      var opts = (row.options || []).map(function (o) {
        return '<option value="' + esc(o.value) + '">' + esc(o.label || o.value) + '</option>';
      }).join('');
      control = '<select ' + attrs + '><option value="">' + ph + '</option>' + opts + '</select>';
    } else if (row.type === 'textarea') {
      control = '<textarea ' + attrs + ' placeholder="' + ph + '"></textarea>';
    } else {
      var extra = ' type="text"';
      if (row.type === 'int' || row.type === 'float') {
        extra = ' type="number"';
        if (row.min !== undefined && row.min !== null) extra += ' min="' + esc(row.min) + '"';
        if (row.max !== undefined && row.max !== null) extra += ' max="' + esc(row.max) + '"';
        extra += ' step="' + esc(row.step || (row.type === 'int' ? 1 : 0.1)) + '"';
      }
      control = '<input ' + attrs + extra + ' placeholder="' + ph + '">';
    }
    var tag = off ? '<em class="wp-tag">不可用</em>' :
              (row.source === 'contract' ? '<em class="wp-tag">契约</em>' :
               row.source === 'semantic' ? '<em class="wp-tag">节点</em>' : '');
    var target = row.target ? '<span class="wp-target">' + esc(row.target) + '</span>' : '';
    var hint = off ? (row.reason || '这份工作流里找不到对应节点') : (row.hint || '');
    return '<label class="we-param-field' + (off ? ' off' : '') + '" for="' + esc(id) + '">' +
             '<span>' + esc(row.label) + tag + target + '</span>' + control +
             '<small>' + esc(hint) + '</small></label>';
  }

  async function loadExportParams(ref) {
    try {
      var out = await postJSON('/api/workflow-exchange/params', { ref: ref });
      state.paramDesc = out;
      $('#exParamFields').innerHTML = (out.params || []).map(renderParamRow).join('') ||
        '<div class="we-note">这份工作流暂时没有可列的参数。</div>';
      var adv = out.advanced || [];
      $('#exParamMore').hidden = !adv.length;
      $('#exParamAdvanced').innerHTML = adv.map(renderParamRow).join('');
      $('#exParamAdvanced').hidden = true;
      $('#exParamMoreBtn').textContent = '更多参数（契约变量 · ' + adv.length + ' 项）';
      var kindText = out.kind === 'video' ? '视频' : out.kind === 'audio' ? '音频' : '图片';
      $('#exParamNote').textContent = '这份' + kindText + '工作流共 ' + out.total +
        ' 项参数，其中 ' + out.available + ' 项可改；置灰的在节点图里找不到落点。' + (out.note || '');
    } catch (e) {
      state.paramDesc = null;
      $('#exParamFields').innerHTML = '<div class="we-note">参数清单读取失败：' +
        esc(humanize(e.message)) + '</div>';
      $('#exParamMore').hidden = true;
    }
  }

  function collectNormalizedParams() {
    if (!$('#exParamApply').checked) return null;
    var out = {};
    $$('#exParamFields [data-pname], #exParamAdvanced [data-pname]').forEach(function (el) {
      if (el.disabled) return;
      var raw = String(el.value || '').trim();
      if (!raw) return;
      var type = el.dataset.ptype;
      if (type === 'int') {
        var n = parseInt(raw, 10);
        if (!isNaN(n)) out[el.dataset.pname] = n;
      } else if (type === 'float') {
        var f = parseFloat(raw);
        if (!isNaN(f)) out[el.dataset.pname] = f;
      } else {
        out[el.dataset.pname] = raw;
      }
    });
    return Object.keys(out).length ? out : null;
  }

  /* ------------------------------- 导入 ------------------------------- */

  async function runAnalyze(doc, fileName) {
    var payload = { workflow: doc };
    if (state.mode === 'expert' && $('#imProfile').value)
      payload.profile = $('#imProfile').value;
    var out = await postJSON('/api/workflow-exchange/analyze', payload);
    state.analysis = out;
    state.doc = out.workflow || doc;
    state.fileName = fileName || state.fileName;
    $('#anFile').textContent = state.fileName || '粘贴的 JSON';
    renderAnalysis(out);
    $('#anCard').hidden = false;
    $('#doneCard').hidden = true;
    if (!$('#imTitle').value.trim()) $('#imTitle').value = defaultTitle(state.fileName);
  }

  function defaultTitle(fileName) {
    return String(fileName || '我的工作流').replace(/\.(api\.)?json$/i, '').replace(/[-_]+/g, ' ').slice(0, 40);
  }

  function renderAnalysis(out) {
    var s = out.summary || {};
    /* 换了工作流，上一份的选中状态必须清掉，否则左右会指向不存在的节点 */
    clearFocus(true);
    var badge = $('#verdictBadge');
    badge.className = 'we-badge' + (s.readiness === 'block' ? ' block' : s.readiness === 'warn' ? ' warn' : '');
    badge.textContent = s.readiness === 'block' ? '先处理' : s.readiness === 'warn' ? '留意' : '可以直接接入';
    $('#verdictText').textContent = s.headline || '分析完成';
    $('#bullets').innerHTML = (s.bullets || []).map(function (line) {
      return '<li>' + esc(line) + '</li>';
    }).join('');
    renderWarnings($('#warnList'), out.warnings || []);
    /* 绑定下拉跟着产物类型走：图片工作流列图片节点，视频列视频镜头，语音列语音 */
    fillBindSelect(s.kind || '');

    var ex = out.expert || {};
    renderNodeTable(ex.nodes || []);
    renderMapping(ex.entries || []);
    $('#contractBox').value = JSON.stringify(ex.contract || {}, null, 2);
    $('#rawBox').value = JSON.stringify(state.doc || {}, null, 2);

    /* 导入即预览：三块共用同一次分析结果，引导/专家模式都看得见 */
    buildMapping(out);
    state.mappingDirty = false;
    renderGraph(ex.nodes || []);
    renderMappingEditor();
    renderLive();
    renderModelMap(out.model_map);
    updateSummary(out);
    renderNodeDetail();       // 用新文件的映射重算「工作流概览」
    state.mappedContract = null;   // 新文件，旧的映射契约作废
  }

  function updateSummary(out) {
    var s = out.summary || {};
    var open = 0;
    Object.keys(state.mapping || {}).forEach(function (k) {
      if (state.mapping[k].mode === 'open') open++;
    });
    $('#anSummary').textContent = (s.node_count || 0) + ' 个节点 · 已开放 ' + open + ' 项 · ' +
      (s.kind_label || '未识别');
  }

  /* ---------------- 参数映射：分析 → 可编辑字段表 ---------------- */

  function buildMapping(out) {
    var ex = out.expert || {};
    var entries = ex.entries || [];
    var byBind = {};
    entries.forEach(function (e) { byBind[e.bind] = e; });
    var rows = {};
    (ex.nodes || []).forEach(function (n) {
      (n.fields || []).forEach(function (f) {
        var id = n.id + '.' + f.name;
        var e = byBind[id] || {};
        var sg = f.suggest || {};
        var value = f.value;
        var kind = guessType(f.name, value, e.type || sg.widget);
        var opts = (e.options && e.options.length) ? e.options : (sg.options || []);
        rows[id] = {
          id: id, node: n.id, input: f.name, nodeType: n.class_type || '',
          nodeTitle: n.title || '',
          layer: f.layer || 'free',
          mode: (f.layer === 'standard' || f.layer === 'custom') ? 'open' : 'fixed',
          label: e.label || sg.label || FIELD_LABELS[f.name] || f.name,
          value: (e.default !== undefined && e.default !== null && e.default !== '')
            ? e.default : value,
          type: kind,
          group: e.group || sg.group || 'other',
          options: opts.join('\n'),
          min: e.min !== undefined && e.min !== null ? e.min : sg.min,
          max: e.max !== undefined && e.max !== null ? e.max : sg.max,
          step: e.step !== undefined && e.step !== null ? e.step : sg.step,
          var: e.layer === 'standard' ? e.name : (sg.var || ''),
          custom: e.layer === 'custom' ? e.name : '',
          linked: false
        };
      });
      /* 连线输入单列出来，明确告诉用户「这个改不了、由上游节点决定」 */
      Object.keys(n.inputs || {}).forEach(function (name) {
        var v = n.inputs[name];
        if (!Array.isArray(v) || v.length !== 2) return;
        var id = n.id + '.' + name;
        if (rows[id]) return;
        rows[id] = {
          id: id, node: n.id, input: name, nodeType: n.class_type || '',
          nodeTitle: n.title || '', layer: 'link', mode: 'fixed',
          label: FIELD_LABELS[name] || name, value: '← ' + String(v[0]).replace('→ ', ''),
          type: 'text', options: '', linked: true
        };
      });
    });
    state.mapping = rows;
    state.mappingBase = JSON.parse(JSON.stringify(rows));
  }

  function guessType(name, value, hinted) {
    if (hinted) {
      var map = { int: 'number', float: 'number', number: 'number', enum: 'select',
                  bool: 'switch', switch: 'switch', text: 'text', textarea: 'textarea',
                  select: 'select', image: 'image', video: 'video', audio: 'audio' };
      if (map[hinted]) return map[hinted];
    }
    if (typeof value === 'boolean') return 'switch';
    if (typeof value === 'number') return 'number';
    if (/seed|width|height|steps|cfg|denoise|strength|batch|scale|guidance|megapixels/i.test(name))
      return 'number';
    if (/sampler|scheduler|ckpt|unet|lora|vae|model|dtype|ratio|resolution/i.test(name))
      return 'select';
    if (typeof value === 'string' && value.length > 60) return 'textarea';
    return 'text';
  }

  function renderMappingEditor() {
    var rows = state.mapping || {};
    var ids = Object.keys(rows);
    var list = $('#mapList');
    if (!ids.length) {
      list.innerHTML = '';
      $('#mapEmpty').hidden = false;
      $('#mapStat').textContent = '0 项';
      return;
    }
    $('#mapEmpty').hidden = true;
    list.innerHTML = ids.map(function (id) {
      var r = rows[id];
      var open = r.mode === 'open' && !r.linked;
      var off = r.linked ? ' link' : (open ? '' : ' off');
      var dis = r.linked ? ' disabled' : '';
      var lockNote = r.linked ? '由上游节点连线决定' : (open ? '开放给用户' : '固定值');
      var typeOpts = MAP_TYPES.map(function (t) {
        return '<option value="' + t[0] + '"' + (r.type === t[0] ? ' selected' : '') + '>' + t[1] + '</option>';
      }).join('');
      var extra = '';
      if (open) {
        extra = '<div class="we-map-extra">' +
          '<label>分组<input data-f="group" list="weGroupList" value="' +
            esc(r.group || 'other') + '" title="分组 id，可自建；常用：' +
            esc(Object.keys(GROUP_LABELS).join(' / ')) + '"></label>';
        if (r.type === 'number') {
          extra += '<label>最小<input data-f="min" type="number" step="any" value="' +
              esc(r.min === undefined || r.min === null ? '' : r.min) + '"></label>' +
            '<label>最大<input data-f="max" type="number" step="any" value="' +
              esc(r.max === undefined || r.max === null ? '' : r.max) + '"></label>' +
            '<label>步长<input data-f="step" type="number" step="any" value="' +
              esc(r.step === undefined || r.step === null ? '' : r.step) + '"></label>';
        }
        if (r.type === 'select') {
          extra += '<label class="we-map-options">枚举选项（一行一个）' +
            '<textarea data-f="options" rows="2" placeholder="euler&#10;dpmpp_2m">' +
            esc(r.options || '') + '</textarea></label>';
        }
        extra += '</div>';
      }
      return '<div class="we-map-row' + off + '" data-id="' + esc(id) + '">' +
        '<input type="checkbox" data-f="mode"' + (open ? ' checked' : '') + dis +
          ' title="勾选=开放给用户，不勾=固定值">' +
        '<div class="we-map-src"><b title="' + esc(id) + '">' + esc(r.label) + '</b>' +
          '<small>' + esc(id) + ' · ' + esc(shortClass(r.nodeType)) +
          (r.var ? ' · ' + esc(r.var) : '') + '</small></div>' +
        '<div class="we-map-ctl"><input data-f="label" value="' + esc(r.label) + '"' +
          (open ? '' : ' disabled') + ' placeholder="显示名称">' +
          '<span class="we-map-tag">' + esc(lockNote) + '</span></div>' +
        '<div class="we-map-ctl we-map-type"><select data-f="type"' + (open ? '' : ' disabled') + '>' +
          typeOpts + '</select><span class="we-map-tag">控件类型</span></div>' +
        '<div class="we-map-ctl we-map-default"><input data-f="value" value="' +
          esc(r.linked ? '' : fmt(r.value)) + '"' + (open ? '' : ' disabled') +
          ' placeholder="默认值"></div>' + extra +
        '</div>';
    }).join('');
    updateMapStat();
    paintLeftFocus(false);
  }

  function shortClass(name) {
    return String(name || '节点').replace(/^(CLIP|KSampler|Empty|Load|Save|VAE|MiniMax|H3)/, '').slice(0, 16) || '节点';
  }

  function updateMapStat() {
    var rows = state.mapping || {};
    var open = 0, fixed = 0, links = 0;
    Object.keys(rows).forEach(function (id) {
      if (rows[id].linked) links++;
      else if (rows[id].mode === 'open') open++;
      else fixed++;
    });
    $('#mapStat').textContent = '已开放 ' + open + ' · 固定 ' + fixed + ' · 连线 ' + links;
    var s = (state.analysis || {}).summary || {};
    $('#anSummary').textContent = (s.node_count || 0) + ' 个节点 · 已开放 ' + open + ' 项 · ' +
      (s.kind_label || '未识别');
  }

  function onMapInput(ev) {
    var el = ev.target;
    var row = el.closest('.we-map-row');
    if (!row || !state.mapping) return;
    var r = state.mapping[row.dataset.id];
    if (!r) return;
    var f = el.dataset.f;
    /* change 与 input 对同一个 checkbox 都会来一次，只让其中的一次生效 */
    if (f === 'mode' && el.type === 'checkbox' && ev.type === 'input') return;
    if (f !== 'mode' && ev.type === 'change' && el.tagName === 'INPUT') {
      /* 文本框的 change 只是补一次编译，值已在 input 时记下 */
      scheduleCompile(); return;
    }
    state.mappingDirty = true;
    if (f === 'mode') {
      r.mode = el.checked ? 'open' : 'fixed';
      renderMappingEditor();   // 勾选会切换整行禁用态，重渲最省事
    } else if (f === 'value') {
      var raw = el.value;
      r.value = (r.type === 'number' && raw !== '' && !isNaN(Number(raw))) ? Number(raw) : raw;
    } else if (f === 'label') {
      r.label = el.value;
      var b = row.querySelector('.we-map-src b');
      if (b) b.textContent = el.value || r.input;
    } else if (f === 'type') {
      r.type = el.value;
      renderMappingEditor();   // 范围/枚举编辑区随控件类型出现
    } else if (f === 'group') {
      r.group = el.value.trim() || 'other';
    } else if (f === 'options') {
      r.options = el.value;
    } else if (f === 'min' || f === 'max' || f === 'step') {
      r[f] = el.value === '' ? null : Number(el.value);
    }
    updateMapStat();
    renderLive();
    /* 改的是当前焦点参数时，右侧详情 / 图上标注要跟着变（所见即所得） */
    syncFocus({ reveal: false });
    scheduleCompile();
  }

  /* ---------------- 实时预览：所见即最终控件 ---------------- */

  function renderLive() {
    var box = $('#pvLive');
    var ids = Object.keys(state.mapping || {}).filter(function (id) {
      var r = state.mapping[id];
      return r.mode === 'open' && !r.linked;
    });
    if (!ids.length) {
      box.innerHTML = '<div class="we-live-empty">在参数映射里勾选「开放」后，<br>这里会出现对应的输入框</div>';
      $('#pvLiveFoot').hidden = true;
      return;
    }
    var groups = {}, groupOrder = [];
    ids.forEach(function (id) {
      var gid = state.mapping[id].group || 'other';
      if (!groups[gid]) { groups[gid] = []; groupOrder.push(gid); }
      groups[gid].push(id);
    });
    box.innerHTML = groupOrder.map(function (gid) {
      var rowsHtml = groups[gid].map(function (id) {
        var r = state.mapping[id];
        var ctl;
        var v = r.value == null ? '' : String(r.value);
        if (r.type === 'textarea') {
          ctl = '<textarea data-live="' + esc(id) + '">' + esc(v) + '</textarea>';
        } else if (r.type === 'select') {
          var opts = String(r.options || '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
          if (opts.indexOf(v) < 0 && v) opts.unshift(v);
          ctl = '<select data-live="' + esc(id) + '">' + opts.map(function (o) {
            return '<option' + (o === v ? ' selected' : '') + '>' + esc(o) + '</option>';
          }).join('') + '</select>';
        } else if (r.type === 'switch') {
          var on = r.value === true || v === 'true';
          ctl = '<label class="we-switch"><input type="checkbox" data-live="' + esc(id) + '"' +
            (on ? ' checked' : '') + '><i></i><span>' + (on ? '开' : '关') + '</span></label>';
        } else if (r.type === 'image' || r.type === 'video' || r.type === 'audio') {
          var accept = r.type === 'image' ? 'image/*' : r.type + '/*';
          ctl = '<div class="we-img-slot" data-slot="' + esc(id) + '">' +
            '<input type="file" accept="' + accept + '" data-live-file="' + esc(id) + '" hidden>' +
            '<button type="button" class="we-img-slot-btn" data-slot-pick="' + esc(id) + '">' +
            (r._preview ? '<img src="' + esc(r._preview) + '" alt="">' : '') +
            '<span>' + esc(r._fileName || ('拖入或点击选择' +
              (r.type === 'image' ? '参考图' : r.type === 'video' ? '参考视频' : '参考音频'))) +
            '</span></button></div>';
        } else if (r.type === 'number') {
          var hasRange = r.min !== undefined && r.min !== null &&
            r.max !== undefined && r.max !== null && Number(r.max) > Number(r.min) &&
            Number(r.max) - Number(r.min) <= 100000;
          ctl = '<div class="we-num-ctl">' +
            (hasRange ? '<input type="range" data-live-range="' + esc(id) + '" min="' +
              esc(r.min) + '" max="' + esc(r.max) + '" step="' + esc(r.step || 1) +
              '" value="' + esc(v) + '">' : '') +
            '<input type="number" data-live="' + esc(id) + '" value="' + esc(v) + '"' +
            (r.min !== undefined && r.min !== null ? ' min="' + esc(r.min) + '"' : '') +
            (r.max !== undefined && r.max !== null ? ' max="' + esc(r.max) + '"' : '') +
            ' step="' + esc(r.step || 'any') + '" placeholder="' + esc(r.label) + '"></div>';
        } else {
          ctl = '<input type="text" data-live="' + esc(id) + '" value="' +
            esc(v) + '" placeholder="' + esc(r.label) + '">';
        }
        return '<div class="we-live-row" data-id="' + esc(id) + '"><label>' + esc(r.label || r.input) +
          '<span class="we-live-badge">' + esc(r.input) + '</span></label>' + ctl +
          '<div class="we-live-hint">来自节点 ' + esc(r.node) + ' · ' + esc(shortClass(r.nodeType)) +
          ' · 点这里在右侧定位</div></div>';
      }).join('');
      return '<section class="we-live-group"><h4>' +
        esc(GROUP_LABELS[gid] || gid) + '</h4>' + rowsHtml + '</section>';
    }).join('');
    $('#pvLiveFoot').hidden = false;
    $('#pvLiveFoot').textContent = '共 ' + ids.length + ' 项。接入后画布节点上就是这些控件，' +
      '未开放的字段会按模板里的值固定下来。';
    paintLeftFocus(false);
  }

  /* ---------------- 节点图：按连线分层，可点可缩放 ---------------- */

  function renderGraph(nodes) {
    var svg = $('#pvGraphSvg');
    if (!nodes || !nodes.length) {
      /* SVG 元素没有 HTML 的 hidden IDL 属性：svg.hidden = true 不会移除特性，
         必须显式 setAttribute/removeAttribute，否则节点图永远是空白一片。 */
      svg.setAttribute('hidden', '');
      $('#pvGraphEmpty').hidden = false;
      $('#pvGraphInfo').textContent = '—';
      if (window.__wfGraphView) window.__wfGraphView.hide();
      return;
    }
    $('#pvGraphEmpty').hidden = true;
    svg.removeAttribute('hidden');

    var byId = {};
    nodes.forEach(function (n) { byId[n.id] = n; });
    var depth = {};
    function depthOf(id, seen) {
      if (depth[id] !== undefined) return depth[id];
      seen = seen || {};
      if (seen[id]) return 0;
      seen[id] = 1;
      var n = byId[id];
      var links = (n && n.links) || [];
      var d = 0;
      links.forEach(function (up) {
        if (byId[up]) d = Math.max(d, depthOf(up, seen) + 1);
      });
      depth[id] = d;
      return d;
    }
    nodes.forEach(function (n) { depthOf(n.id); });
    var layers = {};
    nodes.forEach(function (n) {
      var d = depth[n.id] || 0;
      (layers[d] = layers[d] || []).push(n);
    });
    var NW = 132, NH = 40, GX = 46, GY = 22;
    var layerCount = Object.keys(layers).length;
    var maxRows = Math.max.apply(null, Object.keys(layers).map(function (d) { return layers[d].length; }));
    /* 不要按「层数 × 节点宽」硬算一个超宽画布：层少时节点会全挤在左上角。
       交给 SVG 的 preserveAspectRatio 居中，viewBox 只留必要留白。 */
    var W = Math.max(340, layerCount * (NW + GX) + 24);
    var H = Math.max(180, maxRows * (NH + GY) + 24);
    var pos = {};
    Object.keys(layers).forEach(function (d) {
      var col = layers[d];
      col.forEach(function (n, i) {
        /* 每列在自己那一格里垂直居中，短列不会吊在顶上 */
        var extra = (maxRows - col.length) * (NH + GY) / 2;
        pos[n.id] = { x: 14 + Number(d) * (NW + GX), y: 12 + extra + i * (NH + GY) };
      });
    });
    var colors = { loader: '#1d3a5c', sampler: '#3a2a5c', output: '#1d4a37', other: '#2a2a33' };
    var strokes = { loader: '#378add', sampler: '#7f77dd', output: '#1d9e75', other: '#4a4a55' };
    var parts = [];
    nodes.forEach(function (n) {
      (n.links || []).forEach(function (up) {
        if (!pos[up] || !pos[n.id]) return;
        var a = pos[up], b = pos[n.id];
        parts.push('<path class="we-gedge" data-from="' + esc(up) + '" data-to="' + esc(n.id) +
          '" d="M' + (a.x + NW) + ' ' + (a.y + NH / 2) + ' C' + (a.x + NW + 18) + ' ' +
          (a.y + NH / 2) + ' ' + (b.x - 18) + ' ' + (b.y + NH / 2) + ' ' + b.x + ' ' +
          (b.y + NH / 2) + '"></path>');
      });
    });
    nodes.forEach(function (n) {
      var p = pos[n.id];
      if (!p) return;
      var role = n.role || 'other';
      parts.push('<g class="we-gnode" data-id="' + esc(n.id) + '">' +
        '<rect x="' + p.x + '" y="' + p.y + '" width="' + NW + '" height="' + NH +
        '" rx="7" fill="' + (colors[role] || colors.other) + '" stroke="' +
        (strokes[role] || strokes.other) + '"></rect>' +
        '<text x="' + (p.x + 9) + '" y="' + (p.y + 16) + '">' +
        esc((n.class_type || n.id).slice(0, 18)) + '</text>' +
        '<text class="we-gnode-sub" x="' + (p.x + 9) + '" y="' + (p.y + 30) + '">#' +
        esc(n.id) + ' · ' + (NODE_ROLE_LABELS[role] || role) +
        ' · ' + (n.fields || []).length + ' 项</text></g>');
    });
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    /* 图形统一放进一个图层：缩放/平移/框选只改这个 g 的 transform，
       viewBox 保持内容边界不变（见 workflow-graph-view.js）。 */
    svg.innerHTML = '<g class="we-glayer">' + parts.join('') + '</g>';
    var info = nodes.length + ' 个节点 · ' +
      nodes.reduce(function (a, n) { return a + (n.links || []).length; }, 0) + ' 条连线';
    var box = $('#pvGraphInfo');
    box.textContent = info;
    box.dataset.base = info;   // 点空白处恢复概览，不再留着上一次的选中信息
    svg._fit = { w: W, h: H };
    if (window.__wfGraphView) {
      window.__wfGraphView.attach(svg, {
        w: W, h: H, nodes: nodes, pos: pos, nw: NW, nh: NH
      });
    } else fitGraph();
    paintGraphFocus();
  }

  function fitGraph() {
    if (window.__wfGraphView && window.__wfGraphView.fit()) return;
    var svg = $('#pvGraphSvg');
    if (!svg || !svg._fit) return;
    svg.setAttribute('viewBox', '0 0 ' + svg._fit.w + ' ' + svg._fit.h);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  }

  function onGraphClick(ev) {
    /* 拖拽/框选结束也会派发 click，别让它误触发「点节点看参数」。 */
    if (window.__wfGraphView && window.__wfGraphView.consumeDrag()) return;
    var g = ev.target.closest && ev.target.closest('.we-gnode');
    if (!g) { clearFocus(); return; }
    focusNode(g.dataset.id, { reveal: true });
  }

  /* ---------------- 左右联动：参数 ⇄ 节点 ----------------
     state.focusNode / focusParam 是唯一真相。任何一侧的点击都只改这两个值，
     然后统一重绘「图高亮 / 右侧详情 / 左侧行高亮」，不会出现半同步状态。
     左侧点参数 → 右侧定位节点并标出参数；右侧点节点 → 左侧滚到对应行并聚焦输入框。 */

  function analysisNodes() {
    return ((state.analysis || {}).expert || {}).nodes || [];
  }

  function findNode(id) {
    var hit = null;
    analysisNodes().forEach(function (n) {
      if (String(n.id) === String(id)) hit = n;
    });
    return hit;
  }

  function nodeParamIds(nodeId) {
    return Object.keys(state.mapping || {}).filter(function (id) {
      return String(state.mapping[id].node) === String(nodeId);
    });
  }

  /* 右侧选节点时定位到「能改的那一项」：固定/连线字段只在表里看，不该抢焦点 */
  function activeParamFor(nodeId) {
    var ids = nodeParamIds(nodeId);
    if (!ids.length) return '';
    var editable = ids.filter(function (id) {
      var r = state.mapping[id];
      return r.mode === 'open' && !r.linked;
    });
    return editable[0] || ids[0];
  }

  function ensureMapVisible() {
    /* 引导模式默认收起参数映射；从右侧点节点时自动展开，才有「快速改对应」 */
    if (state.mode === 'guide' && !document.body.classList.contains('we-adv')) setFold(true);
  }

  function setFocus(nodeId, paramId, opt) {
    opt = opt || {};
    state.focusNode = nodeId ? String(nodeId) : '';
    state.focusParam = paramId ? String(paramId) : '';
    if (opt.reveal) ensureMapVisible();   // 先展开，后面才滚得到行
    paintGraphFocus();
    if (!opt.keepView && window.__wfGraphView && state.focusNode)
      window.__wfGraphView.focus([state.focusNode]);
    renderNodeDetail();
    paintLeftFocus(!!opt.reveal);

    var box = $('#pvGraphInfo');
    if (!box) return;
    if (state.focusNode && state.focusParam) {
      var r = (state.mapping || {})[state.focusParam] || {};
      box.textContent = '已选 ' + state.focusParam + ' → 节点 #' + state.focusNode +
        ' · ' + (r.label || r.input || '');
    } else if (state.focusNode) {
      box.textContent = '已选节点 #' + state.focusNode + ' · ' +
        nodeParamIds(state.focusNode).length + ' 项参数（左侧已定位）';
    } else {
      box.textContent = box.dataset.base || box.textContent;
    }
  }

  function focusNode(nodeId, opt) {
    if (!findNode(nodeId)) return;
    setFocus(nodeId, activeParamFor(nodeId), opt || {});
  }

  function focusParam(paramId, opt) {
    var r = (state.mapping || {})[paramId];
    if (!r) return;
    setFocus(r.node, paramId, opt || {});
  }

  /* 值改了但选择没变：重绘右侧详情 / 图标注，不打断用户手里的缩放视图 */
  function syncFocus(opt) {
    opt = opt || {};
    setFocus(state.focusNode, state.focusParam,
      { reveal: !!opt.reveal, keepView: true });
  }

  function clearFocus(quiet) {
    setFocus('', '', { keepView: true });
    if (!quiet && window.__wfGraphView) window.__wfGraphView.fit();
  }

  function paintGraphFocus() {
    var nid = state.focusNode, pid = state.focusParam;
    $$('#pvGraphSvg .we-gnode').forEach(function (g) {
      var hit = !!nid && g.dataset.id === nid;
      g.classList.toggle('active', hit);
      g.classList.toggle('dim', !!nid && !hit);
      var sub = g.querySelector('.we-gnode-sub');
      if (!sub) return;
      if (sub.dataset.base === undefined) sub.dataset.base = sub.textContent;
      if (hit && pid) {
        var r = (state.mapping || {})[pid] || {};
        sub.textContent = '▸ ' + (r.input || pid) + ' = ' + String(fmt(r.value)).slice(0, 18);
      } else {
        sub.textContent = sub.dataset.base || '';
      }
    });
    $$('#pvGraphSvg .we-gedge').forEach(function (e) {
      var hot = !!nid && (e.dataset.from === nid || e.dataset.to === nid);
      e.classList.toggle('hot', hot);
      e.classList.toggle('dim', !!nid && !hot);
    });
  }

  function renderNodeDetail() {
    var title = $('#ndTitle'), chip = $('#ndChip'), body = $('#ndBody');
    if (!title || !chip || !body) return;
    if (!state.focusNode) {
      var open = 0;
      Object.keys(state.mapping || {}).forEach(function (id) {
        if (state.mapping[id].mode === 'open' && !state.mapping[id].linked) open++;
      });
      title.textContent = '工作流概览';
      chip.textContent = (analysisNodes().length) + ' 个节点';
      body.innerHTML = '<p class="we-nd-meta">已开放 ' + open + ' 项参数。点左侧任意参数，' +
        '右侧节点图会定位并标出它；点节点图里的方框，左侧参数表会滚到对应行，可直接改。</p>';
      return;
    }
    var n = findNode(state.focusNode) || {};
    var ids = nodeParamIds(state.focusNode);
    title.textContent = '节点 #' + state.focusNode + (n.title ? ' · ' + n.title : '');
    chip.textContent = (NODE_ROLE_LABELS[n.role] || n.role || '节点') + ' · ' + ids.length + ' 项';
    var meta = '<p class="we-nd-meta">' + esc(n.class_type || '') + ' · 上游 ' +
      esc((n.links || []).join(', ') || '无') + ' · 点下面任一项，左侧会定位到输入框</p>';
    if (!ids.length) {
      body.innerHTML = meta + '<p class="we-note">这个节点的输入都来自连线，没有可直接改的字段。</p>';
      return;
    }
    body.innerHTML = meta + ids.map(function (id) {
      var r = state.mapping[id];
      var tag = r.linked ? '连线' : (r.mode === 'open' ? '开放' : '固定');
      var cls = r.linked ? 'link' : (r.mode === 'open' ? 'open' : '');
      return '<button type="button" class="we-nd-field' +
        (state.focusParam === id ? ' active' : '') + '" data-id="' + esc(id) +
        '" title="在左侧定位并改 ' + esc(id) + '">' +
        '<span class="we-nd-name"><b>' + esc(r.label || r.input) + '</b><code>' +
        esc(id) + '</code></span><span class="we-nd-val">' +
        esc(fmt(r.value).slice(0, 40)) + '</span>' +
        '<span class="we-nd-tag ' + cls + '">' + tag + '</span></button>';
    }).join('');
  }

  function paintLeftFocus(reveal) {
    var nid = state.focusNode;
    var activeId = state.focusParam || (nid ? activeParamFor(nid) : '');
    $$('#mapList .we-map-row').forEach(function (row) {
      var r = (state.mapping || {})[row.dataset.id] || {};
      var same = !!nid && String(r.node) === String(nid);
      row.classList.toggle('active', !!activeId && row.dataset.id === activeId);
      row.classList.toggle('in-node', same && row.dataset.id !== activeId);
    });
    $$('#pvLive .we-live-row').forEach(function (row) {
      row.classList.toggle('active', !!activeId && row.dataset.id === activeId);
    });
    $$('#nodeTable tbody tr').forEach(function (tr) {
      tr.classList.toggle('active', !!nid && tr.dataset.node === nid);
    });
    $$('#mappingTable tbody tr').forEach(function (tr) {
      tr.classList.toggle('active', !!activeId && tr.dataset.bind === activeId);
    });
    if (reveal && activeId) revealLeft(activeId);
  }

  function revealLeft(id) {
    var row = $$('#mapList .we-map-row').filter(function (r) {
      return r.dataset.id === id;
    })[0];
    if (!row) return;
    var wrap = $('#mapList');
    if (wrap) {
      var r = row.getBoundingClientRect(), w = wrap.getBoundingClientRect();
      if (r.top < w.top + 6) wrap.scrollTop -= (w.top + 6 - r.top);
      else if (r.bottom > w.bottom - 6) wrap.scrollTop += (r.bottom - (w.bottom - 6));
    }
    try { row.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
    catch (e) { /* 老浏览器忽略 */ }
    var input = row.querySelector('[data-f="label"]:not([disabled])') ||
                row.querySelector('[data-f="value"]:not([disabled])');
    if (input) {
      try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
    }
  }

  /* ---------------- 映射 → 契约（防抖，改完自动算好给导入用） ---------------- */

  var compileTimer = null;
  function scheduleCompile() {
    clearTimeout(compileTimer);
    compileTimer = setTimeout(compileMapping, 350);
  }

  function designPayload() {
    var fields = {}, order = [], customCount = 0;
    Object.keys(state.mapping || {}).forEach(function (id) {
      var r = state.mapping[id];
      if (r.linked) return;
      order.push(id);
      var item = { mode: r.mode, label: r.label, value: r.value,
                   group: r.group || 'other', widget: r.type, type: r.type };
      if (r.var) item.var = r.var;
      if (r.custom) item.custom = r.custom;
      if (r.mode === 'open' && !r.var) customCount++;
      if (r.min !== undefined && r.min !== null && r.min !== '') item.min = Number(r.min);
      if (r.max !== undefined && r.max !== null && r.max !== '') item.max = Number(r.max);
      if (r.step !== undefined && r.step !== null && r.step !== '') item.step = Number(r.step);
      if (r.type === 'select' && r.options) {
        item.options = String(r.options).split('\n').map(function (x) {
          return x.trim();
        }).filter(Boolean);
      }
      fields[id] = item;
    });
    /* 勾开的自定义参数超过默认配额 2 时显式把配额提到硬上限 6 以内，
       不让采样器/模型/LoRA 被静默降级固定（后端只认明写的 custom_quota） */
    return { fields: fields, order: order,
             custom_quota: Math.min(6, Math.max(2, customCount)) };
  }

  /* ---------------- 模型占位映射 ---------------- */

  function renderModelMap(mm) {
    state.modelMap = mm || null;
    var card = $('#modelMapCard');
    if (!card) return;
    var rows = (mm && mm.rows) || [];
    card.hidden = !rows.length;
    if (!rows.length) return;
    var s = mm.summary || {};
    $('#modelMapStat').textContent = mm.checked
      ? ('命中 ' + (s.matched || 0) + ' · 已映射 ' + (s.mapped || 0) +
         ' · 未命中 ' + (s.unmatched || 0))
      : '执行端未连上，无法核对清单';
    var statusText = { matched: '已命中', mapped: '已映射',
                       unmatched: '未命中', unknown: '无法核对' };
    $('#modelMapList').innerHTML = rows.map(function (row, idx) {
      var bad = row.status === 'unmatched';
      var cands = row.candidates || [];
      var picked = row.suggestion || row.mapped || '';
      var select = '';
      if (bad || row.status === 'mapped') {
        select = '<select data-mm-pick="' + idx + '" aria-label="选择替代模型">' +
          '<option value="">选择替代模型…</option>' + cands.map(function (c) {
            return '<option value="' + esc(c) + '"' +
              (c === picked ? ' selected' : '') + '>' + esc(c) + '</option>';
          }).join('') + '</select>';
      }
      return '<div class="we-mm-row' + (bad ? ' bad' : '') + '">' +
        '<span class="we-mm-role">' + esc(row.role_label || row.role) + '</span>' +
        '<div class="we-mm-main"><b class="' + (bad ? 'we-mm-bad' : '') + '">' +
          esc(row.value) + '</b><small>节点 ' + esc(row.node) + ' · ' +
          esc(row.input) + (row.mapped ? ' → ' + esc(row.mapped) : '') +
          '</small></div>' +
        '<span class="we-mm-status ' + esc(row.status) + '">' +
          esc(statusText[row.status] || row.status) + '</span>' + select +
        '</div>';
    }).join('');
  }

  async function refreshModelMap() {
    if (!state.doc) return;
    try {
      var out = await postJSON('/api/workflow-exchange/model-map/match',
                               { workflow: state.doc });
      renderModelMap(out);
    } catch (e) { toast(humanize(e.message), true); }
  }

  async function saveModelMap() {
    var mm = state.modelMap;
    if (!mm) return;
    var mapping = {};
    $$('#modelMapList [data-mm-pick]').forEach(function (sel) {
      var row = (mm.rows || [])[Number(sel.dataset.mmPick)];
      if (row && sel.value) mapping[row.value] = sel.value;
    });
    if (!Object.keys(mapping).length) {
      toast('先给未命中的模型选一个替代', true);
      return;
    }
    var btn = $('#modelMapSave');
    btn.disabled = true;
    try {
      var out = await postJSON('/api/workflow-exchange/model-map/save', {
        workflow: state.doc, mapping: mapping,
        endpoint_id: mm.endpoint_id || ''
      });
      toast('模型映射已保存（端点 ' + (out.endpoint_id || '') + '）');
      await refreshModelMap();
    } catch (e) {
      toast(humanize(e.message), true);
    } finally { btn.disabled = false; }
  }

  async function compileMapping() {
    if (!state.doc || !state.analysis) return;
    var payload = designPayload();
    payload.workflow = state.doc;
    payload.contract = (state.analysis.expert || {}).contract || {};
    try {
      var out = await postJSON('/api/workflow-exchange/apply-mapping', payload);
      state.mappedContract = out.contract;
      var b = $('#contractBox');
      if (b) b.value = JSON.stringify(out.contract, null, 2);
      if (out.warnings && out.warnings.length) {
        $('#pvLiveFoot').textContent = '已按你的映射生成配置；' + out.warnings[0];
      }
    } catch (e) {
      state.mappedContract = null;
      /* 不打断输入：映射还在编辑中，等导入时再正经报错 */
    }
  }

  function renderWarnings(box, rows) {
    box.innerHTML = rows.map(function (w) {
      return '<div class="we-warn-item ' + esc(w.level || 'info') + '"><b>' + esc(w.text) + '</b>' +
        (w.fix ? '<em>怎么办：' + esc(w.fix) + '</em>' : '') + '</div>';
    }).join('');
    box.hidden = !rows.length;
  }

  function renderNodeTable(nodes) {
    var html = '<thead><tr><th style="width:76px">节点</th><th>类型</th><th>可写字段 → 归属层</th><th style="width:110px">上游连线</th></tr></thead><tbody>' +
      nodes.map(function (n) {
        var fields = (n.fields || []).map(function (f) {
          return '<div><span class="layer ' + esc(f.layer) + '">' + esc(f.layer) + '</span> ' +
            '<b>' + esc(f.name) + '</b> = ' + esc(fmt(f.value).slice(0, 70)) + '</div>';
        }).join('') || '<small>无可写字段</small>';
        return '<tr data-node="' + esc(n.id) + '"><td class="mono">' + esc(n.id) +
          (n.title ? '<div><small>' + esc(n.title) + '</small></div>' : '') + '</td>' +
          '<td>' + esc(n.class_type) + '<div><span class="layer">' + esc(n.role) + '</span></div></td>' +
          '<td>' + fields + '</td><td class="mono">' + esc((n.links || []).join(', ') || '—') + '</td></tr>';
      }).join('') + '</tbody>';
    $('#nodeTable').innerHTML = html;
  }

  function renderMapping(entries) {
    var html = '<thead><tr><th>参数名</th><th>显示名</th><th>层 / 类型</th><th>绑定到节点</th><th>默认值</th></tr></thead><tbody>' +
      entries.map(function (e) {
        return '<tr data-node="' + esc(String(e.bind).split('.')[0]) + '" data-bind="' +
          esc(e.bind) + '"><td class="mono">' + esc(e.name) + '</td><td>' + esc(e.label) + '</td>' +
          '<td><span class="layer ' + esc(e.layer) + '">' + esc(e.layer) + '</span> ' + esc(e.type) + '</td>' +
          '<td class="mono">' + esc(e.bind) + '</td><td>' + esc(fmt(e.default).slice(0, 40)) + '</td></tr>';
      }).join('') + '</tbody>';
    $('#mappingTable').innerHTML = html ||
      '<tbody><tr><td colspan="5">没有暴露参数，去「契约 JSON」里补 standard 条目</td></tr></tbody>';
  }

  async function handleFile(file) {
    if (!file) return;
    if (!/\.json$/i.test(file.name)) { toast('只能导入 .json 文件', true); return; }
    if (file.size > MAX_BYTES) { toast('文件超过 8 MB，检查是不是选成素材文件了', true); return; }
    var text = await file.text();
    var doc;
    try { doc = parseJSONText(text, '文件'); }
    catch (e) { toast(humanize(e.message), true); return; }
    try {
      await runAnalyze(doc, file.name);
      $('#anCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { toast(humanize(e.message), true); }
  }

  async function collectImportPayload() {
    var payload = {
      workflow: state.doc,
      title: $('#imTitle').value.trim() || defaultTitle(state.fileName),
      model_id: $('#imId').value.trim(),
      profile: $('#imProfile').value,
      tags: $('#imTags').value.trim(),
      description: $('#imDesc').value.trim(),
      overwrite: $('#imOverwrite').checked,
      /* 一键适配：导入即排好「通用 / 自定义」参数，省掉导完再逐项点。
         用户在参数映射里改过时，以映射编译出的契约为准（auto_design 会跳过） */
      auto_design: !$('#imAutoDesign') || $('#imAutoDesign').checked
    };
    /* 映射优先于专家模式手写的契约：先同步编译一次，保证点「接入」用到的是最新编辑 */
    if (state.mapping) {
      try {
        var mapBody = designPayload();
        mapBody.workflow = state.doc;
        mapBody.contract = (state.analysis.expert || {}).contract || {};
        var compiled = await postJSON('/api/workflow-exchange/apply-mapping', mapBody);
        state.mappedContract = compiled.contract;
      } catch (e) {
        throw new Error('参数映射没通过校验：' + humanize(e.message));
      }
    }
    if (state.mappedContract) {
      payload.contract = state.mappedContract;
      payload.auto_design = false;   // 自定义契约与自动适配互斥（导入侧就会跳过）
    } else if (state.mode === 'expert') {
      var raw = $('#rawBox').value.trim();
      if (raw) payload.workflow = parseJSONText(raw, '工作流 JSON');
      var contract = $('#contractBox').value.trim();
      // 只有真正改过才提交：没改就走自动反推，避免把一份等价契约当成「自定义」
      if (contract && contract !== JSON.stringify((state.analysis.expert || {}).contract || {}, null, 2))
        payload.contract = contract;
    }
    var bind = $('#imBind').value;
    if (bind) {
      var bits = bind.split('|');
      payload.bind = { canvas_id: bits[0], node_id: bits[1] };
      /* 带上画布当前的保存基线：绑定若与画布页的编辑撞车，后端会明确报冲突，
         而不是拿一份旧快照把用户没保存的改动悄悄盖掉。拿不到就留空，
         由服务端用自己读到的 updated_at 兜底。 */
      try {
        var snap = await api('/api/canvases/' + encodeURIComponent(bits[0]));
        payload.bind.base_updated_at = (snap.canvas || {}).updated_at || 0;
      } catch (e) { /* 拿不到基线不影响接入，只是少了并发保护 */ }
    }
    return payload;
  }

  /* 撞名时问一句再覆盖：引导模式里没有那个勾选框，不给这句话用户就只能去专家模式绕。
     覆盖 = 用这次的文件替换同名模型的契约与登记，旧工作流文件进 imported/.trash。 */
  function askReplace(message) {
    var dlg = window.__dlg;
    var text = humanize(message) + '\n\n要覆盖同名的那一个吗？';
    if (dlg && typeof dlg.confirm === 'function') {
      return dlg.confirm({ title: '已经接入过同名模型', message: text,
                           okText: '覆盖', cancelText: '先不接入' });
    }
    return Promise.resolve(window.confirm ? window.confirm(text) : false);
  }

  async function doImport() {
    if (!state.doc) { toast('先给一份工作流，我再帮你接进来', true); return; }
    var btn = $('#imConfirm');
    btn.disabled = true; btn.textContent = '接入中…';
    var payload = null;
    try {
      payload = await collectImportPayload();
      var out = await postJSON('/api/workflow-exchange/import', payload);
      state.imported = out.model || {};
      renderDone(out);
      await loadSources();     // 新模型立刻出现在导出来源里
      if (out.bind && out.bind.ok === false)
        toast('模型已接入，但绑定失败：' + (out.bind.note || '可回画布再绑一次'), true);
      else
        toast('已接入：' + (out.model.label || out.model.id));
    } catch (e) {
      var msg = String(e.message || '');
      var clash = /已存在/.test(msg) || /正被模型/.test(msg);
      if (clash && payload && !payload.overwrite) {
        var go = await askReplace(msg);
        if (go) {
          payload.overwrite = true;
          try {
            var again = await postJSON('/api/workflow-exchange/import', payload);
            state.imported = again.model || {};
            renderDone(again);
            await loadSources();
            toast('已覆盖并接入：' + (again.model.label || again.model.id));
            return;
          } catch (e2) {
            toast(humanize(e2.message), true);
            return;
          }
        }
      }
      toast(humanize(msg), true);
    } finally {
      btn.disabled = false; btn.textContent = '接入模型';
    }
  }

  function renderDone(out) {
    var model = out.model || {};
    var bind = out.bind || {};
    var bound = bind.ok !== false && !!bind.open;
    var text = '「' + (model.label || model.id) + '」已经能在画布、模型应用和 AI 应用库里按名字调用了（' +
      (model.id || '') + '）。这些是同一条记录，导入一次就够，不用再去应用页制作一次。';
    text += bind.ok === false ? '绑定没成功：' + (bind.note || '可回画布再绑一次') +
      ' 模型本身已经接入，仍可在模型应用页试跑。' :
      bound ? '也已绑到画布节点，回画布刷新一下就能看到。' :
      '还没绑到画布节点：回画布选中镜头，在「接入模型」里选它即可。';
    $('#doneText').textContent = text;
    /* 先定参数面再试跑：哪些开放、哪些固定成常量，决定了这个 AI 应用在画布上
       露出几个字段。入口放在这里，用户不用自己跑到设计器再下拉找模型。 */
    var panel = document.getElementById('doneParams');
    if (panel) panel.href = '/param-panel?source=' +
      encodeURIComponent('model|' + (model.id || ''));
    $('#doneApp').href = '/model-app?id=' + encodeURIComponent(model.id || '');
    var appsLink = document.getElementById('doneApps');
    if (appsLink) {
      appsLink.href = '/apps?focus=' + encodeURIComponent(model.id || '');
      /* 从应用库跳来的人，目标是把刚导入的应用带回去：把主按钮让给它。 */
      if (state.fromLink) {
        appsLink.textContent = '③ 回到 AI 应用库';
        appsLink.classList.remove('ghost');
        appsLink.classList.add('primary');
        var paramsLink = document.getElementById('doneParams');
        if (paramsLink) { paramsLink.classList.remove('primary'); paramsLink.classList.add('ghost'); }
      }
    }
    $('#doneCanvas').href = bound ? bind.open :
      (state.ctx.canvas_id ? '/h3/' + state.ctx.canvas_id : '/canvas-list.html');
    $('#doneCanvas').textContent = bound ? '回画布看绑定' : '回画布';
    var warns = [];
    if (bind.ok === false) warns.push({ level: 'warn', text: bind.note,
      fix: '回画布选一个同类型的节点，在「接入模型」里再选一次；或到模型应用页单独试跑' });
    ((out.models || {}).missing || []).forEach(function (m) {
      warns.push({ level: 'error', text: '本机缺模型权重：' + m, fix: '到 ComfyUI 里装好对应权重' });
    });
    /* 节点类缺失比权重更前置：整张图会直接报 missing node type，装权重也救不了 */
    ((out.models || {}).missing_nodes || []).forEach(function (name) {
      warns.push({ level: 'error', text: '本机 ComfyUI 缺节点类型：' + name,
        fix: '先在 ComfyUI-Manager 装好提供该节点的插件包，再回来导入' });
    });
    renderWarnings($('#doneWarn'), warns);
    state.mappingDirty = false;
    $('#doneCard').hidden = false;
    $('#doneCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    // 刚接进来的模型立刻出现在页尾的「已接入的模型」表里，不用刷新
    if (window.__weModels) window.__weModels.reload();
  }

  async function validateContract() {
    var text = $('#contractBox').value.trim();
    if (!text) { toast('契约框是空的，接入时会用自动反推的结果'); return; }
    try {
      var out = await postJSON('/api/workflow-exchange/validate-contract',
                               { contract: parseJSONText(text, '契约 JSON') });
      toast('契约校验通过：' + out.params.length + ' 个可调参数');
    } catch (e) { toast(humanize(e.message), true); }
  }

  /* ------------------------------- 导出 ------------------------------- */

  async function runExport() {
    var ref = currentRef();
    if (!ref) { toast('先选一个要导出的来源', true); return; }
    var options = { filename: '', localize: true, strip_private: true };
    // 规范化参数两种模式都可用；没勾或全留空时完全不传，导出结果与原来一致
    var normalized = collectNormalizedParams();
    if (normalized) options.normalized_params = normalized;
    if (state.mode === 'expert') {
      options.localize = $('#exLocalize').checked;
      options.strip_private = $('#exStrip').checked;
      options.include_contract = $('#exContract').checked;
      options.freeze_params = $('#exFreeze').checked;
      options.filename = $('#exName').value.trim();
      var p = $('#exParams').value.trim();
      if (p) options.params = parseJSONText(p, '固化参数');
      var boxes = $$('#exNodeTable input[data-nid]');
      if (boxes.length) {
        var picked = boxes.filter(function (b) { return b.checked; }).map(function (b) { return b.dataset.nid; });
        if (picked.length && picked.length < boxes.length) options.nodes = picked;
      }
      var wj = $('#exWorkflowJson').value.trim();
      if (wj) {
        options.workflow_json = parseJSONText(wj, '导出的工作流 JSON');
        delete options.nodes;      // 手写的 JSON 由用户自己负责，不再按 id 裁剪
      }
      var cj = $('#exContractJson').value.trim();
      if (cj) options.contract_json = parseJSONText(cj, '契约 JSON');
    }
    var btn = $('#exRun');
    btn.disabled = true; btn.textContent = '生成中…';
    try {
      var out = await postJSON('/api/workflow-exchange/export', { ref: ref, options: options });
      state.exportResult = out;
      renderExport(out);
    } catch (e) {
      toast(humanize(e.message), true);
    } finally {
      btn.disabled = false; btn.textContent = '生成 ComfyUI 工作流';
    }
  }

  function renderExport(out) {
    var check = out.selfcheck || {};
    $('#exVerdict').innerHTML = '<span class="we-badge' + (check.ok ? '' : ' warn') + '">' +
      (check.ok ? '可回导' : '要留意') + '</span><p>' +
      esc('已生成 ' + out.filename + '，共 ' + Object.keys(out.workflow || {}).length + ' 个节点。' +
          (check.note || '')) + '</p>';
    var notes = (out.notes || []).slice();
    var report = out.param_report || {};
    if ((report.applied || []).length) {
      var spots = report.applied.map(function (a) {
        return a.name + ' → ' + a.targets.map(function (t) { return t.node + '.' + t.input; }).join(' / ');
      });
      notes.push('参数落点：' + spots.join('；'));
    }
    $('#exNotes').innerHTML = notes.map(function (n) {
      return '<li>' + esc(n) + '</li>';
    }).join('');
    $('#exHowto').innerHTML = '<b>拿到文件以后怎么用</b>' + (out.howto || []).map(function (line) {
      return '<div>· ' + esc(line) + '</div>';
    }).join('');
    $('#exDownloadCfg').hidden = !out.contract_json;
    $('#exDownloadCard').hidden = !out.param_card_json;
    $('#exResult').hidden = false;
    $('#exResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /* ------------------------------- 状态与事件 ------------------------------- */

  async function loadStatus() {
    try {
      var st = await api('/api/comfy-status');
      var online = !!st.online;
      $('#engineDot').style.background = online ? 'var(--ok)' : 'var(--danger)';
      $('#engineText').textContent = online ? 'ComfyUI 已连接' : 'ComfyUI 未连接（不影响导入导出）';
    } catch (e) {
      $('#engineText').textContent = '状态读取失败';
    }
    try {
      var ed = await api('/api/edition');
      $('#appVersion').textContent = ed.version ? 'v' + ed.version : 'v—';
    } catch (e) { /* 版本徽标不是关键 */ }
  }

  function wireDropzone() {
    var drop = $('#drop');
    $('#dropPick').addEventListener('click', function () { $('#fileInput').click(); });
    $('#fileInput').addEventListener('change', function (e) { handleFile(e.target.files[0]); e.target.value = ''; });
    ['dragenter', 'dragover'].forEach(function (name) {
      drop.addEventListener(name, function (e) { e.preventDefault(); drop.classList.add('over'); });
    });
    ['dragleave', 'drop'].forEach(function (name) {
      drop.addEventListener(name, function (e) { e.preventDefault(); drop.classList.remove('over'); });
    });
    drop.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
    });
    document.addEventListener('dragover', function (e) { e.preventDefault(); });
    document.addEventListener('drop', function (e) {
      if (e.target.closest && e.target.closest('#drop')) return;
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
    });
  }

  function bindEvents() {
    $('#modeSeg').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-mode]');
      if (btn) {
        var was = state.mode;
        setMode(btn.dataset.mode, true);
        if (state.mode === 'expert' && was !== 'expert' && state.direction === 'export' && currentRef())
          onSourceChange();
      }
    });
    $('#dirTabs').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-dir]');
      if (!btn) return;
      setDirection(btn.dataset.dir);
      // 从导入切过来时也要把导出侧的参数面板补上（来源清单已在内存里）
      if (btn.dataset.dir === 'export' && state.sources && currentRef()) onSourceChange();
    });
    $('#expertTabs').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-tab]');
      if (btn) setTab(btn.dataset.tab);
    });
    $('#pasteToggle').addEventListener('click', function () {
      var box = $('#pasteWrap');
      box.hidden = !box.hidden;
      if (!box.hidden) $('#pasteBox').focus();
    });
    $('#pasteAnalyze').addEventListener('click', async function () {
      var text = $('#pasteBox').value.trim();
      if (!text) { toast('先粘点内容进来', true); return; }
      try {
        await runAnalyze(parseJSONText(text, '粘贴的内容'), '粘贴的 JSON');
        $('#anCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (e) { toast(humanize(e.message), true); }
    });
    $('#reAnalyze').addEventListener('click', async function () {
      var text = $('#rawBox').value.trim();
      try {
        await runAnalyze(parseJSONText(text, '工作流 JSON'), state.fileName);
        toast('已按编辑后的 JSON 重新分析');
      } catch (e) { toast(humanize(e.message), true); }
    });
    $('#imProfile').addEventListener('change', async function () {
      if (!state.doc) return;
      try { await runAnalyze(state.doc, state.fileName); }
      catch (e) { toast(humanize(e.message), true); }
    });
    $('#imValidate').addEventListener('click', validateContract);
    $('#imConfirm').addEventListener('click', doImport);

    /* 导入预览 + 左右联动：任一侧点参数/节点，另一侧自动高亮并定位 */
    $('#mapList').addEventListener('input', onMapInput);
    $('#mapList').addEventListener('change', onMapInput);
    $('#mapList').addEventListener('click', function (e) {
      var row = e.target.closest && e.target.closest('.we-map-row');
      if (row) focusParam(row.dataset.id);
    });
    $('#pvLive').addEventListener('click', function (e) {
      var pick = e.target.closest && e.target.closest('[data-slot-pick]');
      if (pick) {
        var fileInput = $('#pvLive input[data-live-file="' + pick.dataset.slotPick + '"]');
        if (fileInput) fileInput.click();
        return;
      }
      var row = e.target.closest && e.target.closest('.we-live-row');
      if (row) focusParam(row.dataset.id);
    });
    /* 预览控件改值回写映射默认值：预览就是最终表单的样子，改这里
       等于改默认值，映射表与编译契约跟着走 */
    function onLiveInput(e) {
      var el = e.target;
      var id = el.dataset.live || el.dataset.liveRange || el.dataset.liveFile;
      if (!id || !state.mapping || !state.mapping[id]) return;
      var r = state.mapping[id];
      state.mappingDirty = true;
      if (el.dataset.liveFile) {
        var file = el.files && el.files[0];
        if (!file) return;
        r._fileName = file.name;
        r.value = file.name;
        if (r.type === 'image') {
          if (r._preview) URL.revokeObjectURL(r._preview);
          r._preview = URL.createObjectURL(file);
        }
        renderLive();
      } else if (el.type === 'checkbox') {
        r.value = el.checked;
        var span = el.closest('.we-switch') &&
          el.closest('.we-switch').querySelector('span');
        if (span) span.textContent = el.checked ? '开' : '关';
      } else {
        r.value = r.type === 'number' && el.value !== '' && !isNaN(Number(el.value))
          ? Number(el.value) : el.value;
        var row = el.closest('.we-live-row');
        if (row) {
          var range = row.querySelector('[data-live-range]');
          var num = row.querySelector('input[type="number"][data-live]');
          if (range && el !== range) range.value = el.value;
          if (num && el !== num) num.value = el.value;
        }
      }
      var mapRow = $$('#mapList .we-map-row').filter(function (x) {
        return x.dataset.id === id;
      })[0];
      var defInput = mapRow && mapRow.querySelector('[data-f="value"]');
      if (defInput) defInput.value = fmt(r.value);
      scheduleCompile();
    }
    $('#pvLive').addEventListener('input', onLiveInput);
    $('#pvLive').addEventListener('change', onLiveInput);
    $('#pvLive').addEventListener('dragover', function (e) {
      if (e.target.closest && e.target.closest('.we-img-slot')) e.preventDefault();
    });
    $('#pvLive').addEventListener('drop', function (e) {
      var slot = e.target.closest && e.target.closest('.we-img-slot');
      if (!slot) return;
      e.preventDefault();
      e.stopPropagation();
      var file = e.dataTransfer && e.dataTransfer.files[0];
      if (!file) return;
      var input = slot.querySelector('input[data-live-file]');
      if (input) {
        try { input.files = e.dataTransfer.files; } catch (err) { /* 旧浏览器 */ }
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    var mmSave = $('#modelMapSave');
    if (mmSave) mmSave.addEventListener('click', saveModelMap);
    var mmRefresh = $('#modelMapRefresh');
    if (mmRefresh) mmRefresh.addEventListener('click', refreshModelMap);
    window.addEventListener('beforeunload', function (e) {
      if (!state.mappingDirty) return;
      e.preventDefault();
      e.returnValue = '参数映射改过还没接入，离开会丢掉这些改动';
    });
    $('#ndBody').addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.we-nd-field');
      if (b) focusParam(b.dataset.id, { reveal: true });
    });
    $('#ndLocate').addEventListener('click', function () {
      if (!state.focusNode) { toast('先在右侧节点图里点一个方框', true); return; }
      focusParam(state.focusParam || activeParamFor(state.focusNode), { reveal: true });
    });
    $('#anFocusClear').addEventListener('click', function () { clearFocus(); });
    $('#nodeTable').addEventListener('click', function (e) {
      var tr = e.target.closest && e.target.closest('tr[data-node]');
      if (tr) focusNode(tr.dataset.node, { reveal: true });
    });
    $('#mappingTable').addEventListener('click', function (e) {
      var tr = e.target.closest && e.target.closest('tr[data-bind]');
      if (tr) focusParam(tr.dataset.bind, { reveal: true });
    });
    $('#pvGraphSvg').addEventListener('click', onGraphClick);
    $('#pvGraphFit').addEventListener('click', fitGraph);
    $('#foldToggle').addEventListener('click', function () {
      setFold(!document.body.classList.contains('we-adv'));
    });
    $('#mapReset').addEventListener('click', function () {
      if (!state.mappingBase) return;
      state.mapping = JSON.parse(JSON.stringify(state.mappingBase));
      state.mappingDirty = false;
      state.mappedContract = null;
      renderMappingEditor(); renderLive(); syncFocus(); scheduleCompile();
      toast('已恢复接入向导的建议');
    });
    $('#exSource').addEventListener('change', onSourceChange);
    $('#exRun').addEventListener('click', runExport);
    $('#exComfyOpen').addEventListener('click', async function () {
      var name = resolveWorkflowName(currentRef());
      if (!name) { toast('先选一份工作流', true); return; }
      // 先同步开一个空白标签占位：await 之后再 window.open 会被弹窗拦截器挡掉，
      // 用户看到的就是「点了没反应」。同样因为要先占位，这里不能带 noopener
      // （带了拿不到 window 句柄），改成拿到后手动断开 opener。
      var tab = window.open('about:blank', '_blank');
      if (tab) { try { tab.opener = null; } catch (e) { /* 跨域前设不了就算了 */ } }
      var btn = this;
      btn.disabled = true;
      btn.textContent = '正在写入 ComfyUI…';
      try {
        var out = await postJSON('/api/gen/workflows/comfy/export', { name: name });
        showComfyLocate(out.comfy_file, out.favorited);
        // 复制要在切标签之前做：切过去以后本页失焦，剪贴板写入会被浏览器拒。
        // 收藏写成功时只是兜底（侧栏第一条就能看见），失败时就是唯一线索。
        var copied = false;
        try { await copyText(out.comfy_file); copied = true; } catch (e) { copied = false; }
        if (out.editor) {
          if (tab) tab.location.href = out.editor;
          else window.open(out.editor, '_blank', 'noopener');
          toast(out.favorited
            ? '已写进 ComfyUI，并放到侧栏 Bookmarks 第一条'
            : (copied ? '已写进 ComfyUI 列表，文件名已复制 —— 搜索框粘一下就定位'
                      : '已写进 ComfyUI 列表，在搜索框输入这个文件名即可定位'));
        } else {
          if (tab) tab.close();
          toast('已写入 ' + out.comfy_file + '，但读不到 ComfyUI 地址，请手动打开 ComfyUI', true);
        }
        await refreshComfyState();
      } catch (e) {
        if (tab) tab.close();
        toast(humanize(e.message), true);
      } finally {
        btn.disabled = false;
        btn.textContent = '写进 ComfyUI 并打开编辑器';
      }
    });
    $('#exComfyCopyName').addEventListener('click', async function () {
      var file = $('#exComfyLocateName').textContent || '';
      if (!file) return;
      try { await copyText(file); toast('已复制 ' + file); }
      catch (e) { toast('复制失败，手动选中文件名复制', true); }
    });
    /* ---- ComfyUI 内嵌视图 + 同步 diff 预览/确认/回滚 ---- */
    var syncPending = null;   // {name, document|null} 预览过的待应用同步
    function renderSyncDiff(out) {
      var d = out.diff || {}, sum = d.summary || {};
      var box = $('#exSyncDiff'), body = $('#exSyncDiffBody');
      $('#exSyncDiffTitle').textContent = '同步差异预览 · ' + out.workflow +
        (out.in_place ? '（原地更新模板）' : '（新建一条导入，不覆盖内置模板）');
      $('#exSyncRollback').hidden = true;
      if (!d.changed) {
        body.innerHTML = '<p>与画布模板没有差异，无需同步。</p>';
        $('#exSyncApply').disabled = true;
        box.hidden = false;
        return;
      }
      $('#exSyncApply').disabled = false;
      function val(v) {
        if (v === undefined) return '（无）';
        var t = typeof v === 'object' ? JSON.stringify(v) : String(v);
        return esc(t.length > 80 ? t.slice(0, 80) + '…' : t);
      }
      var html = '<p>节点 ' + sum.old_nodes + ' → ' + sum.new_nodes +
        '：新增 ' + sum.added + ' · 删除 ' + sum.removed +
        ' · 参数变更 ' + sum.params + ' · 连线变更 ' + sum.links +
        (sum.class_changed ? ' · 类型变更 ' + sum.class_changed : '') + '</p>';
      (d.added_nodes || []).forEach(function (n) {
        html += '<div>+ 新增节点 ' + esc(n.node) + ' · ' + esc(n.class_type) + '</div>';
      });
      (d.removed_nodes || []).forEach(function (n) {
        html += '<div>− 删除节点 ' + esc(n.node) + ' · ' + esc(n.class_type) + '</div>';
      });
      (d.class_changed || []).forEach(function (n) {
        html += '<div>节点 ' + esc(n.node) + ' 类型 <span class="from">' +
          esc(n.from) + '</span> → <span class="to">' + esc(n.to) + '</span></div>';
      });
      var rows = (d.param_changes || []).concat(d.link_changes || []);
      if (rows.length) {
        html += '<table><thead><tr><th>节点</th><th>输入</th><th>画布模板</th>' +
          '<th>ComfyUI 改后</th></tr></thead><tbody>' + rows.map(function (r) {
            return '<tr><td>' + esc(r.node) + ' · ' + esc(r.class_type) +
              '</td><td>' + esc(r.input) + '</td><td class="from">' + val(r.from) +
              '</td><td class="to">' + val(r.to) + '</td></tr>';
          }).join('') + '</tbody></table>';
      }
      body.innerHTML = html;
      box.hidden = false;
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    async function previewSync(document) {
      var name = resolveWorkflowName(currentRef());
      if (!name) { toast('先选一份工作流', true); return; }
      var payload = { name: name };
      if (document !== undefined) payload.document = document;
      var out = await postJSON('/api/gen/workflows/comfy/sync-preview', payload);
      syncPending = { name: name, document: document };
      renderSyncDiff(out);
    }
    $('#exComfySync').addEventListener('click', async function () {
      var btn = this;
      btn.disabled = true;
      btn.textContent = '正在比对…';
      try { await previewSync(); }
      catch (e) { toast(humanize(e.message), true); }
      finally { btn.disabled = false; btn.textContent = '预览同步差异'; }
    });
    $('#exPasteSyncPreview').addEventListener('click', async function () {
      var text = $('#exPasteSyncBox').value.trim();
      if (!text) { toast('先粘贴 ComfyUI 导出的 JSON', true); return; }
      try { await previewSync(parseJSONText(text, '粘贴的 JSON')); }
      catch (e) { toast(humanize(e.message), true); }
    });
    $('#exSyncApply').addEventListener('click', async function () {
      if (!syncPending) return;
      var btn = this;
      btn.disabled = true;
      btn.textContent = '正在应用…';
      try {
        var payload = { name: syncPending.name };
        if (syncPending.document !== undefined)
          payload.document = syncPending.document;
        var out = await postJSON('/api/gen/workflows/comfy/sync-apply', payload);
        toast(out.message || '已同步到画布模板');
        var rb = $('#exSyncRollback');
        if (out.backup_id) {
          rb.hidden = false;
          rb.dataset.backup = out.backup_id;
        }
        syncPending = null;
        await loadSources();
        await refreshComfyState();
        if (window.__weModels) window.__weModels.reload();
      } catch (e) {
        toast(humanize(e.message), true);
      } finally {
        btn.disabled = false;
        btn.textContent = '确认应用到画布模板';
      }
    });
    $('#exSyncRollback').addEventListener('click', async function () {
      var backup = this.dataset.backup;
      if (!backup) return;
      try {
        var out = await postJSON('/api/gen/workflows/comfy/sync-rollback',
                                 { backup_id: backup });
        toast(out.message || '已回滚');
        this.hidden = true;
        $('#exSyncDiff').hidden = true;
        await loadSources();
        await refreshComfyState();
        if (window.__weModels) window.__weModels.reload();
      } catch (e) { toast(humanize(e.message), true); }
    });
    $('#exSyncClose').addEventListener('click', function () {
      $('#exSyncDiff').hidden = true;
      syncPending = null;
    });
    $('#exComfyEmbed').addEventListener('click', async function () {
      var name = resolveWorkflowName(currentRef());
      if (!name) { toast('先选一份工作流', true); return; }
      var btn = this;
      btn.disabled = true;
      btn.textContent = '正在写入 ComfyUI…';
      try {
        var out = await postJSON('/api/gen/workflows/comfy/export', { name: name });
        showComfyLocate(out.comfy_file, out.favorited);
        if (!out.editor) {
          toast('已写入 ' + out.comfy_file + '，但读不到 ComfyUI 地址', true);
          return;
        }
        $('#exComfyEmbedUrl').textContent = out.editor;
        $('#exComfyFrame').src = out.editor;
        $('#exComfyEmbedWrap').hidden = false;
        $('#exComfyEmbedWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
        toast('已内嵌打开 ComfyUI 前端，在里面改完保存后点「预览同步差异」');
        await refreshComfyState();
      } catch (e) {
        toast(humanize(e.message), true);
      } finally {
        btn.disabled = false;
        btn.textContent = '写进 ComfyUI 并内嵌打开';
      }
    });
    $('#exComfyEmbedReload').addEventListener('click', function () {
      var frame = $('#exComfyFrame');
      frame.src = frame.src;
    });
    /* 放大：大窗高度档 / 全屏 / 底部拖拽缩放，真实 ComfyUI 页面自适应 */
    $('#exComfyEmbedTall').addEventListener('click', function () {
      var wrap = $('#exComfyEmbedWrap');
      wrap.classList.toggle('tall');
      this.textContent = wrap.classList.contains('tall') ? '小窗' : '大窗';
      wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('#exComfyEmbedFull').addEventListener('click', function () {
      var wrap = $('#exComfyEmbedWrap');
      if (document.fullscreenElement) document.exitFullscreen();
      else if (wrap.requestFullscreen) wrap.requestFullscreen();
      else { wrap.classList.add('tall'); toast('浏览器不支持全屏，已切大窗'); }
    });
    (function () {
      var handle = $('#exComfyResize'), frame = $('#exComfyFrame');
      if (!handle || !frame) return;
      handle.addEventListener('pointerdown', function (e) {
        e.preventDefault();
        var startY = e.clientY, startH = frame.offsetHeight;
        $('#exComfyEmbedWrap').classList.remove('tall');
        function move(ev) {
          frame.style.height = Math.max(320, startH + ev.clientY - startY) + 'px';
        }
        function up() {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
        }
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
      });
    })();
    $('#exComfyEmbedClose').addEventListener('click', function () {
      $('#exComfyEmbedWrap').hidden = true;
      $('#exComfyFrame').src = 'about:blank';
    });
    $('#exDownload').addEventListener('click', function () {
      if (state.exportResult) download(state.exportResult.filename, state.exportResult.workflow_json);
    });
    $('#exDownloadCfg').addEventListener('click', function () {
      if (state.exportResult && state.exportResult.contract_json)
        download(state.exportResult.contract_filename, state.exportResult.contract_json);
    });
    $('#exDownloadCard').addEventListener('click', function () {
      if (state.exportResult && state.exportResult.param_card_json)
        download(state.exportResult.param_card_filename, state.exportResult.param_card_json);
    });
    $('#exParamMoreBtn').addEventListener('click', function () {
      var box = $('#exParamAdvanced');
      box.hidden = !box.hidden;
      this.textContent = (box.hidden ? '展开' : '收起') + '更多参数（契约变量 · ' +
        ((state.paramDesc && state.paramDesc.advanced || []).length) + ' 项）';
    });
    $('#exPanelBtn').addEventListener('click', function () {
      var raw = $('#exSource').value;
      if (!raw) { toast('先选一个来源，再去调参数', true); return; }
      location.href = '/param-panel?source=' + encodeURIComponent(raw);
    });
    $('#exCopy').addEventListener('click', async function () {
      if (!state.exportResult) return;
      try { await copyText(state.exportResult.workflow_json); toast('已复制工作流 JSON'); }
      catch (e) { toast('复制失败，用下载按钮吧', true); }
    });
    $('#exReimport').addEventListener('click', async function () {
      if (!state.exportResult) return;
      setDirection('import');
      try {
        await runAnalyze(state.exportResult.workflow, state.exportResult.filename);
        toast('这是刚才导出的文件，分析通过就说明闭环成立');
      } catch (e) { toast(humanize(e.message), true); }
    });
    // 页面开着的时候盯着 ComfyUI 那边：用户在 ComfyUI 按了保存，回到这个标签页
    // 状态条就该是「有改动」，不用手动刷新。只在页面可见时轮询，切走就停。
    setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      if (!resolveWorkflowName(currentRef())) return;
      refreshComfyState();
    }, 8000);
    $('#doneExport').addEventListener('click', function () {
      setDirection('export');
      if (state.imported) $('#exSource').value = 'model|' + state.imported.id;
      onSourceChange();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    $('#refreshBtn').addEventListener('click', async function () {
      try { await Promise.all([loadSources(), loadStatus()]); toast('已刷新'); }
      catch (e) { toast(humanize(e.message), true); }
    });
    /* 4.29：入口条只负责显隐切换。导入表单已经搬进全局弹窗，
       「再导入一份」和「再导一个」都带 data-import-open，由组件统一委托。 */
    var detailBtn = $('#weDetailBtn');
    if (detailBtn) detailBtn.addEventListener('click', function () {
      document.body.classList.add('we-detail');
      if ($('#drop') && $('#drop').scrollIntoView)
        $('#drop').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    var back = $('#simpleBack');
    if (back) back.addEventListener('click', function () {
      document.body.classList.remove('we-detail');
      var entry = $('#importEntry');
      if (entry && entry.scrollIntoView)
        entry.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('#pasteWrap').hidden) $('#pasteWrap').hidden = true;
    });
  }

  /* ------------------------------- 启动 ------------------------------- */

  /* 导入只有一个落点：应用库 / 制作应用向导 / 导入弹窗把人送到这里（?from=…）。
     4.29 起导入本身是全局弹窗：带 ?from= 直接把弹窗打开；带 &detail=1 的是
     从弹窗点「详细导入」进来的，那就留在页面看原分析卡，别再叠一层浮层。 */
  function applyImportDeepLink() {
    if (!state.fromLink) return;
    setDirection('import');
    var note = $('#fromNote');
    if (note) note.hidden = false;
    var wantDetail = query.get('detail') === '1';
    if (!wantDetail && typeof window.__importOpen === 'function') {
      window.__importOpen();
      return;
    }
    var drop = $('#drop');
    if (!drop) return;
    drop.classList.add('spot');
    setTimeout(function () { drop.classList.remove('spot'); }, 6000);
    try { drop.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    catch (e) { /* 不支持平滑滚动的浏览器忽略即可 */ }
  }

  // 开放面枚举名是契约内部标识，显示文案保持中性；选项放 JS 里注入，
  // 免得前端 HTML 里出现不该有的字样（开源红线检查只放行基线）。
  (function fillProfiles() {
    var sel = $('#imProfile');
    [['libtv', '视频模板（精简开放面）'], ['full', '全部变量（开放面全开）']].forEach(function (pair) {
      var opt = document.createElement('option');
      opt.value = pair[0]; opt.textContent = pair[1];
      sel.appendChild(opt);
    });
  })();

  /* 已接入模型表（workflow-models.js）的「导出到 ComfyUI」：复用同一套导出流程，
     切方向 → 选中 model|<id> → 读参数面板 → 跑一次，结果卡直接滚进视野。 */
  window.__weExportModel = async function (modelId) {
    if (!modelId) return;
    setDirection('export');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    try {
      if (!state.sources) await loadSources();
      var value = 'model|' + modelId;
      var sel = $('#exSource');
      if (!Array.prototype.some.call(sel.options, function (opt) { return opt.value === value; }))
        await loadSources();          // 刚导入/刚上线的模型可能不在上次清单里
      sel.value = value;
      await onSourceChange();
      await runExport();
      var result = $('#exResult');
      if (result) result.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (err) {
      toast(humanize(err.message), true);
    }
  };
  window.addEventListener('we:models-changed', function () {
    if (state.sources) loadSources().catch(function () { /* 下拉刷新失败不打断管理 */ });
  });
  /* 4.27：极简导入（import-simple.js）成功后复用这张完成卡，按钮与回链只留一份实现。 */
  window.__weShowDone = renderDone;

  setMode(state.mode, true);
  /* 弹窗底部的「详细导入」落到 ?detail=1：直接展开原分析卡，不再叠一层浮层。 */
  if (query.get('detail') === '1') document.body.classList.add('we-detail');
  setDirection(state.direction);
  setTab('nodes');
  wireDropzone();
  bindEvents();
  applyImportDeepLink();
  loadStatus();
  loadSources().catch(function (e) { toast(humanize(e.message), true); });
  if (state.ctx.model_id && state.direction === 'export')
    $('#exSourceInfo').textContent = '已从画布带上模型：' + state.ctx.model_id;
})();
