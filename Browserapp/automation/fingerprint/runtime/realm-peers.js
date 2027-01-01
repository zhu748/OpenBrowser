'use strict';

// Serialized into the document and sandbox bootstraps. A function from a
// removed frame can retain its entire realm. Only live windows should own
// these functions. Reuse cleared slots when a long-lived page hits the cap.
function createRealmPeers(limit) {
  const Ref = typeof WeakRef === 'function' ? WeakRef : null;
  const refs = [];
  const known = new WeakSet();
  const at = index => Ref ? refs[index]?.deref() : refs[index];
  const register = fn => {
    if (typeof fn !== 'function' || known.has(fn)) return false;
    try {
      if (Ref && refs.length === limit) {
        for (let i = refs.length - 1; i >= 0; i--) {
          if (!at(i)) refs.splice(i, 1);
        }
      }
      if (refs.length >= limit) return false;
      refs.push(Ref ? new Ref(fn) : fn);
      known.add(fn);
      return true;
    } catch (_) { return false; }
  };
  return { register, at, get length() { return refs.length; } };
}

module.exports = createRealmPeers;
