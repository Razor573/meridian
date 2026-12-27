'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAIN_SRC = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const RENDERER_SRC = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

function loadIsAllowedExternalUrl() {
  const constMatch = MAIN_SRC.match(/const ALLOWED_EXTERNAL_PROTOCOLS = new Set\(\[[^\]]+\]\);/);
  const fnMatch = MAIN_SRC.match(/function isAllowedExternalUrl\(rawUrl\) \{[\s\S]*?\n\}/);
  assert.ok(constMatch, 'ALLOWED_EXTERNAL_PROTOCOLS must be defined in main.js');
  assert.ok(fnMatch, 'isAllowedExternalUrl(rawUrl) must be defined in main.js');
  const sandbox = { URL };
  vm.createContext(sandbox);
  vm.runInContext(`${constMatch[0]}\n${fnMatch[0]}\nglobalThis.isAllowedExternalUrl = isAllowedExternalUrl;`, sandbox);
  return sandbox.isAllowedExternalUrl;
}

test('open-pane validates external URLs against an explicit protocol allowlist', () => {
  const isAllowedExternalUrl = loadIsAllowedExternalUrl();

  // Allowed legitimate schemes used by permissions.html and renderer.js
  assert.equal(isAllowedExternalUrl('https://stripe.com/about'), true);
  assert.equal(isAllowedExternalUrl('http://127.0.0.1:4123/healthz'), true);
  assert.equal(isAllowedExternalUrl('ms-settings:privacy-microphone'), true);
  assert.equal(isAllowedExternalUrl('ms-settings:privacy-screenrecorder'), true);
  assert.equal(isAllowedExternalUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'), true);

  // Blocked dangerous schemes & malformed inputs
  assert.equal(isAllowedExternalUrl('file:///C:/Windows/System32/calc.exe'), false);
  assert.equal(isAllowedExternalUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedExternalUrl('ms-msdt:/id PCWDiagnostic'), false);
  assert.equal(isAllowedExternalUrl('\\\\evil-host\\share\\payload.exe'), false);
  assert.equal(isAllowedExternalUrl('cmd.exe'), false);
  assert.equal(isAllowedExternalUrl(''), false);
  assert.equal(isAllowedExternalUrl(null), false);
  assert.equal(isAllowedExternalUrl(123), false);

  // Confirm open-pane handler gates shell.openExternal on isAllowedExternalUrl
  const openPaneLine = MAIN_SRC.match(/ipcMain\.on\('open-pane',[^\n]+/);
  assert.ok(openPaneLine, 'open-pane IPC handler must exist in main.js');
  assert.match(openPaneLine[0], /isAllowedExternalUrl\(url\)/, 'open-pane must validate url with isAllowedExternalUrl');
});

test('renderAttachedFiles escapes file paths and names instead of raw HTML interpolation', () => {
  const fnMatch = RENDERER_SRC.match(/function renderAttachedFiles\(files\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'renderAttachedFiles must exist in renderer.js');
  const body = fnMatch[0];
  assert.equal(body.includes('title="${f.path}"'), false, 'f.path must not be interpolated raw into HTML');
  assert.equal(body.includes('${f.name}'), false, 'f.name must not be interpolated raw into HTML');
  assert.match(body, /esc\(f\.path\)|textContent/, 'renderAttachedFiles must escape f.path or use DOM APIs');
});

test('refreshAutoAnswerLog escapes verdict, reason, and error messages before innerHTML', () => {
  const fnMatch = RENDERER_SRC.match(/async function refreshAutoAnswerLog\(\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'refreshAutoAnswerLog must exist in renderer.js');
  const body = fnMatch[0];
  assert.equal(body.includes('${(item.reason || \'\')}'), false, 'item.reason must be HTML-escaped');
  assert.equal(body.includes('${e.message}'), false, 'error message must be HTML-escaped');
  assert.equal(body.includes('${(item.verdict || \'silent\').toUpperCase()}'), false, 'item.verdict must be HTML-escaped');
});
