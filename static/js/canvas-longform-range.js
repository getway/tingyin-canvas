/* 长视频导演台 · T04/T05 目标范围计算、幂等 request_id 与 409 细分冲突提示 */
(function (root) {
  'use strict';

  function segIdOf(seg, i) {
    return String((seg && (seg.segmentId || seg.segment_id)) || ('idx-' + i));
  }

  function hasVideo(seg) {
    return !!String((seg && (seg.videoFile || seg.video_file)) || '').trim();
  }

  function isEmptyVideoSeg(seg) {
    if (!seg || seg.editLocked === true || seg.edit_locked === true) return false;
    var st = String(seg.status || 'pending');
    return st === 'pending' && !hasVideo(seg);
  }

  function isEmptyPromptSeg(seg) {
    if (!seg || seg.editLocked === true || seg.edit_locked === true || hasVideo(seg)) return false;
    var st = String(seg.status || 'pending');
    if (st === 'running' || st === 'queued') return false;
    if (seg._promptTouched === true) return false;
    return !String(seg.prompt || '').trim();
  }

  /* 产出按时间顺序的下标数组（空集不退化成全选） */
  function selectIntentIdxs(segs, intent, startIdx) {
    var list = Array.isArray(segs) ? segs : [];
    var out = [];
    if (intent === 'empty_prompt') {
      list.forEach(function (s, i) { if (isEmptyPromptSeg(s)) out.push(i); });
      return out;
    }
    if (intent === 'empty_video') {
      list.forEach(function (s, i) { if (isEmptyVideoSeg(s)) out.push(i); });
      return out;
    }
    if (intent === 'retry_failed') {
      list.forEach(function (s, i) {
        if (s && s.editLocked !== true && s.edit_locked !== true && String(s.status || '') === 'failed') out.push(i);
      });
      return out;
    }
    if (intent === 'gap_to_next') {
      var pos = Number(startIdx);
      if (!(pos >= 0 && pos < list.length) || !isEmptyVideoSeg(list[pos])) return [];
      for (var k = pos; k < list.length; k++) {
        if (!isEmptyVideoSeg(list[k])) break;
        out.push(k);
      }
      return out;
    }
    return [];
  }

  function formatConflictError(err) {
    var det = err && err.detail && typeof err.detail === 'object' ? err.detail : null;
    if (!det) return String((err && err.message) || err || '请求被拦截');
    if (det.code === 'locked_segments') {
      return '包含已锁定镜头（' + (det.segment_ids || []).join('、') + '），未执行任何修改或生成';
    }
    if (det.code === 'revision_conflict') {
      return '导演稿已在别处更新（修订 #' + det.edit_revision + '），请刷新后重试';
    }
    if (det.code === 'scope_changed') {
      return '执行目标或参数已变化，原确认已失效，请重新预览确认';
    }
    if (det.missing_dependencies) {
      return '缺少前置成片：' + det.missing_dependencies.join('、');
    }
    return String(det.message || (err && err.message) || '操作被拦截');
  }

  var api = {
    segIdOf: segIdOf,
    selectIntentIdxs: selectIntentIdxs,
    formatConflictError: formatConflictError
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.__lfdRange = api;
})(typeof window !== 'undefined' ? window : globalThis);
