// Vite serves this trusted artifact as <script type="module">. JSDOM has
// no module-script loader. Execute its single bundled entry with lexical
// scope and strict top-level this, not as a classic script: a minifier's
// local function (e.g. "go") must not replace the native window.go bridge.
export function evaluateBuiltEntry(w, source) {
  const bridge = w.go;
  w.eval('(function () { "use strict";\n' + source + '\n})();');
  if (w.go !== bridge) throw Error('Production entry replaced the native bridge');
}
