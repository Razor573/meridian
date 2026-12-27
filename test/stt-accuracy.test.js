const test = require('node:test');
const assert = require('node:assert');
const {
  looksLikeHallucination,
  buildVocabPrompt,
  extractBiasingTerms,
  isDedicatedTranscribeModel,
  transcribeGemini
} = require('../src/stt');
const { DeepgramStreamingSTT, GeminiLiveSTT } = require('../src/stt-streaming');

test('looksLikeHallucination drops Whisper silence artifacts', () => {
  ['', '   ', 'Thank you for watching.', 'thanks for watching', 'Bye-bye!', '👍👍'].forEach((s) => {
    assert.equal(looksLikeHallucination(s), true, JSON.stringify(s));
  });
});

test('looksLikeHallucination keeps real speech', () => {
  ['Tell me about your experience with Kubernetes.', 'You know, I led the migration.'].forEach((s) => {
    assert.equal(looksLikeHallucination(s), false, JSON.stringify(s));
  });
});

test('buildVocabPrompt seeds base vocab and resume proper nouns, capped', () => {
  const p = buildVocabPrompt({ resumeText: 'Optum EKS Terraform', jobDescription: 'AWS SRE' });
  assert.ok(p.includes('Kubernetes'));
  assert.ok(p.includes('Optum'));
  assert.ok(p.length <= 850);
  assert.ok(buildVocabPrompt(undefined).length > 0);
  assert.ok(buildVocabPrompt({ resumeText: 'Xyzzy '.repeat(4000) }).length <= 850);
});

test('Deepgram accumulates is_final segments into one turn at speech_final', () => {
  const finals = [];
  const d = new DeepgramStreamingSTT('k', { onTranscript: (t) => finals.push(t) });
  d._handleMessage({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'Tell me about' }] } });
  d._handleMessage({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'your experience' }] } });
  d._handleMessage({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'with Kubernetes.' }] } });
  assert.deepEqual(finals, ['Tell me about your experience with Kubernetes.']);
});

test('Deepgram flushes pending segments on UtteranceEnd when speech_final never arrives', () => {
  const finals = [];
  const d = new DeepgramStreamingSTT('k', { onTranscript: (t) => finals.push(t) });
  d._handleMessage({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'hello there' }] } });
  d._handleMessage({ type: 'UtteranceEnd' });
  assert.deepEqual(finals, ['hello there']);
  d._handleMessage({ type: 'UtteranceEnd' });
  assert.deepEqual(finals, ['hello there'], 'no duplicate emit on a second UtteranceEnd');
});

test('Deepgram drops hallucinated finals', () => {
  const finals = [];
  const d = new DeepgramStreamingSTT('k', { onTranscript: (t) => finals.push(t) });
  d._handleMessage({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'Thank you.' }] } });
  assert.deepEqual(finals, []);
});

test('isDedicatedTranscribeModel recognizes Transcribe 1 and 3.5 transcribe models only', () => {
  for (const id of ['gemini-transcribe-1', 'gemini-transcribe-live-1', 'gemini-3.5-transcribe', 'gemini-3.5-transcribe-live']) {
    assert.equal(isDedicatedTranscribeModel(id), true, id);
  }
  for (const id of ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen', '']) {
    assert.equal(isDedicatedTranscribeModel(id), false, id);
  }
});

test('extractBiasingTerms prioritizes sttDictionary, extracts resume/JD terms, deduplicates, and caps at 1000', () => {
  const extracted = extractBiasingTerms({
    sttDictionary: ['CueApp', 'gRPC', 'cueapp'],
    resumeText: 'Built Kubernetes clusters with Optum, Node.js, C++, and S3 using gRPC.',
    jobDescription: 'Seeking Snowflake, Datadog, CI/CD, and EKS expertise.'
  });
  assert.equal(extracted[0], 'CueApp');
  assert.equal(extracted[1], 'gRPC');
  assert.ok(extracted.includes('Kubernetes'));
  assert.ok(extracted.includes('Optum'));
  assert.ok(extracted.includes('Node.js'));
  assert.ok(extracted.includes('C++'));
  assert.ok(extracted.includes('S3'));
  assert.ok(extracted.includes('Snowflake'));
  assert.ok(extracted.includes('Datadog'));
  assert.ok(extracted.includes('CI/CD'));
  assert.ok(extracted.includes('EKS'));
  assert.equal(extracted.filter((t) => t.toLowerCase() === 'grpc').length, 1);

  const hugeResume = Array.from({ length: 1400 }, (_, i) => `CustomTerm${i + 1}`).join(' ');
  const capped = extractBiasingTerms({ resumeText: hugeResume });
  assert.equal(capped.length, 1000);
  assert.equal(capped[0], 'CustomTerm1');
  assert.equal(capped[999], 'CustomTerm1000');
});

test('transcribeGemini with gemini-transcribe-1 sends custom biasing terms from resumeText and jobDescription', async () => {
  const calls = [];
  const fakeClient = {
    models: {
      async generateContent(req) {
        calls.push(req);
        return {
          candidates: [{ content: { parts: [{ audioTranscription: { text: 'We migrated Optum workloads to Snowflake.' } }] } }]
        };
      }
    }
  };

  const text = await transcribeGemini('key', Buffer.from('RIFF'), 'gemini-transcribe-1', undefined, {
    client: fakeClient,
    now: 2e12,
    settings: {
      sttDictionary: ['CueApp'],
      resumeText: 'Architected Optum services on Kubernetes and gRPC.',
      jobDescription: 'Experience with Snowflake and Datadog required.'
    }
  });

  assert.equal(text, 'We migrated Optum workloads to Snowflake.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'gemini-transcribe-1');
  assert.deepEqual(calls[0].contents[0].parts.map((p) => Object.keys(p)[0]), ['inlineData']);
  const vocab = calls[0].config && calls[0].config.audioTranscriptionConfig && calls[0].config.audioTranscriptionConfig.customVocabulary;
  assert.ok(Array.isArray(vocab));
  assert.equal(vocab[0], 'CueApp');
  assert.ok(vocab.includes('Optum'));
  assert.ok(vocab.includes('Kubernetes'));
  assert.ok(vocab.includes('gRPC'));
  assert.ok(vocab.includes('Snowflake'));
  assert.ok(vocab.includes('Datadog'));
});

test('GeminiLiveSTT with gemini-transcribe-live-1 includes custom biasing terms from resumeText and jobDescription in setup', async () => {
  const connects = [];
  const fakeClient = {
    live: {
      connect(params) {
        connects.push(params);
        return Promise.resolve({
          sendRealtimeInput() {},
          close() {}
        });
      }
    }
  };

  const stt = new GeminiLiveSTT('key', {
    model: 'gemini-transcribe-live-1',
    createClient: () => fakeClient,
    terms: ['CueApp'],
    resumeText: 'Led Optum migration to Kubernetes and PostgreSQL.',
    jobDescription: 'Strong Snowflake and Datadog observability skills.'
  });

  await stt.connect();
  assert.equal(connects.length, 1);
  assert.equal(connects[0].model, 'gemini-transcribe-live-1');
  const vocab = connects[0].config.inputAudioTranscription.customVocabulary;
  assert.equal(vocab[0], 'CueApp');
  assert.ok(vocab.includes('Optum'));
  assert.ok(vocab.includes('Kubernetes'));
  assert.ok(vocab.includes('PostgreSQL'));
  assert.ok(vocab.includes('Snowflake'));
  assert.ok(vocab.includes('Datadog'));
  stt.disconnect();
});
