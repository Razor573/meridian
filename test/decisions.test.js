'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  GEMINI_DECISION_MODEL,
  GEMINI_DECISIONS_URL,
  DEFAULT_DECISION_TIMEOUT_MS,
  INTERVIEW_CATEGORIES,
  resolveDecisionConfig,
  callGeminiDecisions,
  evaluateDecision,
  judgeAutoAnswerWithDecision,
  precheckClaimsWithDecision,
  resolveFollowUpWithDecision,
  detectCategoryWithDecision
} = require('../src/decisions');

const {
  parseJudgeVerdict,
  createSimpleAutoAnswer
} = require('../src/auto-answer');

const { verifyClaims } = require('../src/claim-verifier');
const { resolveFollowUp, resolveFollowUpAsync } = require('../src/followup-resolver');
const { detectCategory, detectCategoryAsync } = require('../src/interview-context');

function makeJsonResponse(body, status = 200) {
  return {
    status,
    ok: status === 200,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body;
    }
  };
}

const GEMINI_SETTINGS = {
  provider: 'gemini',
  apiKeys: { gemini: 'test-gemini-key' }
};

test('resolveDecisionConfig routes all providers through Gemini Decision 1 when a Gemini API key is saved', () => {
  assert.equal(DEFAULT_DECISION_TIMEOUT_MS, 1200);

  const supported = resolveDecisionConfig(GEMINI_SETTINGS);
  assert.deepEqual(supported, {
    supported: true,
    provider: 'gemini',
    model: GEMINI_DECISION_MODEL,
    apiKey: 'test-gemini-key'
  });

  for (const provider of ['gemini', 'vertex', 'antigravity', 'codex', 'openai', 'anthropic', 'azure']) {
    const res = resolveDecisionConfig({
      provider,
      apiKeys: { [provider]: 'some-key', gemini: 'test-gemini-key' }
    });
    assert.deepEqual(res, {
      supported: true,
      provider: 'gemini',
      model: 'gemini-decision-1',
      apiKey: 'test-gemini-key'
    });
  }

  for (const provider of ['gemini', 'vertex', 'antigravity', 'codex']) {
    const custom = resolveDecisionConfig({
      provider,
      apiKeys: { gemini: '  key-123  ' },
      models: { gemini: { decision: 'gemini-decision-1-exp' } }
    });
    assert.deepEqual(custom, {
      supported: true,
      provider: 'gemini',
      model: 'gemini-decision-1-exp',
      apiKey: 'key-123'
    });
  }

  for (const provider of ['gemini', 'vertex', 'antigravity', 'codex', 'openai', 'anthropic', 'azure']) {
    const missingKey = resolveDecisionConfig({
      provider,
      apiKeys: { [provider]: 'some-key', gemini: '   ' }
    });
    assert.deepEqual(missingKey, {
      supported: false,
      provider,
      fallback: 'fast'
    });

    const absentKey = resolveDecisionConfig({ provider });
    assert.deepEqual(absentKey, {
      supported: false,
      provider,
      fallback: 'fast'
    });
  }
});

test('callGeminiDecisions sends exact v1beta request shape and parses noul, choice, score', async () => {
  let capturedUrl = null;
  let capturedInit = null;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return makeJsonResponse({
      answers: {
        is_ask: { type: 'noul', noul: 0.94, confidence: 0.91 },
        category: {
          choice: 'technical',
          probabilities: { technical: 0.88, behavioral: 0.08, general: 0.04 },
          confidence: 0.88
        },
        clarity: {
          score: 2,
          probabilities: [0.05, 0.15, 0.8],
          confidence: 0.8
        }
      },
      usage: { total_tokens: 142, total_output_tokens: 0 }
    });
  };

  const questions = {
    is_ask: { type: 'noul', instructions: 'Is this a question?' },
    category: {
      type: 'choice',
      instructions: 'Pick category',
      criteria: { technical: 'Technical question', behavioral: 'Behavioral', general: 'General' }
    },
    clarity: {
      type: 'score',
      instructions: 'Score clarity',
      criteria: ['Unclear', 'Moderate', 'Clear']
    }
  };

  const result = await callGeminiDecisions({
    apiKey: 'gm-key-abc',
    input: 'How would you design a rate limiter?',
    questions,
    fetchImpl: mockFetch
  });

  assert.equal(capturedUrl, GEMINI_DECISIONS_URL);
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.headers['x-goog-api-key'], 'gm-key-abc');
  assert.equal(capturedInit.headers['Content-Type'], 'application/json');

  const body = JSON.parse(capturedInit.body);
  assert.equal(body.model, 'gemini-decision-1');
  assert.equal(body.input, 'How would you design a rate limiter?');
  assert.deepEqual(body.questions, questions);

  assert.equal(result.model, 'gemini-decision-1');
  assert.equal(result.answers.is_ask.noul, 0.94);
  assert.equal(result.answers.category.choice, 'technical');
  assert.equal(result.answers.clarity.score, 2);
  assert.deepEqual(result.usage, { total_tokens: 142, total_output_tokens: 0 });
});

test('callGeminiDecisions throws cleanly on non-200, invalid JSON, missing answers, and timeout', async () => {
  await assert.rejects(
    () => callGeminiDecisions({
      apiKey: 'k',
      input: 'hello',
      questions: { q: { type: 'noul', instructions: 'test' } },
      fetchImpl: async () => makeJsonResponse('Not found', 404)
    }),
    /HTTP 404/
  );

  await assert.rejects(
    () => callGeminiDecisions({
      apiKey: 'k',
      input: 'hello',
      questions: { q: { type: 'noul', instructions: 'test' } },
      fetchImpl: async () => makeJsonResponse('not-json', 200)
    }),
    /invalid JSON/i
  );

  await assert.rejects(
    () => callGeminiDecisions({
      apiKey: 'k',
      input: 'hello',
      questions: { q: { type: 'noul', instructions: 'test' } },
      fetchImpl: async () => makeJsonResponse({ usage: {} }, 200)
    }),
    /missing answers/i
  );

  await assert.rejects(
    () => callGeminiDecisions({
      apiKey: 'k',
      input: 'hello',
      questions: { q: { type: 'noul', instructions: 'test' } },
      timeoutMs: 40,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('Aborted')));
      })
    }),
    /timed out after 40ms/i
  );

  const crossProvider = await evaluateDecision({
    settings: { provider: 'vertex', apiKeys: { gemini: 'k' } },
    input: 'hello',
    questions: { q: { type: 'noul', instructions: 'test' } },
    fetchImpl: async () => makeJsonResponse({
      answers: { q: { type: 'noul', noul: 0.9, confidence: 0.9 } }
    })
  });
  assert.equal(crossProvider.model, 'gemini-decision-1');
  assert.equal(crossProvider.answers.q.noul, 0.9);

  const unsupported = await evaluateDecision({
    settings: { provider: 'vertex', apiKeys: { vertex: 'sa-json' } },
    input: 'hello',
    questions: { q: { type: 'noul', instructions: 'test' } }
  });
  assert.equal(unsupported, null);
});

test('callGeminiDecisions enforces 1200ms default timeout cap and call sites fall back cleanly', async () => {
  const stalledFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('Aborted')));
  });

  const start = Date.now();
  await assert.rejects(
    () => callGeminiDecisions({
      apiKey: 'k',
      input: 'hello',
      questions: { q: { type: 'noul', instructions: 'test' } },
      timeoutMs: 5000,
      fetchImpl: stalledFetch
    }),
    /timed out after 1200ms/i
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 1000 && elapsed < 2500, `expected ~1200ms timeout, got ${elapsed}ms`);

  const technicalTranscript = [
    { channel: 'them', text: 'How would you design a distributed rate limiter?' }
  ];
  const fallbackCategory = await detectCategoryAsync(technicalTranscript, {
    settings: { provider: 'vertex', apiKeys: { gemini: 'k' } },
    fetchImpl: stalledFetch
  });
  assert.equal(fallbackCategory, 'technical');
});

test('Call site 1 (Auto Answer): uses decision slot and falls back to fast model on error', async () => {
  const candidate = 'How would you partition an order book service across regions?';

  const decisionVerdict = await judgeAutoAnswerWithDecision({
    req: {
      candidateText: candidate,
      recentTurns: [{ channel: 'them', text: 'Let us move to system design.' }],
      lastAnsweredText: null,
      isLagging: false
    },
    settings: GEMINI_SETTINGS,
    fetchImpl: async () => makeJsonResponse({
      answers: {
        is_ask: { type: 'noul', noul: 0.93, confidence: 0.92 },
        complete: { type: 'noul', noul: 0.96, confidence: 0.95 },
        action: { choice: 'answer', probabilities: { answer: 0.92, offer: 0.06, silent: 0.02 }, confidence: 0.92 },
        act: { choice: 'question', probabilities: { question: 0.9, task: 0.08, incomplete: 0.01, other: 0.01 }, confidence: 0.9 }
      }
    })
  });

  assert.equal(decisionVerdict.source, 'decision');
  assert.equal(decisionVerdict.is_ask, true);
  assert.equal(decisionVerdict.complete, true);
  assert.equal(decisionVerdict.action, 'answer');
  assert.equal(decisionVerdict.act, 'question');
  assert.ok(decisionVerdict.answerability >= 0.88);

  const parsed = parseJudgeVerdict(decisionVerdict, candidate);
  assert.equal(parsed.isAsk, true);
  assert.equal(parsed.action, 'answer');
  assert.equal(parsed.questionText, candidate);

  let fastFallbackCalls = 0;
  let dispatched = [];

  const engine = createSimpleAutoAnswer({
    enabled: true,
    capturing: true,
    stabilityMs: 20,
    earlyJudgeMs: 10,
    judgeCandidate: async (req, signal) => {
      if (resolveDecisionConfig(GEMINI_SETTINGS).supported) {
        try {
          const v = await judgeAutoAnswerWithDecision({
            req,
            settings: GEMINI_SETTINGS,
            signal,
            fetchImpl: async () => makeJsonResponse('service unavailable', 503)
          });
          if (v) return v;
        } catch (_) {}
      }
      fastFallbackCalls++;
      return JSON.stringify({
        is_ask: true,
        directed_at_user: true,
        complete: true,
        act: 'question',
        action: 'answer',
        answerability: 0.95,
        question_text: req.candidateText
      });
    },
    onDispatch: (q) => dispatched.push(q)
  });

  engine.onThemFinal(candidate);
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(fastFallbackCalls, 1);
  assert.deepEqual(dispatched, [candidate]);
});

test('Call site 2 (Claim Verifier): decision precheck skips fastLLM when grounded and falls back on error', async () => {
  const profile = {
    resumeText: 'Senior Software Engineer at Stripe (2021-2024). Reduced API latency by 40% using Redis.',
    starStories: 'Led PostgreSQL migration for 10M users.'
  };
  const answerText = 'As a Senior Software Engineer at Stripe, I reduced API latency by 40% using Redis.';

  let fastLLMCalls = 0;
  const mockFastLLM = {
    async complete() {
      fastLLMCalls++;
      return JSON.stringify({
        ok: false,
        flaggedClaims: [{ claim: '99%', type: 'metric', reason: 'Not in resume' }],
        corrections: []
      });
    }
  };

  const groundedRes = await verifyClaims({
    answerText,
    profile,
    fastLLM: mockFastLLM,
    settings: GEMINI_SETTINGS,
    enabled: true,
    fetchImpl: async () => makeJsonResponse({
      answers: {
        needs_verification: { type: 'noul', noul: 0.08, confidence: 0.94 }
      }
    })
  });

  assert.equal(groundedRes.ok, true);
  assert.equal(groundedRes.source, 'decision');
  assert.equal(fastLLMCalls, 0);

  const flaggedAnswer = 'At Google, I improved throughput by 99% using Kafka.';
  const needsVerifyRes = await verifyClaims({
    answerText: flaggedAnswer,
    profile,
    fastLLM: mockFastLLM,
    settings: GEMINI_SETTINGS,
    enabled: true,
    fetchImpl: async () => makeJsonResponse({
      answers: {
        needs_verification: { type: 'noul', noul: 0.91, confidence: 0.9 }
      }
    })
  });

  assert.equal(fastLLMCalls, 1);
  assert.equal(needsVerifyRes.ok, false);
  assert.equal(needsVerifyRes.flaggedClaims.length, 1);

  const errorFallbackRes = await verifyClaims({
    answerText: flaggedAnswer,
    profile,
    fastLLM: mockFastLLM,
    settings: GEMINI_SETTINGS,
    enabled: true,
    fetchImpl: async () => { throw new Error('Network unreachable'); }
  });

  assert.equal(fastLLMCalls, 2);
  assert.equal(errorFallbackRes.ok, false);

  const crossProviderPrecheck = await precheckClaimsWithDecision({
    answerText,
    profile,
    settings: { provider: 'codex', apiKeys: { gemini: 'test-gemini-key' } },
    fetchImpl: async () => makeJsonResponse({
      answers: {
        needs_verification: { type: 'noul', noul: 0.12, confidence: 0.9 }
      }
    })
  });
  assert.equal(crossProviderPrecheck.needsVerification, false);

  const directPrecheck = await precheckClaimsWithDecision({
    answerText,
    profile,
    settings: { provider: 'codex', apiKeys: { gemini: '' } }
  });
  assert.equal(directPrecheck, null);
});

test('Call site 3 (Follow-up Resolver): uses decision slot for ambiguous follow-ups and falls back on error', async () => {
  const transcriptTurns = [
    { channel: 'them', text: 'How did you handle database migrations at Stripe?' },
    { channel: 'you', text: 'We used dual-write replication with shadow reads.' }
  ];
  const ambiguousQuestion = 'What tradeoffs did the team encounter during rollout in production?';

  const syncRes = resolveFollowUp(ambiguousQuestion, transcriptTurns);
  assert.equal(syncRes.modified, false);

  const decisionRes = await resolveFollowUpAsync(ambiguousQuestion, transcriptTurns, {
    settings: GEMINI_SETTINGS,
    fetchImpl: async () => makeJsonResponse({
      answers: {
        is_followup: { type: 'noul', noul: 0.89, confidence: 0.86 }
      }
    })
  });

  assert.equal(decisionRes.modified, true);
  assert.equal(decisionRes.source, 'decision');
  assert.match(decisionRes.resolved, /database migrations at Stripe/i);
  assert.equal(decisionRes.confidence, 0.89);

  const fallbackRes = await resolveFollowUpAsync(ambiguousQuestion, transcriptTurns, {
    settings: GEMINI_SETTINGS,
    fetchImpl: async () => makeJsonResponse('error', 500)
  });

  assert.equal(fallbackRes.modified, false);
  assert.equal(fallbackRes.resolved, ambiguousQuestion);

  const bareFallback = await resolveFollowUpAsync('Why did you do that?', transcriptTurns, {
    settings: GEMINI_SETTINGS,
    fetchImpl: async () => { throw new Error('should not even be called for bare follow-up'); }
  });
  assert.equal(bareFallback.modified, true);
  assert.match(bareFallback.resolved, /database migrations at Stripe/i);

  const crossProviderFollowUp = await resolveFollowUpWithDecision({
    question: ambiguousQuestion,
    transcriptTurns,
    settings: { provider: 'antigravity', apiKeys: { gemini: 'test-gemini-key' } },
    fetchImpl: async () => makeJsonResponse({
      answers: {
        is_followup: { type: 'noul', noul: 0.92, confidence: 0.9 }
      }
    })
  });
  assert.equal(crossProviderFollowUp.isFollowUp, true);

  const unsupported = await resolveFollowUpWithDecision({
    question: ambiguousQuestion,
    transcriptTurns,
    settings: { provider: 'antigravity', apiKeys: {} }
  });
  assert.equal(unsupported, null);
});

test('Call site 4 (Interview Category Detection): uses decision slot with exact categories and falls back on error', async () => {
  assert.deepEqual(INTERVIEW_CATEGORIES, [
    'behavioral',
    'motivation',
    'situational',
    'experience',
    'compensation',
    'technical',
    'general'
  ]);

  const subtleTranscript = [
    { channel: 'them', text: 'Suppose traffic spikes 20x overnight right before a major launch.' }
  ];
  assert.equal(detectCategory(subtleTranscript), 'general');

  const decisionCategory = await detectCategoryAsync(subtleTranscript, {
    settings: GEMINI_SETTINGS,
    fetchImpl: async () => makeJsonResponse({
      answers: {
        category: {
          choice: 'situational',
          probabilities: { situational: 0.84, technical: 0.12, general: 0.04 },
          confidence: 0.84
        }
      }
    })
  });
  assert.equal(decisionCategory, 'situational');

  const technicalTranscript = [
    { channel: 'them', text: 'How would you design a distributed rate limiter?' }
  ];
  const fallbackOnError = await detectCategoryAsync(technicalTranscript, {
    settings: GEMINI_SETTINGS,
    fetchImpl: async () => { throw new Error('Decisions API offline'); }
  });
  assert.equal(fallbackOnError, 'technical');

  const fallbackOnInvalidChoice = await detectCategoryAsync(technicalTranscript, {
    settings: GEMINI_SETTINGS,
    fetchImpl: async () => makeJsonResponse({
      answers: {
        category: { choice: 'nonexistent_category', confidence: 0.9 }
      }
    })
  });
  assert.equal(fallbackOnInvalidChoice, 'technical');

  const crossProviderCategory = await detectCategoryWithDecision({
    transcript: technicalTranscript,
    settings: { provider: 'vertex', apiKeys: { gemini: 'test-gemini-key' } },
    fetchImpl: async () => makeJsonResponse({
      answers: {
        category: { choice: 'technical', confidence: 0.95 }
      }
    })
  });
  assert.equal(crossProviderCategory.category, 'technical');

  const unsupported = await detectCategoryWithDecision({
    transcript: technicalTranscript,
    settings: { provider: 'vertex', apiKeys: { vertex: 'sa-json' } }
  });
  assert.equal(unsupported, null);
});
