'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  buildZip,
  buildRegressionEpub,
  buildImageLayoutEpub,
  buildVerticalEpub,
  buildPrePaginatedEpub,
  buildMathMlEpub,
  buildEdgeCasesEpub,
  buildMaliciousXssEpub,
  buildBenchmarkEpub
} = require('../fixtures/epub_fixtures');
const { REPO_ROOT, launchExtensionSession } = require('./cdp_harness');
const { runShelfAndFixturesScenario } = require('./scenarios/shelf_and_fixtures');
const { runLayoutAndHighlightsScenario } = require('./scenarios/reader_layout_and_highlights');
const { runUiWorkflowsAndRecoveryScenario } = require('./scenarios/ui_workflows_and_recovery');
const { runSearchTimerAndMultiTabScenario } = require('./scenarios/search_timer_and_multitab');

const NINE_BOOK_PATH = path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub');

async function run() {
  const hasLocalNine = fs.existsSync(NINE_BOOK_PATH);

  const fixtures = [
    { key: 'nine', name: hasLocalNine ? '九故事.epub' : 'synthetic_bench.epub', base64: (hasLocalNine ? fs.readFileSync(NINE_BOOK_PATH) : buildBenchmarkEpub({ chapterCount: 12, paragraphsPerChapter: 25 })).toString('base64') },
    { key: 'pdca2', name: 'pdca2.epub', base64: buildRegressionEpub().toString('base64') },
    { key: 'imageLayout', name: 'fixture_image_layout.epub', base64: buildImageLayoutEpub().toString('base64') },
    { key: 'vertical', name: 'fixture_vertical.epub', base64: buildVerticalEpub().toString('base64') },
    { key: 'pre', name: 'fixture_pre_paginated.epub', base64: buildPrePaginatedEpub().toString('base64') },
    { key: 'mathml', name: 'fixture_mathml.epub', base64: buildMathMlEpub().toString('base64') },
    { key: 'edge', name: 'fixture_edge_cases.epub', base64: buildEdgeCasesEpub().toString('base64') },
    { key: 'xss', name: 'fixture_malicious_xss.epub', base64: buildMaliciousXssEpub().toString('base64') }
  ];
  const fakeDocxB64 = buildZip([{ name: 'word/document.xml', data: '<doc/>' }]).toString('base64');

  const session = await launchExtensionSession({
    prefix: 'epub-run-e2e-',
    windowSize: '1280,900',
    enableDOM: true
  });
  const { pClient, urls } = session;

  try {
    const shelfRes = await runShelfAndFixturesScenario({
      session,
      pClient,
      urls,
      fixtures,
      fakeDocxB64
    });

    const layoutRes = await runLayoutAndHighlightsScenario({
      session,
      pClient,
      urls,
      ids: shelfRes.ids
    });

    const workflowRes = await runUiWorkflowsAndRecoveryScenario({
      session,
      pClient,
      urls
    });

    const syncRes = await runSearchTimerAndMultiTabScenario({
      session,
      pClient,
      urls,
      ids: shelfRes.ids,
      hasLocalNine
    });

    session.assertCleanRuntime('Unified Chrome E2E', {
      ignoreNetworkUrls: [/\/missing\.png$/]
    });

    console.log(JSON.stringify({
      ok: true,
      homeCards: shelfRes.homeCheck.totalCards,
      popupCount: shelfRes.popupCheck.count,
      verticalCheck: shelfRes.verticalCheck,
      warmSnapCheck: layoutRes.warmSnapCheck,
      imageViewerCheck: layoutRes.imageViewerCheck,
      spreadAndBackCheck: layoutRes.spreadAndBackCheck,
      hlFlow: layoutRes.hlFlow,
      scrolledCheck: layoutRes.scrolledCheck,
      reflowBefore: layoutRes.reflowBefore,
      reflowAfter: layoutRes.reflowAfter,
      workflowRes,
      seymourHits: syncRes.seymourHits,
      reloadCheck: syncRes.reloadCheck,
      timerCheck: syncRes.timerCheck,
      multiTabCheck: syncRes.multiTabCheck,
      closeReplayCheck: syncRes.closeReplayCheck,
      v7Verify: syncRes.v7Verify
    }, null, 2));
  } finally {
    await session.close();
  }
}

run().catch((err) => {
  console.error('[RunE2E] FAILED:', err);
  process.exitCode = 1;
});
