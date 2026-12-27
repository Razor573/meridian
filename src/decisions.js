'use strict';

const GEMINI_DECISION_MODEL = 'gemini-decision-1';
const GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DEFAULT_DECISION_TIMEOUT_MS = 1200;

const INTERVIEW_CATEGORIES = [
  'behavioral',
  'motivation',
  'situational',
  'experience',
  'compensation',
  'technical',
  'general'
];

const AUTO_ANSWER_ACT_MAP = {
  question: 'question',
  task: 'coding_task',
  incomplete: 'incomplete',
  other: 'statement'
};

function clamp01(value, fallback = 0) {
  if (typeof value !== 'number' || Number.isNaN(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function clipText(text, maxChars) {
  const s = String(text || '').trim();
  if (!maxChars || s.length <= maxChars) return s;
  return s.slice(0, maxChars).trimEnd() + '…';
}

function clipTail(text, maxChars) {
  const s = String(text || '').trim();
  if (!maxChars || s.length <= maxChars) return s;
  return '…' + s.slice(s.length - maxChars);
}

function resolveDecisionConfig(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const provider = s.provider || 'openai';
  const apiKey = s.apiKeys && typeof s.apiKeys.gemini === 'string'
    ? s.apiKeys.gemini.trim()
    : '';

  if (apiKey) {
    const customModel = s.models && s.models.gemini && typeof s.models.gemini.decision === 'string'
      ? s.models.gemini.decision.trim()
      : '';
    return {
      supported: true,
      provider: 'gemini',
      model: customModel || GEMINI_DECISION_MODEL,
      apiKey
    };
  }

  return {
    supported: false,
    provider,
    fallback: 'fast'
  };
}

async function callGeminiDecisions({
  apiKey,
  model = GEMINI_DECISION_MODEL,
  input,
  questions,
  signal,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  fetchImpl = fetch
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('Gemini Decisions API requires a Gemini API key');
  }
  if (!questions || typeof questions !== 'object' || Object.keys(questions).length === 0) {
    throw new Error('Gemini Decisions API requires at least one question');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch implementation is unavailable');
  }

  const effectiveTimeoutMs = typeof timeoutMs === 'number' && timeoutMs > 0
    ? Math.min(timeoutMs, DEFAULT_DECISION_TIMEOUT_MS)
    : DEFAULT_DECISION_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);

  try {
    const response = await fetchImpl(GEMINI_DECISIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key
      },
      body: JSON.stringify({
        model: model || GEMINI_DECISION_MODEL,
        input: String(input || ''),
        questions
      }),
      signal: controller.signal
    });

    if (!response || response.status !== 200) {
      const status = response ? response.status : 'unknown';
      let detail = '';
      try {
        detail = response && typeof response.text === 'function' ? await response.text() : '';
      } catch (_) {}
      const suffix = detail ? `: ${clipText(detail, 240)}` : '';
      throw new Error(`Gemini Decisions API HTTP ${status}${suffix}`);
    }

    let data;
    try {
      if (typeof response.text === 'function') {
        const raw = await response.text();
        data = JSON.parse(raw);
      } else if (typeof response.json === 'function') {
        data = await response.json();
      } else {
        throw new Error('Unsupported response body');
      }
    } catch (_) {
      throw new Error('Gemini Decisions API returned invalid JSON');
    }

    if (!data || typeof data !== 'object' || !data.answers || typeof data.answers !== 'object') {
      throw new Error('Gemini Decisions API response missing answers');
    }

    return {
      answers: data.answers,
      usage: data.usage || null,
      model: model || GEMINI_DECISION_MODEL
    };
  } catch (err) {
    if (timedOut) {
      throw new Error(`Gemini Decisions API timed out after ${effectiveTimeoutMs}ms`);
    }
    throw err;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function evaluateDecision({
  settings,
  input,
  questions,
  signal,
  timeoutMs,
  fetchImpl
} = {}) {
  const cfg = resolveDecisionConfig(settings);
  if (!cfg.supported) return null;
  return callGeminiDecisions({
    apiKey: cfg.apiKey,
    model: cfg.model,
    input,
    questions,
    signal,
    timeoutMs,
    fetchImpl
  });
}

function formatTurnsForDecision(turns, maxTurns = 8, maxPerTurn = 320) {
  if (!Array.isArray(turns) || turns.length === 0) return '(none)';
  return turns
    .slice(-maxTurns)
    .map((t) => {
      const ch = t && (t.channel || t.role || t.speaker);
      const label = (ch === 'you' || ch === 'user' || ch === 'candidate') ? 'USER' : 'OTHERS';
      const text = clipTail(t && (t.text || t.content) || '', maxPerTurn);
      return `${label}: ${text}`;
    })
    .join('\n');
}

async function judgeAutoAnswerWithDecision({
  req = {},
  settings,
  signal,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  fetchImpl
} = {}) {
  const cfg = resolveDecisionConfig(settings);
  if (!cfg.supported) return null;

  const candidateText = typeof req === 'string'
    ? req
    : String(req.candidateText ?? req.candidate ?? '').trim();
  if (!candidateText) return null;

  const recentTurns = Array.isArray(req.recentTurns) ? req.recentTurns : [];
  const lastAnsweredText = req.lastAnsweredText ? clipTail(req.lastAnsweredText, 250) : '';
  const isLagging = Boolean(req.isLagging || req.transcriptLagging);

  const lines = [
    `Recent transcript:\n${formatTurnsForDecision(recentTurns, 8, 320)}`,
    `Latest speech from OTHERS:\n${clipTail(candidateText, 1000)}`
  ];
  if (lastAnsweredText) {
    lines.push(`Already answered moments ago (do not re-answer restatements): ${lastAnsweredText}`);
  }
  if (isLagging) {
    lines.push('Note: transcription froze briefly so the final word may be clipped; do not mark incomplete if the ask is already clear.');
  }

  const res = await evaluateDecision({
    settings,
    input: lines.join('\n\n'),
    questions: {
      is_ask: {
        type: 'noul',
        instructions: 'Does the latest speech contain a real question or task directed at the user that expects an answer now (excluding small talk, mic/screen logistics, rhetorical self-answered questions, user self-talk, deferrals, and restatements of an already answered question)?'
      },
      complete: {
        type: 'noul',
        instructions: 'Is the latest speech finished enough to answer right now rather than cut off mid-sentence or announcing a multi-part spec not yet delivered?'
      },
      action: {
        type: 'choice',
        instructions: 'Choose what the live assistant should do right now.',
        criteria: {
          answer: 'Clear question or task directed at the user that should be drafted immediately',
          offer: 'Plausible ask directed at the user with moderate certainty that should be offered as a suggestion',
          silent: 'Not an ask, not directed at the user, incomplete, logistics, or already answered'
        }
      },
      act: {
        type: 'choice',
        instructions: 'Classify the dialogue act of the latest speech.',
        criteria: {
          question: 'A direct interview or follow-up question for the user',
          task: 'A coding challenge, behavioral prompt, system design prompt, or directive to produce something',
          incomplete: 'An unfinished or cut-off utterance',
          other: 'Statement, narration, small talk, logistics, rhetorical check-in, or not directed at the user'
        }
      }
    },
    signal,
    timeoutMs,
    fetchImpl
  });

  if (!res || !res.answers) return null;

  const isAskAns = res.answers.is_ask || {};
  const completeAns = res.answers.complete || {};
  const actionAns = res.answers.action || {};
  const actAns = res.answers.act || {};

  const isAskProb = clamp01(isAskAns.noul, 0);
  const completeProb = clamp01(completeAns.noul, 1);
  const rawAction = typeof actionAns.choice === 'string' ? actionAns.choice.trim().toLowerCase() : '';
  const rawAct = typeof actAns.choice === 'string' ? actAns.choice.trim().toLowerCase() : '';

  const complete = rawAct === 'incomplete' ? false : completeProb >= 0.5;
  const is_ask = isAskProb >= 0.5 && rawAct !== 'other';

  let action;
  if (!complete || !is_ask || rawAction === 'silent') {
    action = 'silent';
  } else if (rawAction === 'answer' || rawAction === 'offer') {
    action = rawAction;
  } else {
    action = isAskProb >= 0.88 ? 'answer' : (isAskProb >= 0.65 ? 'offer' : 'silent');
  }

  const actionAnswerProb = actionAns.probabilities && typeof actionAns.probabilities.answer === 'number'
    ? clamp01(actionAns.probabilities.answer, 0)
    : 0;
  const actionOfferProb = actionAns.probabilities && typeof actionAns.probabilities.offer === 'number'
    ? clamp01(actionAns.probabilities.offer, 0)
    : 0;

  let answerability;
  if (action === 'silent') {
    answerability = Math.min(isAskProb, 0.2);
  } else if (action === 'offer') {
    answerability = Math.min(0.87, Math.max(isAskProb, actionOfferProb));
  } else {
    answerability = Math.max(isAskProb, actionAnswerProb);
  }

  const mappedAct = AUTO_ANSWER_ACT_MAP[rawAct] || (!complete ? 'incomplete' : (is_ask ? 'question' : 'statement'));

  return {
    is_ask,
    directed_at_user: is_ask && action !== 'silent',
    complete,
    act: mappedAct,
    action,
    answerability,
    question_text: (is_ask && complete && action !== 'silent') ? candidateText : null,
    source: 'decision'
  };
}

async function precheckClaimsWithDecision({
  answerText = '',
  profile = {},
  settings,
  signal,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  fetchImpl
} = {}) {
  const cfg = resolveDecisionConfig(settings);
  if (!cfg.supported) return null;

  const resumeText = clipText(profile && profile.resumeText, 2400) || '(No resume text provided)';
  const starStories = clipText(profile && profile.starStories, 1600) || '(No STAR stories provided)';
  const answer = clipText(answerText, 2000);

  const input = [
    `Candidate Resume:\n${resumeText}`,
    `Candidate STAR Stories:\n${starStories}`,
    `Candidate Answer:\n${answer}`
  ].join('\n\n');

  const res = await evaluateDecision({
    settings,
    input,
    questions: {
      needs_verification: {
        type: 'noul',
        instructions: 'Does the candidate answer make any concrete factual, employer, role, date, technology, or metric claims that are NOT obviously grounded in the provided candidate resume or STAR stories?'
      }
    },
    signal,
    timeoutMs,
    fetchImpl
  });

  if (!res || !res.answers || !res.answers.needs_verification) return null;

  const ans = res.answers.needs_verification;
  const probability = clamp01(ans.noul, 1);
  const confidence = clamp01(ans.confidence, 0);
  const lowConfidence = typeof ans.confidence === 'number' && confidence < 0.5;
  const needsVerification = probability >= 0.5 || lowConfidence;

  return {
    needsVerification,
    probability,
    confidence
  };
}

async function resolveFollowUpWithDecision({
  question = '',
  transcriptTurns = [],
  settings,
  signal,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  fetchImpl
} = {}) {
  const cfg = resolveDecisionConfig(settings);
  if (!cfg.supported) return null;

  const q = String(question || '').trim();
  if (!q || !Array.isArray(transcriptTurns) || transcriptTurns.length === 0) return null;

  const input = [
    `Recent transcript:\n${formatTurnsForDecision(transcriptTurns, 6, 300)}`,
    `Current question:\n${clipText(q, 500)}`
  ].join('\n\n');

  const res = await evaluateDecision({
    settings,
    input,
    questions: {
      is_followup: {
        type: 'noul',
        instructions: 'Is the current question a follow-up referencing a prior turn in the transcript that relies on that prior turn for its subject or context?'
      }
    },
    signal,
    timeoutMs,
    fetchImpl
  });

  if (!res || !res.answers || !res.answers.is_followup) return null;

  const ans = res.answers.is_followup;
  const probability = clamp01(ans.noul, 0);
  const confidence = clamp01(ans.confidence, 0);

  return {
    isFollowUp: probability >= 0.5,
    probability,
    confidence
  };
}

async function detectCategoryWithDecision({
  transcript = [],
  settings,
  signal,
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  fetchImpl
} = {}) {
  const cfg = resolveDecisionConfig(settings);
  if (!cfg.supported) return null;
  if (!Array.isArray(transcript) || transcript.length === 0) return null;

  const recentThem = transcript
    .filter((t) => t && t.channel === 'them' && t.text)
    .slice(-5)
    .map((t) => String(t.text).trim())
    .filter(Boolean)
    .join('\n');

  if (!recentThem) return null;

  const res = await evaluateDecision({
    settings,
    input: clipTail(recentThem, 1200),
    questions: {
      category: {
        type: 'choice',
        instructions: 'Classify the interviewer speech into the single best interview question category.',
        criteria: {
          behavioral: 'Past behavior, STAR stories, challenges, conflict, leadership, mistakes, or teamwork examples',
          motivation: 'Why this company or role, career goals, why leaving, or what motivates the candidate',
          situational: 'Hypothetical scenarios, what would you do if, prioritizing, or handling an outage',
          experience: 'Walk through resume, background, previous roles, day-to-day work, or projects built',
          compensation: 'Salary expectations, start date, notice period, other offers, or candidate questions for the interviewer',
          technical: 'System design, coding, algorithms, architecture, tradeoffs, databases, or technical concepts',
          general: 'General interview conversation or anything not clearly fitting the other categories'
        }
      }
    },
    signal,
    timeoutMs,
    fetchImpl
  });

  if (!res || !res.answers || !res.answers.category) return null;

  const ans = res.answers.category;
  const choice = typeof ans.choice === 'string' ? ans.choice.trim().toLowerCase() : '';
  if (!INTERVIEW_CATEGORIES.includes(choice)) return null;

  return {
    category: choice,
    confidence: clamp01(ans.confidence, 0),
    probabilities: ans.probabilities || null
  };
}

module.exports = {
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
};
