/* 简版导演台：分镜草案编排。只生成待审稿，复用现有保真分镜与音频分析接口。 */
(function () {
  'use strict';
  var U = window.__lfdUx;
  if (!U) return;
  var pending = new Map();
  var post = function (url, body) { return window.TingyinAPI.json(url, 'POST', body); };
  var labels = { 'tail-frame': '连续衔接', 'action-match': '动作匹配', 'hard-cut': '独立切镜' };

  function fingerprint(n, D) {
    return JSON.stringify([n.id, D.h3Prompt(n), n.totalSeconds, n.targetSeconds, n.aspectRatio,
      n.recipeId, n.firstWorkflow, n.continuationWorkflow, n.continuityEnabled, n.aiProvider, n.aiModel,
      n.boardSource, n.boardSeam, n.boardMusic, n.boardImage, n.post,
      D.sharedImgs(n), D.sharedMediaRefs(n, 'audio'), D.sharedMediaRefs(n, 'video'),
      (n.segments || []).map(function (s) { return [s.segmentId, s.prompt, s.dialogue,
        s.start, s.end, s.anchor, s.seam, s.seamNote, s.images, s.refMode, s.editLocked, s.videoFile]; })]);
  }
  function assertEditable(n, D) {
    if (D.isActiveStatus(n.jobStatus) || D.isPaused(n)) throw new Error('请先结束当前生成任务');
    if ((n.segments || []).some(function (s) { return s.editLocked; })) throw new Error('有镜头已锁定，请先解锁再重新分镜');
  }
  function refsOf(n, D) {
    var out = [];
    ['image', 'video', 'audio'].forEach(function (kind) {
      var refs = kind === 'image' ? D.sharedImgs(n) : D.sharedMediaRefs(n, kind);
      refs.forEach(function (r) {
        if (D.refMissing(r)) throw new Error('素材引用已失效：' + D.refName(r));
        var url = D.refUrl(r);
        if (!url) throw new Error('素材尚未就绪：' + D.refName(r));
        out.push({ kind: kind === 'image' ? 'picture' : kind, url: url, name: D.refName(r) });
      });
    });
    return out;
  }
  function pickRef(list, chosen) { return chosen && list.indexOf(chosen) >= 0 ? chosen : list[0]; }
  async function audioGuide(n, D) {
    var src = n.boardSource || 'script';
    if (src !== 'music' && !D.needsAudio(n)) return null;
    var ref = pickRef(D.sharedMediaRefs(n, 'audio'), n.boardMusic);
    var url = ref && D.refUrl(ref);
    if (!url) throw new Error('先添加一条音乐或驱动音频');
    var target = Number(n.targetSeconds) || 8;
    var analysis = await post('/api/media/audio-segment', { url: url, target_sec: target, max_sec: target + 0.5 });
    if (!(analysis.duration > 0)) throw new Error('未能读出音频时长');
    if (analysis.duration > 120) throw new Error('当前自动分镜支持 120 秒以内，请先裁剪音频');
    return { url: url, analysis: analysis };
  }
  function requestOf(n, D, refs, guide) {
    var source = n.boardSource || 'script';
    var original = D.h3Prompt(n).trim();
    var imageRefs = D.sharedImgs(n);
    if (source === 'images' && !imageRefs.length) throw new Error('先添加一张参考图片');
    if (source === 'script' && !original) throw new Error('先写下剧本或画面想法，也可以选择按音乐或参考图分镜');
    var primary = source === 'images' ? pickRef(imageRefs, n.boardImage) : '';
    var picNo = primary ? imageRefs.indexOf(primary) + 1 : 0;
    var prompt = original || (picNo
      ? '以 <Picture ' + picNo + '> 为主要视觉依据，保持参考素材中的主体身份与环境一致，编排景别和运镜逐步变化的连贯短片。'
      : '围绕已提供的视觉素材编排与音频时长相符的短片，主体与环境保持一致，镜头由建立画面逐步推进到收束。');
    var hints = [];
    if (picNo) hints.push('主要视觉依据是 <Picture ' + picNo + '>，其余图片仅在相关镜头作为辅助参考。');
    if (guide) {
      var audioNo = refs.filter(function (r) { return r.kind === 'audio'; }).findIndex(function (r) { return r.url === guide.url; }) + 1;
      if (audioNo > 0) hints.push('本次时长与镜头节奏以 <Audio ' + audioNo + '> 为准，其余音频仅在相关段作为辅助素材。');
      hints.push('音频时长 ' + guide.analysis.duration + ' 秒；以下是本地能量/静音分析的建议切点，不是歌词或节拍识别。');
      hints.push('优先在这些区间安排镜头：' + (guide.analysis.segments || []).map(function (s) {
        return Number(s.start).toFixed(2) + '–' + Number(s.end).toFixed(2) + '秒';
      }).join('、'));
      hints.push(D.needsAudio(n) ? '驱动音频全程对口型，不增改台词。' : '音乐仅为配乐依据，不当作对白，不推测歌词。');
    }
    hints.push('分段越少越好，避免多次接续导致画面劣化；除非明显换场或单段过长，尽量合并成更少、更长的段。');
    hints.push('衔接偏好：' + (n.boardSeam === 'hard-cut' ? '全片独立切镜，seam 设 hard-cut。'
      : n.boardSeam === 'tail-frame' ? '尽量连续接续，避免换场，保留段首段尾姿态与运镜方向。'
      : '同场景连续衔接，动作延续采用动作匹配，换场景采用独立切镜。'));
    var req = { prompt: prompt, refs: refs, total_seconds: guide ? guide.analysis.duration : D.totalOf(n),
      audio_mode: D.needsAudio(n) ? 'drive' : 'condition',
      max_segment_seconds: (Number(n.targetSeconds) || 8) + 0.5, audio_text: hints.join('\n') };
    var pick = D.selectedAiModel ? D.selectedAiModel(n) : { provider: n.aiProvider, model: n.aiModel };
    if (pick.provider) req.provider = pick.provider;
    if (pick.model) req.model = pick.model;
    return req;
  }
  async function plan(n, D) {
    assertEditable(n, D);
    var sig = fingerprint(n, D);
    var refs = refsOf(n, D);
    var guide = await audioGuide(n, D);
    var req = requestOf(n, D, refs, guide);
    var out = await post('/api/longform/restoryboard', req);
    assertEditable(n, D);
    if (sig !== fingerprint(n, D)) throw new Error('分镜期间导演稿或素材已改变，请按当前内容重新规划');
    if (!out || !Array.isArray(out.segments) || !out.segments.length) throw new Error('AI 未返回可用的分镜');
    out.segments.forEach(function (s, i) {
      if (n.boardSeam && n.boardSeam !== 'auto') {
        s.seam = i ? n.boardSeam : 'hard-cut'; s.anchor = i > 0 && s.seam !== 'hard-cut';
      }
    });
    D.restory = { nodeId: String(n.id), busy: false, segments: out.segments,
      fidelity: out.fidelity || {}, notes: out.notes || [] };
    pending.set(String(n.id), { sig: sig, draft: D.restory });
    if (guide) D.restory.notes.push('已参考音频时长与建议气口；未识别歌词或精确节拍。');
    return out;
  }
  function apply(n, D) {
    assertEditable(n, D);
    var p = pending.get(String(n.id));
    if (p && p.draft === D.restory && p.sig !== fingerprint(n, D)) throw new Error('当前导演稿或素材已改变，这份预览已过期，请重新规划');
    var fromCompose = p && p.draft === D.restory;
    var previousChain = n.continuityEnabled;
    D.applyRestory(n);
    if (fromCompose) {
      if (n._restoryBackup) n._restoryBackup.continuityEnabled = previousChain;
      n.continuityEnabled = n.boardSeam !== 'hard-cut';
      D.saveSoon(); D.forceRender();
    }
    pending.delete(String(n.id));
  }
  U.compose = { plan: plan, apply: apply, labels: labels, fingerprint: fingerprint, requestOf: requestOf };
})();
