"use strict";

const { parseProxy } = require("./proxy-config");

function parsedProxy(value) {
  try {
    return parseProxy(String(value || "").trim());
  } catch (_) {
    return null;
  }
}

function proxyHasCredentials(value) {
  return Boolean(parsedProxy(value)?.authenticated);
}

function hasExplicitScheme(value) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(String(value || "").trim());
}

function parseProxyIdentity(value) {
  return { config: parsedProxy(value), explicitScheme: hasExplicitScheme(value) };
}

function sameParsedEndpoint(left, right) {
  const a = left?.config;
  const b = right?.config;
  if (!a || !b) return false;
  if (a.host !== b.host || Number(a.port) !== Number(b.port)) return false;
  if (left.explicitScheme && right.explicitScheme) {
    return a.protocol === b.protocol;
  }
  return true;
}

function sameParsedIdentity(left, right) {
  if (!sameParsedEndpoint(left, right)) return false;
  return Boolean(
    String(left.config.username || "") === String(right.config.username || "")
    && String(left.config.password || "") === String(right.config.password || ""),
  );
}

function sameProxyEndpoint(left, right) {
  return sameParsedEndpoint(parseProxyIdentity(left), parseProxyIdentity(right));
}

function sameProxyIdentity(left, right) {
  return sameParsedIdentity(parseProxyIdentity(left), parseProxyIdentity(right));
}

function ownAliasValue(input, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(input || {}, key)) {
      return { present: true, value: input[key] };
    }
  }
  return { present: false, value: undefined };
}

function profileProxyAssociation(value) {
  const topLevel = ownAliasValue(value, ["proxyId", "proxy_id", "proxyLibraryId", "proxy_library_id"]);
  if (topLevel.present) return topLevel;
  return ownAliasValue(value?.proxyMeta, ["proxyId", "proxy_id", "proxyLibraryId", "proxy_library_id"]);
}

function normalizedProxyAssociationId(value) {
  if (value == null || String(value).trim() === "") return null;
  return String(value).trim().slice(0, 128);
}

module.exports = {
  parsedProxy,
  parseProxyIdentity,
  proxyHasCredentials,
  hasExplicitScheme,
  sameParsedEndpoint,
  sameParsedIdentity,
  sameProxyEndpoint,
  sameProxyIdentity,
  profileProxyAssociation,
  normalizedProxyAssociationId,
};
