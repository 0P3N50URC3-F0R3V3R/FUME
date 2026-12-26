'use strict';

// An admin's per-game ignore rules for folder uploads. client-cs/IgnoreRules.cs mirrors this; both run test/fixtures/ignore-cases.json.
const MAX_RULES = 2000;
const MAX_LENGTH = 500;

function cleanRules(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_RULES || !value.every((r) => typeof r === 'string' && r.length <= MAX_LENGTH)) return null;
  return value.map((r) => r.trim()).filter(Boolean);
}

function parse(rule) {
  let text = rule.trim().replaceAll('\\', '/');
  const dirOnly = text.endsWith('/');
  text = text.replace(/\/+$/, '');
  // A slash anywhere ties the rule to that place under the picked folder.
  const anchored = text.includes('/');
  text = text.replace(/^\/+/, '');
  if (!text) return null;
  const source = text.replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return { dirOnly, anchored, pattern: new RegExp(`^${source}$`, 'iu') };
}

// (rel, isDir) => whether this file or folder stays behind. rel uses '/' and is relative to the picked folder.
function compile(rules) {
  const parsed = rules.map(parse).filter(Boolean);
  return (rel, isDir) => {
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    return parsed.some((r) => (isDir || !r.dirOnly) && r.pattern.test(r.anchored ? rel : name));
  };
}

module.exports = { MAX_RULES, MAX_LENGTH, cleanRules, compile };
