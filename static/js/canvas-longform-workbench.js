/* 导演台只读生成计划与补镜审稿。预览请求不含素材地址、提示词、凭据。 */
(function (root) {
  'use strict';

  function draftOf(n, recipe) {
    const chained = !!n.continuationWorkflow || (!n.firstWorkflow &&
      !!(recipe && recipe.continuation_workflows && recipe.continuation_workflows.length));
    return {
      continuity_enabled: n.continuityEnabled !== false,
      ai_continuity: n.aiContinuity === true,
      workflows: { continuations: chained ? [true] : [] },
      segments: n.segments.map((s, i) => ({
        segmentId: String(s.segmentId || ''), index: i + 1,
        duration: Math.max(0, Number(s.duration) || Number(s.end) - Number(s.start) || 0),
        anchor: s.anchor !== false, edit_locked: !!s.editLocked,
        status: s.status || 'pending', video_file: s.videoFile ? 'present' : ''
      }))
    };
  }

  // 只在本地比较；同样时长但切换了版本或编辑了稿件，也需要重新确认。
  function signature(n, draft) {
    return JSON.stringify([n.id, n.jobId, n.recipeId, n.firstWorkflow, n.continuationWorkflow,
      n.aspectRatio, n.megapixels, n.editRevision, n.prompt, n.images, n.videos, n.audios, draft,
      n.segments.map(s => [s.prompt, s.seed, s.videoFile, s.start, s.end, s.shotLabel, s.images, s.refMode, s.audioRef])]);
  }

  function matches(pv, draft, scope) {
    if (!pv || !['targets','blockers','dependency_ids','missing_dependencies','replace_existing','skipped']
      .every(key => Array.isArray(pv[key]))) return false;
    if (!pv.can_run) return pv.blockers.length > 0;
    if (pv.can_run !== true || !pv.calls || !Number.isFinite(pv.total_seconds) ||
      pv.calls.video !== pv.targets.length || pv.merge_when_ready !== !!scope.merge_when_ready) return false;
    const ids = new Set(scope.segment_ids);
    const extra = new Set(pv.dependency_ids || []);
    if (!scope.include_dependencies && extra.size) return false;
    const valid = new Set(draft.segments.filter(s => !s.edit_locked).map(s => s.segmentId));
    const targets = new Set(pv.targets);
    return pv.blockers.length === 0 && ids.size > 0 && targets.size === pv.targets.length &&
      [...ids, ...extra].every(id => targets.has(id)) &&
      pv.targets.every(id => valid.has(id) && (ids.has(id) || extra.has(id)));
  }

  function preview(api, n, recipe, state, update) {
    const draft = draftOf(n, recipe);
    state.signature = signature(n, draft);
    state.pending = true;
    const scope = state.scope;
    return api('/api/longform/range-preview', {draft, run_scope: scope}).then(out => {
      if (!matches(out.preview, draft, scope)) throw new Error('Invalid preview');
      state.result = out.preview;
    }).catch(() => {
      state.error = '未能核对范围。请确认本地服务已更新并重试，未提交任务。';
    }).then(() => {
      state.pending = false;
      update(state);
    });
  }

  function planHtml(state, label, escape) {
    if (state.pending) return '<div class="wb-plan" role="status">正在核对分镜和接缝依赖…</div>';
    if (state.error) return '<div class="wb-plan" role="alert">' + escape(state.error) + '</div>';
    const pv = state.result;
    if (!pv) return '';
    const names = ids => escape((ids || []).map(label).join('、'));
    const rows = [];
    if (pv.can_run) {
      rows.push('<b>预计 ' + pv.targets.length + ' 镜 · ' + escape(pv.total_seconds) +
        ' 秒 · 视频调用 ' + escape(pv.calls.video) + ' 次</b>');
      rows.push('执行：' + names(pv.targets));
      rows.push('费用：' + escape(pv.cost && pv.cost.display || '未知') +
        (pv.merge_when_ready ? ' · 齐片后合并' : ' · 不合并'));
      if (pv.replace_existing.length) rows.push('<span class="wb-warn">将替换现有成片：' +
        names(pv.replace_existing) + '（旧版归档）</span>');
      rows.push('跳过 ' + pv.skipped.length + ' 镜（含锁定 ' +
        pv.skipped.filter(s => s.reason === '已锁定').length + ' 镜）');
    }
    if (pv.dependency_ids.length) rows.push('<span class="wb-warn">' +
      (pv.can_run ? '已加入前置：' : '缺少前置：') + names(pv.dependency_ids) + '</span>');
    for (const b of pv.blockers) {
      if ((pv.missing_dependencies || []).length) continue;
      rows.push('<span class="wb-error">' + escape(b.message || '当前范围无法执行') + '</span>');
    }
    rows.push('<small>按当前导演稿预估。仅在确认后提交，未列出的镜头不会被加入。</small>');
    return '<div class="wb-plan" role="status">' + rows.map(row => '<div>' + row + '</div>').join('') + '</div>';
  }

  // 保留共同前后缀。长稿限制比较矩阵尺寸，避免输入时卡住。
  function changes(before, after) {
    const a = Array.from(before), b = Array.from(after), out = [];
    function add(tag, text) {
      if (!text) return;
      const prev = out[out.length - 1];
      if (prev && prev.tag === tag) prev.text += text;
      else out.push({tag, text});
    }
    let i = 0, endA = a.length, endB = b.length;
    while (i < endA && a[i] === b[i]) i++;
    while (endA > i && endB > i && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
    add('span', a.slice(0, i).join(''));
    const x = a.slice(i, endA), y = b.slice(i, endB);
    if (!x.length || !y.length || x.length * y.length > 160000 || x.length > 1600) {
      add('del', x.join('')); add('ins', y.join(''));
    } else {
      const m = Array.from({length:x.length + 1}, () => new Uint32Array(y.length + 1));
      for (let u = x.length - 1; u >= 0; u--) {
        for (let v = y.length - 1; v >= 0; v--) {
          m[u][v] = x[u] === y[v] ? m[u+1][v+1]+1 : Math.max(m[u+1][v], m[u][v+1]);
        }
      }
      let u = 0, v = 0;
      while (u < x.length || v < y.length) {
        if (x[u] === y[v]) { add('span', x[u++]); v++; }
        else if (v === y.length || (u < x.length && m[u+1][v] >= m[u][v+1])) add('del', x[u++]);
        else add('ins', y[v++]);
      }
    }
    add('span', a.slice(endA).join(''));
    return out;
  }

  function compare(box, before, after) {
    box.hidden = !after;
    if (!after) return;
    const body = box.querySelector('.wb-change');
    body.replaceChildren();
    for (const item of changes(before, after)) {
      const el = document.createElement(item.tag);
      el.textContent = item.text;
      body.appendChild(el);
    }
  }

  // 只报告可直接从稿件验证的风险，不声称能替代成片验收。
  function reviewPrompt(text, refCount) {
    const issues = [], source = String(text || '');
    const pictures = [...source.matchAll(/\bPicture\s+(\d+)\b/gi)].map(m => +m[1]);
    if (pictures.some(n => n < 1 || n > refCount)) {
      issues.push('图片编号超出本段参考槽；请补引用或按本段槽位重编号。');
    }
    const speech = /<d>[^]*?<\/d>/gi;
    let match;
    while ((match = speech.exec(source))) {
      const cue = source.slice(Math.max(0, match.index - 190), match.index);
      if (/(?:thinks? to (?:himself|herself)|内心独白|心想|lips? (?:shut|closed|stay pressed together)|嘴唇紧闭|闭着嘴)/i.test(cue) &&
          !/(?:says in an off-screen voiceover|自白|旁白|画外声|画外音|inner monologue)/i.test(cue)) {
        issues.push('声音类型待明确：对白需要角色开口；自白是内心声；旁白是画外声。内心想法或闭嘴配 <d> 时，请明确标注画外发声方式。');
        break;
      }
    }
    return issues;
  }

  function reviewHtml(text, refCount, escape) {
    return reviewPrompt(text, refCount).map(s =>
      '<div class="wb-script-warning" role="status">' + escape(s) + '</div>').join('');
  }

  function bindingHtml(node, shared, segRefs, nodes, connections, escape) {
    const byId = new Map((nodes || []).map(n => [String(n.id), n]));
    const linked = refs => new Set((refs || []).filter(r => typeof r === 'string' &&
      r.startsWith('node:') && byId.has(r.slice(5))).map(r => r.slice(5))).size;
    const incoming = new Set((connections || []).filter(c => c.to === node.id &&
      byId.get(String(c.from))?.type === 'image').map(c => c.from)).size;
    return '<span class="wb-binding" title="节点引用随源素材换版；本段使用自定义素材时覆盖公共槽位">' +
      '本段 ' + escape(segRefs.length) + ' 图 · 节点引用 ' + linked(segRefs) +
      ' · 公共 ' + escape(shared.length) + ' 图 / 入线 ' + incoming + '</span>';
  }

  const helpers = {draftOf, signature, matches, preview, planHtml, changes, compare, reviewPrompt, reviewHtml, bindingHtml};
  if (root && root.__lfdUx) root.__lfdUx.workbench = helpers;
  if (typeof module === 'object' && module.exports) module.exports = helpers;
})(typeof window === 'undefined' ? null : window);
