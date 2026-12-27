const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const {
  extractCompanyFromJD,
  resolveResearchProvider,
  parseGroundingMetadata,
  extractNotesForCompany,
  buildDossierPrompt,
  parseDossierSections,
  generateCompanyDossier,
  formatDossierForPrompt
} = require('../src/company-dossier');
const { clearVertexTokenCache } = require('../src/vertex-ai');
const { buildInterviewContext } = require('../src/interview-context');

test('extractCompanyFromJD - extracts single company from common patterns', () => {
  const stripeJD = 'About Stripe\nStripe builds economic infrastructure for the internet.';
  const resStripe = extractCompanyFromJD(stripeJD);
  assert.strictEqual(resStripe.company, 'Stripe');
  assert.strictEqual(resStripe.ambiguous, false);
  assert.deepStrictEqual(resStripe.candidates, ['Stripe']);

  const figmaJD = 'Join Figma to help build the future of design and creativity.';
  const resFigma = extractCompanyFromJD(figmaJD);
  assert.strictEqual(resFigma.company, 'Figma');
  assert.strictEqual(resFigma.ambiguous, false);

  const labeledJD = 'Job Posting\nCompany: Acme Corp\nRole: Principal Systems Engineer';
  const resLabeled = extractCompanyFromJD(labeledJD);
  assert.strictEqual(resLabeled.company, 'Acme Corp');
  assert.strictEqual(resLabeled.ambiguous, false);

  const seekingJD = 'Vercel is looking for a Senior Developer Relations Engineer.';
  const resSeeking = extractCompanyFromJD(seekingJD);
  assert.strictEqual(resSeeking.company, 'Vercel');
  assert.strictEqual(resSeeking.ambiguous, false);
});

test('extractCompanyFromJD - detects ambiguity when multiple companies are mentioned', () => {
  const jd = 'Join Acme Corp. We are founded by engineers formerly Google, Meta.';
  const res = extractCompanyFromJD(jd);
  assert.strictEqual(res.ambiguous, true);
  assert.strictEqual(res.company, 'Acme Corp');
  assert.ok(res.candidates.includes('Acme Corp'));
  assert.ok(res.candidates.includes('Google'));
  assert.ok(res.candidates.includes('Meta'));

  const clientJD = 'Our clients include Microsoft, Apple.';
  const resClient = extractCompanyFromJD(clientJD);
  assert.strictEqual(resClient.ambiguous, true);
  assert.ok(resClient.candidates.length >= 2);
});

test('extractCompanyFromJD - returns null when no company is found', () => {
  const jd = 'Senior Backend Engineer.\nRequirements: 5 years experience with Node.js and SQL.\nResponsibilities: build REST APIs.';
  const res = extractCompanyFromJD(jd);
  assert.strictEqual(res.company, null);
  assert.deepStrictEqual(res.candidates, []);
  assert.strictEqual(res.ambiguous, false);

  assert.strictEqual(extractCompanyFromJD('').company, null);
  assert.strictEqual(extractCompanyFromJD(null).company, null);
});

test('resolveResearchProvider - resolves active or fallback research-capable providers', () => {
  const activeGemini = {
    provider: 'gemini',
    apiKeys: { gemini: 'test-gemini-key' },
    models: { gemini: { smart: 'gemini-3.1-pro-preview' } }
  };
  assert.deepStrictEqual(resolveResearchProvider(activeGemini), {
    provider: 'gemini',
    model: 'gemini-3.1-pro-preview'
  });

  const activeOpenAIFallbackGemini = {
    provider: 'openai',
    apiKeys: { openai: 'sk-test', gemini: 'test-gemini-key' },
    models: { gemini: { smart: 'gemini-3.1-pro-preview' } }
  };
  assert.deepStrictEqual(resolveResearchProvider(activeOpenAIFallbackGemini), {
    provider: 'gemini',
    model: 'gemini-3.1-pro-preview'
  });

  const activeVertex = {
    provider: 'vertex',
    vertexProject: 'test-gcp-project',
    models: { vertex: { smart: 'gemini-4-argon' } }
  };
  assert.deepStrictEqual(resolveResearchProvider(activeVertex), {
    provider: 'vertex',
    model: 'gemini-4-argon'
  });

  const noCapable = {
    provider: 'openai',
    apiKeys: { openai: 'sk-test', anthropic: 'sk-ant-test' }
  };
  assert.strictEqual(resolveResearchProvider(noCapable), null);
  assert.strictEqual(resolveResearchProvider(null), null);
});

test('parseGroundingMetadata - parses citations from chunks, entrypoint, and queries', () => {
  const metadata = {
    groundingChunks: [
      { web: { uri: 'https://stripe.com/about', title: 'About Stripe' } },
      { web: { uri: 'https://en.wikipedia.org/wiki/Stripe_(company)', title: 'Stripe - Wikipedia' } }
    ]
  };
  const citations = parseGroundingMetadata(metadata);
  assert.strictEqual(citations.length, 2);
  assert.strictEqual(citations[0].title, 'About Stripe');
  assert.strictEqual(citations[0].url, 'https://stripe.com/about');
  assert.strictEqual(citations[1].title, 'Stripe - Wikipedia');

  const htmlMeta = {
    searchEntryPoint: {
      renderedContent: '<div><a href="https://example.com/news">Example News</a></div>'
    }
  };
  const htmlCitations = parseGroundingMetadata(htmlMeta);
  assert.strictEqual(htmlCitations.length, 1);
  assert.strictEqual(htmlCitations[0].url, 'https://example.com/news');
  assert.strictEqual(htmlCitations[0].title, 'Example News');

  assert.deepStrictEqual(parseGroundingMetadata(null), []);
  assert.deepStrictEqual(parseGroundingMetadata({}), []);
});

test('extractNotesForCompany - bounds extraction to ~1000 characters', () => {
  const notesString = 'We met with Stripe on Tuesday. Discussed payment latency and idempotency keys.';
  const extracted = extractNotesForCompany(notesString, 'Stripe');
  assert.ok(extracted.includes('Discussed payment latency'));

  const longNotes = 'Met Stripe. ' + 'x'.repeat(1500);
  const bounded = extractNotesForCompany(longNotes, 'Stripe');
  assert.ok(bounded.length <= 1001);

  const mockStore = {
    search: (query) => [
      { title: 'Stripe sync', summary: 'Aligned on API redesign', actionItems: ['Send Stripe spec'] }
    ]
  };
  const storeExtracted = extractNotesForCompany(mockStore, 'Stripe');
  assert.ok(storeExtracted.includes('Stripe sync'));
  assert.ok(storeExtracted.includes('Aligned on API redesign'));
});

test('buildDossierPrompt - requests structured briefing with the 6 exact headings', () => {
  const prompt = buildDossierPrompt('Stripe', 'Senior Backend Role');
  assert.ok(prompt.includes('"Stripe"'));
  assert.ok(prompt.includes('Overview:'));
  assert.ok(prompt.includes('What They Do:'));
  assert.ok(prompt.includes('Recent News:'));
  assert.ok(prompt.includes('Culture and Values:'));
  assert.ok(prompt.includes('Likely Interview Topics:'));
  assert.ok(prompt.includes('Questions to Ask Them:'));
});

test('parseDossierSections - extracts the 6 headings and fills missing with Unknown', () => {
  const fullResponse = `
Overview:
Stripe builds economic infrastructure for the internet.

What They Do:
Payment processing, billing, and financial automation APIs.

Recent News:
Launched Agentic Commerce Payments support.

Culture and Values:
Users first, macro thinking, high agency.

Likely Interview Topics:
Distributed transactions, API idempotency, rate limiting.

Questions to Ask Them:
How do you structure product teams around rapid iteration?
`;
  const sections = parseDossierSections(fullResponse);
  assert.ok(sections.overview.includes('economic infrastructure'));
  assert.ok(sections.whatTheyDo.includes('Payment processing'));
  assert.ok(sections.recentNews.includes('Agentic Commerce'));
  assert.ok(sections.cultureValues.includes('Users first'));
  assert.ok(sections.likelyTopics.includes('Distributed transactions'));
  assert.ok(sections.questionsToAsk.includes('product teams'));

  const partialResponse = 'Overview:\nAcme Corp is a widget maker.';
  const partial = parseDossierSections(partialResponse);
  assert.ok(partial.overview.includes('widget maker'));
  assert.strictEqual(partial.whatTheyDo, 'Unknown');
  assert.strictEqual(partial.recentNews, 'Unknown');
});

test('generateCompanyDossier - grounded vs notes-only handling', async () => {
  // 1. Provider null -> isNotesOnly: true
  const noProviderDossier = await generateCompanyDossier({
    companyName: 'Stripe',
    settings: { provider: 'openai', apiKeys: {} }
  });
  assert.strictEqual(noProviderDossier.isNotesOnly, true);
  assert.strictEqual(noProviderDossier.isGrounded, false);
  assert.ok(noProviderDossier.sections.overview.includes('No research-capable provider configured'));

  // 2. Mock LLM with grounded search metadata
  const mockGroundedLLM = {
    stream: async (params) => {
      params.onGroundingMetadata({
        groundingChunks: [{ web: { uri: 'https://stripe.com', title: 'Stripe Home' } }]
      });
      return `Overview:\nGlobal payment platform.\n\nWhat They Do:\nPayment APIs.\n\nRecent News:\nIPO plans.\n\nCulture and Values:\nHigh agency.\n\nLikely Interview Topics:\nSystem design.\n\nQuestions to Ask Them:\nWhat is the top priority this year?`;
    }
  };

  const groundedDossier = await generateCompanyDossier({
    companyName: 'Stripe',
    settings: { provider: 'gemini', apiKeys: { gemini: 'key' } },
    llmFactory: () => mockGroundedLLM
  });
  assert.strictEqual(groundedDossier.isNotesOnly, false);
  assert.strictEqual(groundedDossier.isGrounded, true);
  assert.strictEqual(groundedDossier.citations.length, 1);
  assert.strictEqual(groundedDossier.citations[0].url, 'https://stripe.com');

  // 3. Mock LLM without metadata -> isGrounded: false
  const mockUngroundedLLM = {
    stream: async () => 'Overview:\nBasic summary.'
  };
  const ungroundedDossier = await generateCompanyDossier({
    companyName: 'Stripe',
    settings: { provider: 'gemini', apiKeys: { gemini: 'key' } },
    llmFactory: () => mockUngroundedLLM
  });
  assert.strictEqual(ungroundedDossier.isNotesOnly, false);
  assert.strictEqual(ungroundedDossier.isGrounded, false);
  assert.strictEqual(ungroundedDossier.citations.length, 0);
});

test('formatDossierForPrompt & interview-context integration', () => {
  const dossier = {
    company: 'Stripe',
    sections: {
      overview: 'Financial infrastructure platform.',
      whatTheyDo: 'Payment processing APIs.',
      cultureValues: 'High agency and users first.',
      likelyTopics: 'Distributed systems and idempotency.'
    },
    notesExcerpt: 'Founder met on Tuesday.'
  };

  const formatted = formatDossierForPrompt(dossier);
  assert.ok(formatted.includes('=== Company Dossier: Stripe ==='));
  assert.ok(formatted.includes('Overview: Financial infrastructure platform.'));
  assert.ok(formatted.includes('What they do: Payment processing APIs.'));
  assert.ok(formatted.includes('Culture & Values: High agency and users first.'));
  assert.ok(formatted.includes('Likely Topics: Distributed systems and idempotency.'));
  assert.ok(formatted.includes('From your notes: Founder met on Tuesday.'));

  // Test interview context integration
  const settings = {
    jobDescription: 'Senior Infrastructure Engineer',
    currentDossier: dossier
  };
  const ctx = buildInterviewContext(settings, 'behavioral', []);
  assert.ok(ctx.includes('=== Company Dossier: Stripe ==='));
  assert.ok(ctx.includes('Financial infrastructure platform.'));

  // Coding problems (LeetCode) never include personal or company context
  const leetcodeCtx = buildInterviewContext(settings, 'leetcode', []);
  assert.strictEqual(leetcodeCtx, null);
});

test('store integration - handles null currentDossier merging without throwing', () => {
  const store = require('../src/store');
  store.setSettings({ currentDossier: null });
  const dossier = {
    company: 'Stripe',
    sections: {
      overview: 'Global payments',
      whatTheyDo: 'APIs'
    }
  };
  const saved = store.setSettings({ currentDossier: dossier });
  assert.strictEqual(saved.currentDossier.company, 'Stripe');
  assert.strictEqual(saved.currentDossier.sections.overview, 'Global payments');

  const cleared = store.setSettings({ currentDossier: null });
  assert.strictEqual(cleared.currentDossier, null);
});

test('store integration - stripRendererPatch drops currentDossier and companyDossiers so stale saves cannot revert', () => {
  const store = require('../src/store');
  const hsbcDossier = {
    company: 'HSBC',
    sections: { overview: 'Global banking group.' }
  };
  const bpDossier = {
    company: 'bp',
    sections: { overview: 'Integrated energy company.' }
  };

  const cleanedPatch = store.stripRendererPatch({
    jobDescription: 'bp Role',
    currentDossier: hsbcDossier,
    companyDossiers: { HSBC: hsbcDossier }
  });
  assert.strictEqual('currentDossier' in cleanedPatch, false);
  assert.strictEqual('companyDossiers' in cleanedPatch, false);
  assert.strictEqual(cleanedPatch.jobDescription, 'bp Role');

  store.setSettings({
    currentDossier: bpDossier,
    companyDossiers: { HSBC: hsbcDossier, bp: bpDossier }
  });
  const afterCompanySwitch = store.setSettings(cleanedPatch);
  assert.strictEqual(afterCompanySwitch.currentDossier.company, 'bp');
  assert.strictEqual(afterCompanySwitch.companyDossiers.bp.company, 'bp');

  store.setSettings({ currentDossier: hsbcDossier });
  store.setSettings({ currentDossier: null });
  const afterClear = store.setSettings(store.stripRendererPatch({
    jobDescription: 'Updated JD',
    currentDossier: hsbcDossier,
    companyDossiers: { HSBC: hsbcDossier }
  }));
  assert.strictEqual(afterClear.currentDossier, null);
});

test('store integration - setSettings replaces currentDossier wholesale without leaking prior optional fields', () => {
  const store = require('../src/store');
  const hsbcDossier = {
    company: 'HSBC',
    sections: {
      overview: 'Global banking group.',
      whatTheyDo: 'Retail and commercial banking.'
    },
    notesExcerpt: 'Spoke with HSBC recruiter about London team.'
  };
  const bpDossier = {
    company: 'bp',
    sections: {
      overview: 'Integrated energy company.'
    }
  };

  store.setSettings({ currentDossier: hsbcDossier });
  const saved = store.setSettings({ currentDossier: bpDossier });
  assert.strictEqual(saved.currentDossier.company, 'bp');
  assert.strictEqual(saved.currentDossier.notesExcerpt, undefined);
  assert.strictEqual(saved.currentDossier.sections.whatTheyDo, undefined);

  store.setSettings({ currentDossier: null });
});

function createFakeVertexServiceAccountJson(projectId = 'test-dossier-project') {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return JSON.stringify({
    type: 'service_account',
    project_id: projectId,
    client_email: `dossier-test@${projectId}.iam.gserviceaccount.com`,
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth2.googleapis.com/token'
  });
}

test('generateCompanyDossier - Vertex uses non-streaming :generateContent on gemini-3.8-flash and parses groundingMetadata', async () => {
  clearVertexTokenCache();
  const saJson = createFakeVertexServiceAccountJson('test-dossier-project');
  const requests = [];
  const tokens = [];

  const dossierResponseText = [
    'Overview:\nStripe builds economic infrastructure for the internet.',
    'What They Do:\nPayment processing and billing APIs for online businesses.',
    'Recent News:\nLaunched new global treasury and stablecoin capabilities.',
    'Culture and Values:\nUsers first, macro optimism, and high agency.',
    'Likely Interview Topics:\nDistributed systems, API idempotency, and reliability.',
    'Questions to Ask Them:\nWhat reliability tradeoffs matter most this year?'
  ].join('\n\n');

  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'mock-vertex-token', expires_in: 3600 })
      };
    }
    const parsedBody = options.body ? JSON.parse(options.body) : null;
    requests.push({ url: u, options, body: parsedBody });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: 'Overview:\nInternal thought text that must be ignored.' },
                { text: dossierResponseText }
              ]
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://stripe.com/about', title: 'About Stripe' } },
                { web: { uri: 'https://stripe.com/newsroom', title: 'Stripe Newsroom' } }
              ]
            }
          }
        ]
      })
    };
  };

  const dossier = await generateCompanyDossier({
    companyName: 'Stripe',
    jdText: 'Senior Infrastructure Engineer at Stripe',
    settings: {
      provider: 'vertex',
      apiKeys: { vertex: saJson },
      vertexProject: 'test-dossier-project',
      vertexLocation: 'global',
      models: { vertex: { smart: 'gemini-4-carbon' } }
    },
    fetchImpl,
    onToken: (t) => tokens.push(t)
  });

  assert.strictEqual(requests.length, 1);
  assert.ok(requests[0].url.includes('/models/gemini-3.8-flash:generateContent'));
  assert.ok(!requests[0].url.includes('streamGenerateContent'));
  assert.ok(!requests[0].url.includes('alt=sse'));
  assert.deepStrictEqual(requests[0].body.tools, [{ googleSearch: {} }]);
  assert.strictEqual(requests[0].body.generationConfig.thinkingConfig.thinkingLevel, 'LOW');

  assert.strictEqual(dossier.isNotesOnly, false);
  assert.strictEqual(dossier.isGrounded, true);
  assert.strictEqual(dossier.citations.length, 2);
  assert.strictEqual(dossier.citations[0].url, 'https://stripe.com/about');
  assert.strictEqual(dossier.citations[1].url, 'https://stripe.com/newsroom');
  assert.ok(dossier.sections.overview.includes('economic infrastructure'));
  assert.ok(!dossier.sections.overview.includes('Internal thought text'));
  assert.notStrictEqual(dossier.sections.whatTheyDo, 'Unknown');
  assert.notStrictEqual(dossier.sections.recentNews, 'Unknown');
  assert.notStrictEqual(dossier.sections.cultureValues, 'Unknown');
  assert.notStrictEqual(dossier.sections.likelyTopics, 'Unknown');
  assert.notStrictEqual(dossier.sections.questionsToAsk, 'Unknown');
  assert.deepStrictEqual(tokens, [dossierResponseText]);
});

test('generateCompanyDossier - Vertex falls back to second candidate model on HTTP 404', async () => {
  clearVertexTokenCache();
  const saJson = createFakeVertexServiceAccountJson('test-dossier-fallback');
  const calledUrls = [];

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'mock-vertex-token', expires_in: 3600 })
      };
    }
    calledUrls.push(u);
    if (u.includes('/models/gemini-3.8-flash:generateContent')) {
      return {
        ok: false,
        status: 404,
        text: async () => 'Model gemini-3.8-flash not found'
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: [
                    'Overview:\nLinear builds project tracking software.',
                    'What They Do:\nIssue tracking and product planning workflows.',
                    'Recent News:\nExpanded enterprise workflows.',
                    'Culture and Values:\nCraftsmanship and speed.',
                    'Likely Interview Topics:\nFrontend architecture and sync engines.',
                    'Questions to Ask Them:\nHow do you keep client sync fast at scale?'
                  ].join('\n\n')
                }
              ]
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://linear.app', title: 'Linear' } }
              ]
            }
          }
        ]
      })
    };
  };

  const dossier = await generateCompanyDossier({
    companyName: 'Linear',
    settings: {
      provider: 'vertex',
      apiKeys: { vertex: saJson },
      vertexProject: 'test-dossier-fallback',
      vertexLocation: 'global',
      models: { vertex: { smart: 'gemini-4-carbon' } }
    },
    fetchImpl
  });

  assert.strictEqual(calledUrls.length, 2);
  assert.ok(calledUrls[0].includes('/models/gemini-3.8-flash:generateContent'));
  assert.ok(calledUrls[1].includes('/models/gemini-4-carbon:generateContent'));
  assert.strictEqual(dossier.isNotesOnly, false);
  assert.strictEqual(dossier.isGrounded, true);
  assert.strictEqual(dossier.citations[0].url, 'https://linear.app');
  assert.ok(dossier.sections.overview.includes('Linear builds project tracking software.'));
});

test('generateCompanyDossier - Gemini and Antigravity forward groundingMetadata through createLLM', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { setProviderTokens } = require('../src/oauth-storage');

  // 1. Gemini via createLLM with injected geminiClient
  const fakeGeminiClient = {
    models: {
      generateContentStream: async () => (async function* () {
        yield {
          candidates: [{
            content: { parts: [{ text: 'Overview:\nDatadog monitors cloud infrastructure.' }] },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://www.datadoghq.com', title: 'Datadog' } }
              ]
            }
          }]
        };
      })()
    }
  };

  const geminiDossier = await generateCompanyDossier({
    companyName: 'Datadog',
    settings: {
      provider: 'gemini',
      apiKeys: { gemini: 'test-key' },
      geminiClient: fakeGeminiClient,
      models: { gemini: { smart: 'gemini-3.1-pro-preview' } }
    }
  });
  assert.strictEqual(geminiDossier.isGrounded, true, 'Gemini dossier must surface grounding citations');
  assert.strictEqual(geminiDossier.citations.length, 1);
  assert.strictEqual(geminiDossier.citations[0].url, 'https://www.datadoghq.com');

  // 2. Antigravity via createLLM with mock fetchImpl
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-dossier-ag-'));
  try {
    const storagePath = path.join(tmpDir, 'oauth.enc');
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8')
    };
    const oauthStorageOptions = { storagePath, safeStorage };
    setProviderTokens('antigravity', {
      accessToken: 'ag-tok',
      refreshToken: 'ag-ref',
      expiresAt: Date.now() + 3600_000,
      projectId: 'ag-proj'
    }, oauthStorageOptions);

    const sseLine = 'data: ' + JSON.stringify({
      response: {
        candidates: [{
          content: { parts: [{ text: 'Overview:\nCloudflare runs a global edge network.' }] },
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: 'https://www.cloudflare.com', title: 'Cloudflare' } }
            ]
          }
        }]
      }
    }) + '\n\n';

    const agFetch = async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(sseLine));
          c.close();
        }
      })
    });

    const agDossier = await generateCompanyDossier({
      companyName: 'Cloudflare',
      settings: {
        provider: 'antigravity',
        oauthStorageOptions,
        antigravityStatus: { authenticated: true },
        models: { antigravity: { smart: 'gemini-4-carbon' } }
      },
      fetchImpl: agFetch
    });
    assert.strictEqual(agDossier.isGrounded, true, 'Antigravity dossier must surface grounding citations');
    assert.strictEqual(agDossier.citations.length, 1);
    assert.strictEqual(agDossier.citations[0].url, 'https://www.cloudflare.com');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractCompanyWithLLM passes AbortSignal and aborts hung streams on timeout', async () => {
  const { extractCompanyWithLLM } = require('../src/company-dossier');
  let receivedSignal = null;
  let aborted = false;

  const slowLlm = {
    ready: true,
    stream: ({ signal }) => new Promise((_resolve, reject) => {
      receivedSignal = signal;
      if (signal) {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('Aborted'));
        });
      }
    })
  };

  const res = await extractCompanyWithLLM({
    jdText: 'Senior Backend Engineer.\nRequirements: Go, PostgreSQL.',
    llm: slowLlm,
    timeoutMs: 30
  });
  assert.ok(receivedSignal, 'extractCompanyWithLLM must pass an AbortSignal to llm.stream');
  assert.strictEqual(aborted, true, 'extractCompanyWithLLM must abort the in-flight stream on timeout');
  assert.strictEqual(res.company, null);
});
