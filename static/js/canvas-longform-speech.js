/* 声音摘要只读原稿：对白、自白与旁白保留各自的表演方式。 */
(function (root) {
  'use strict';
  const labels = { dialogue: '对白 · 开口', monologue: '自白 · 内心声', narration: '旁白 · 画外声' };
  function kindOf(cue) {
    if (/(?:内心独白|内心自白|自白|心声|心想|心里想|inner\s+(?:monologue|voice)|thinks?\s+to\s+(?:himself|herself|themselves)|\bO\.?S\.?\b)/i.test(cue)) return 'monologue';
    if (/(?:旁白|画外音|画外声|voice[ -]?over|narrat(?:ion|or)|\bV\.?O\.?\b)/i.test(cue)) return 'narration';
    return 'dialogue';
  }
  function entries(text) {
    const out = [], source = String(text || '');
    const rx = /<d>\s*(?:\[[^\]\n]+\])?\s*([^]*?)<\/d>|[「『“"]([^」』”"\n]+)[」』”"]/gi;
    let m, end = 0;
    while ((m = rx.exec(source))) {
      const cue = source.slice(Math.max(end, m.index - 220), m.index).split(/[\n；;。！？!?]/).pop().trim();
      const tagged = m[1] !== undefined, kind = kindOf(cue);
      const line = String(tagged ? m[1] : m[2]).trim();
      const explicit = /(?:[：:]|说|问|答|喊|自白|独白|心想|心声|旁白|画外|says?|asks?|whispers?|thinks?|voiceover)\s*[^]*$/i.test(cue);
      if (line && (tagged || explicit || /^[\w\u3400-\u9fff]{1,8}(?:[（(][^）)]*[）)])?$/.test(cue))) {
        const speaker = cue.replace(/^[^]*[，,]/, '').replace(/[：:]\s*$/, '').trim();
        if (!out.some(r => r.kind === kind && r.speaker === speaker && r.line === line)) out.push({ kind, speaker, line, position: m.index });
      }
      end = rx.lastIndex;
    }
    const remainder = source.replace(rx, match => ' '.repeat(match.length)).replace(/[；;]/g, '\n');
    for (const m of remainder.matchAll(/^\s*([^：:\n]{1,30})[：:][ \t]*([^\n]+)$/gm)) {
      if (m && m[2].trim() && (kindOf(m[1]) !== 'dialogue' || /^[\w\u3400-\u9fff]{1,8}$/.test(m[1]))) {
        if (!/^(?:画面|镜头|动作|表情|运镜|场景|提示词|summary)$/.test(m[1])) out.push({ kind: kindOf(m[1]), speaker: m[1], line: m[2].trim(), position: m.index });
      }
    }
    return out.sort((a, b) => a.position - b.position).map(({position, ...row}) => row);
  }
  function summaryHtml(text, escape) {
    const rows = entries(text);
    if (!rows.length) return '';
    return '<div class="lfd-speech-summary" aria-label="对白、自白与旁白">' + rows.map(r =>
      '<div class="lfd-speech-row" data-speech-kind="' + r.kind + '"><b>' + labels[r.kind] + '</b><p>' +
      (r.speaker ? '<small>' + escape(r.speaker) + '</small> ' : '') + escape(r.line) + '</p></div>').join('') + '</div>';
  }
  const helpers = { kindOf, entries, summaryHtml, labels };
  if (root && root.__lfdUx) root.__lfdUx.speech = helpers;
  if (typeof module === 'object' && module.exports) module.exports = helpers;
})(typeof window === 'undefined' ? null : window);
