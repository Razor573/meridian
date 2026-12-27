'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const MAIN_SRC = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const RENDERER_SRC = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('1. startMic re-checks micGen after awaiting audioWorklet.addModule', () => {
  const startIdx = RENDERER_SRC.indexOf('async function startMic()');
  const endIdx = RENDERER_SRC.indexOf('function stopMic()', startIdx);
  const body = RENDERER_SRC.slice(startIdx, endIdx);
  const addModIdx = body.indexOf("addModule('audio-worklet-processor.js')");
  assert.ok(addModIdx > -1);
  const afterAddMod = body.slice(addModIdx);
  assert.match(afterAddMod, /if \(gen !== micGen \|\| !audioCtx \|\| !micStream\) return;/);
});

test('2. startSystemAudio guards getDisplayMedia inside try/finally and uses a sysGen generation counter', () => {
  const startIdx = RENDERER_SRC.indexOf('async function startSystemAudio()');
  const endIdx = RENDERER_SRC.indexOf('function stopSystemAudio()', startIdx);
  const stopEndIdx = RENDERER_SRC.indexOf('\n  }', endIdx) + 4;
  const startBody = RENDERER_SRC.slice(startIdx, endIdx);
  const stopBody = RENDERER_SRC.slice(endIdx, stopEndIdx);

  // sysStarting = true must not be followed by an early return before try {
  const startingIdx = startBody.indexOf('sysStarting = true;');
  const tryIdx = startBody.indexOf('try {', startingIdx);
  assert.ok(startingIdx > -1 && tryIdx > startingIdx);
  assert.equal(
    startBody.slice(startingIdx, tryIdx).includes('return;'),
    false,
    'early return before try/finally leaves sysStarting wedged true permanently'
  );

  // Generation counter cancels in-flight getDisplayMedia / addModule after stopSystemAudio
  assert.match(startBody, /const gen = \+\+sysGen;/);
  assert.match(startBody, /if \(gen !== sysGen/);
  assert.match(stopBody, /sysGen\+\+;/);
});

test('3. runFeature watchdog aborts in-flight stream and only suppresses true user aborts', () => {
  const startIdx = MAIN_SRC.indexOf('async function runFeature(');
  const endIdx = MAIN_SRC.indexOf('// -------- IPC', startIdx);
  const body = MAIN_SRC.slice(startIdx, endIdx > -1 ? endIdx : startIdx + 12000);

  // Watchdog must abort currentAbort so the provider HTTP stream does not stay open
  assert.match(body, /watchdogTimedOut\s*=\s*true/);
  assert.match(body, /currentAbort\.abort\(\)/);
  // streamPromise.catch(() => {}) prevents unhandled rejections when stalled wins Promise.race
  assert.match(body, /streamPromise\.catch\(\(\) => \{\}\)/);
  // Catch block must not swallow unrelated provider errors just because their message mentions "abort"
  assert.equal(
    body.includes('if (isReplaced() || (e && /abort/i.test(e.message)))'),
    false,
    'must not swallow non-aborted provider errors matching /abort/i'
  );
});

test('4. will-quit cleans up stealthKeyboard, streaming STT, flush loop, and windowDrag; app:quit registered once', () => {
  const quitIdx = MAIN_SRC.indexOf("app.on('will-quit'");
  const quitEnd = MAIN_SRC.indexOf("app.on('window-all-closed'", quitIdx);
  const quitBody = MAIN_SRC.slice(quitIdx, quitEnd);

  assert.match(quitBody, /stealthKeyboard\.stop\(\)/, 'will-quit must stop Windows stealth keyboard hook');
  assert.match(quitBody, /stopStreamingSTT\(\)/, 'will-quit must disconnect streaming STT sockets');
  assert.match(quitBody, /stopFlushLoop\(\)/, 'will-quit must clear batch STT flush timer');
  assert.match(quitBody, /stopWindowDrag\(\)/, 'will-quit must clear window drag timer');

  const appQuitMatches = MAIN_SRC.match(/ipcMain\.on\('app:quit'/g) || [];
  assert.equal(appQuitMatches.length, 1, 'app:quit IPC listener must be registered exactly once');
});
