'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER_SRC = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('1. thinking-header click listener captures card reference instead of nullable thinkingEl', () => {
  const startIdx = RENDERER_SRC.indexOf("cue.on('llm:start'");
  assert.ok(startIdx > -1);
  const endIdx = RENDERER_SRC.indexOf("cue.on('llm:thought'", startIdx);
  const block = RENDERER_SRC.slice(startIdx, endIdx);

  const clickMatch = block.match(/headerEl\.addEventListener\('click',\s*\(\)\s*=>\s*\{([\s\S]*?)\}\);/);
  assert.ok(clickMatch, 'thinking-header click listener must exist in llm:start');
  assert.equal(
    /\bthinkingEl\.classList\.toggle/.test(clickMatch[1]),
    false,
    'click listener must not reference mutable module-level thinkingEl (which becomes null on llm:done)'
  );
  assert.match(clickMatch[1], /\.classList\.toggle\('expanded'\)/);
});

test('2. finalizeAi prefers aiEl.dataset.raw over stale streamedText so mid-stream llm:error messages are shown', () => {
  const fnMatch = RENDERER_SRC.match(/function finalizeAi\(\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'finalizeAi must exist in renderer.js');

  // Execute finalizeAi in a minimal VM with a non-empty stale streamedText
  // and a fresh error aiEl whose dataset.raw holds the error message.
  const sandbox = {
    streamedText: 'Partial answer before crash',
    aiEl: { dataset: { raw: 'Vertex AI error (500): internal failure' }, innerHTML: '' },
    caretEl: {},
    renderMarkdown: (s) => s
  };
  vm.createContext(sandbox);
  vm.runInContext(`${fnMatch[0]}\nfinalizeAi();`, sandbox);

  assert.equal(sandbox.aiEl, null);
  // Capture what was rendered into the element before aiEl was nulled
  const rendered = [];
  const sandbox2 = {
    streamedText: 'Partial answer before crash',
    aiEl: { dataset: { raw: 'Vertex AI error (500): internal failure' }, innerHTML: '' },
    caretEl: {},
    renderMarkdown: (s) => { rendered.push(s); return s; }
  };
  vm.createContext(sandbox2);
  vm.runInContext(`${fnMatch[0]}\nfinalizeAi();`, sandbox2);
  assert.equal(rendered[0], 'Vertex AI error (500): internal failure');
});

test('3. status IPC handler does not mark STT as error on non-transcription Off messages like Smart mode: Off', () => {
  const startIdx = RENDERER_SRC.indexOf("cue.on('status'");
  assert.ok(startIdx > -1);
  const blockMatch = RENDERER_SRC.slice(startIdx).match(/cue\.on\('status',\s*(\(\{[\s\S]*?\r?\n  \})\);/);
  assert.ok(blockMatch, 'status handler callback must be parseable');
  const cbMatch = blockMatch;

  const states = [];
  const sandbox = {
    cue: { log: () => {} },
    showStatus: () => {},
    sttState: 'connected',
    setSttState: (s) => states.push(s)
  };
  vm.createContext(sandbox);
  const handler = vm.runInContext(cbMatch[1], sandbox);

  handler({ message: 'Smart mode: Off' });
  handler({ message: 'Auto-answer: Off' });
  handler({ message: 'Screen capture failed.' });
  assert.deepEqual(states, [], 'unrelated status messages containing "off" must not flip STT state to error');

  handler({ message: 'Transcription error (openai): 401 unauthorized' });
  assert.deepEqual(states, ['error'], 'transcription error status messages must still flip STT state to error');
});

test('4. closeSettings only re-enables click-through when the settings modal actually closed', () => {
  const match = RENDERER_SRC.match(/async function closeSettings\(\) \{([\s\S]*?)\n  \}/);
  assert.ok(match, 'closeSettings must exist in renderer.js');
  const body = match[1];
  assert.match(
    body,
    /scrim\.classList\.contains\('hidden'\)\s*&&\s*cue\s*&&\s*cue\.enableSafeClickThrough/,
    'closeSettings must not enable click-through when saveSettings failed and the modal stayed open'
  );
});

test('5. statusText reports Deepgram and Gemini in automatic STT mode', () => {
  const fnMatch = RENDERER_SRC.match(/function statusText\(\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'statusText must exist in renderer.js');

  const runStatus = (settings) => {
    const sandbox = { settings, publikState: null };
    vm.createContext(sandbox);
    vm.runInContext(`${fnMatch[0]}\nglobalThis.statusText = statusText;`, sandbox);
    return sandbox.statusText();
  };

  assert.match(
    runStatus({ provider: 'anthropic', sttProvider: 'auto', apiKeys: { anthropic: 'k', deepgram: 'dg' } }),
    /STT:\s*Deepgram/
  );
  assert.match(
    runStatus({ provider: 'gemini', sttProvider: 'auto', apiKeys: { gemini: 'gm' } }),
    /STT:\s*Gemini/
  );
  assert.match(
    runStatus({ provider: 'openai', sttProvider: 'auto', apiKeys: { openai: 'oa' } }),
    /STT:\s*OpenAI Realtime/
  );
});
