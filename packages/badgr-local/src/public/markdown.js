// Renders a model's answer as HTML for the Playground. Plain classic script (no modules) so the page can load it from its own
// origin. Every character is escaped before any tag is added, so the only tags in the output are the ones written here, and
// links are kept only for http and https addresses.
var badgrMarkdown = (function () {
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  function inline(s) {
    return esc(s).split(/(`[^`\n]+`)/).map(function (part, i) {
      if (i % 2 === 1) return '<code>' + part.slice(1, -1) + '</code>';
      return part
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_, t, u) { return '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + t + '</a>'; })
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    }).join('');
  }
  function render(text) {
    var lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    var out = [], para = [], list = null, code = null;
    function flushPara() { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } }
    function flushList() { if (list) { out.push('<' + list.tag + '>' + list.items.map(function (x) { return '<li>' + inline(x) + '</li>'; }).join('') + '</' + list.tag + '>'); list = null; } }
    lines.forEach(function (line) {
      if (code !== null) {
        if (/^\s*```/.test(line)) { out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>'); code = null; }
        else code.push(line);
        return;
      }
      if (/^\s*```/.test(line)) { flushPara(); flushList(); code = []; return; }
      if (!line.trim()) { flushPara(); flushList(); return; }
      var heading = /^(#{1,3})\s+(.*)$/.exec(line);
      if (heading) { flushPara(); flushList(); var level = heading[1].length + 2; out.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>'); return; }
      var bullet = /^\s*[-*]\s+(.*)$/.exec(line), number = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (bullet || number) {
        flushPara();
        var tag = bullet ? 'ul' : 'ol';
        if (!list || list.tag !== tag) { flushList(); list = { tag: tag, items: [] }; }
        list.items.push((bullet || number)[1]);
        return;
      }
      flushList();
      para.push(line.trim());
    });
    if (code !== null) out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>');   // an unfinished block still shows its text
    flushPara(); flushList();
    return out.join('');
  }
  return render;
})();
