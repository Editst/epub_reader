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
const { runAdvancedInteractionsScenario } = require('./scenarios/advanced_interactions');

const NINE_BOOK_PATH = path.join(REPO_ROOT, '九故事 - J.D.塞林格.epub');
const ALL_SCENARIOS = ['shelf', 'layout', 'workflow', 'advanced', 'sync'];

function parseCliArgs(argv) {
  const useRealBooks = argv.includes('--real-books');
  const serial = argv.includes('--serial');
  let selected = ALL_SCENARIOS;
  const onlyArg = argv.find((a) => a.startsWith('--only='));
  if (onlyArg) {
    const raw = onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
    const invalid = raw.filter((s) => !ALL_SCENARIOS.includes(s));
    if (invalid.length > 0) {
      throw new Error(`Unknown --only scenario(s): ${invalid.join(', ')}. Valid: ${ALL_SCENARIOS.join(', ')}`);
    }
    selected = [...new Set(raw)];
  }
  return { useRealBooks, serial, selected };
}

function buildFixtureCatalog(useRealBooks) {
  const hasLocalNine = useRealBooks && fs.existsSync(NINE_BOOK_PATH);
  const list = [
    {
      key: 'nine',
      name: hasLocalNine ? '九故事.epub' : 'synthetic_bench.epub',
      base64: (hasLocalNine
        ? fs.readFileSync(NINE_BOOK_PATH)
        : buildBenchmarkEpub({ chapterCount: 12, paragraphsPerChapter: 25 })
      ).toString('base64')
    },
    { key: 'pdca2', name: 'pdca2.epub', base64: buildRegressionEpub().toString('base64') },
    { key: 'imageLayout', name: 'fixture_image_layout.epub', base64: buildImageLayoutEpub().toString('base64') },
    { key: 'vertical', name: 'fixture_vertical.epub', base64: buildVerticalEpub().toString('base64') },
    { key: 'pre', name: 'fixture_pre_paginated.epub', base64: buildPrePaginatedEpub().toString('base64') },
    { key: 'mathml', name: 'fixture_mathml.epub', base64: buildMathMlEpub().toString('base64') },
    { key: 'edge', name: 'fixture_edge_cases.epub', base64: buildEdgeCasesEpub().toString('base64') },
    { key: 'xss', name: 'fixture_malicious_xss.epub', base64: buildMaliciousXssEpub().toString('base64') }
  ];
  const byKey = Object.fromEntries(list.map((item) => [item.key, item]));
  const fakeDocxB64 = buildZip([{ name: 'word/document.xml', data: '<doc/>' }]).toString('base64');
  return { list, byKey, fakeDocxB64, hasLocalNine };
}

async function runLane(laneName, scenarioNames, catalog) {
  const session = await launchExtensionSession({
    prefix: `epub-e2e-${laneName}-`,
    windowSize: '1280,900',
    enableDOM: true
  });
  const { pClient, urls } = session;
  const results = {};
  const timingsMs = {};

  try {
    for (const name of scenarioNames) {
      const t0 = Date.now();
      if (name === 'shelf') {
        const shelfFixtures = ['pdca2', 'pre', 'mathml', 'edge', 'xss'].map((k) => catalog.byKey[k]);
        results.shelf = await runShelfAndFixturesScenario({
          session,
          pClient,
          urls,
          fixtures: shelfFixtures,
          fakeDocxB64: catalog.fakeDocxB64
        });
      } else if (name === 'layout') {
        results.layout = await runLayoutAndHighlightsScenario({
          session,
          pClient,
          urls,
          fixturesByKey: catalog.byKey
        });
      } else if (name === 'workflow') {
        results.workflow = await runUiWorkflowsAndRecoveryScenario({
          session,
          pClient,
          urls
        });
      } else if (name === 'advanced') {
        results.advanced = await runAdvancedInteractionsScenario({
          session,
          pClient,
          urls,
          fixturesByKey: catalog.byKey
        });
      } else if (name === 'sync') {
        results.sync = await runSearchTimerAndMultiTabScenario({
          session,
          pClient,
          urls,
          fixturesByKey: catalog.byKey,
          hasLocalNine: catalog.hasLocalNine
        });
      }
      timingsMs[name] = Date.now() - t0;
    }

    session.assertCleanRuntime(`Chrome E2E (${laneName})`, {
      ignoreNetworkUrls: [/\/missing\.png$/]
    });
    return { results, timingsMs };
  } finally {
    await session.close();
  }
}

async function run() {
  const tStart = Date.now();
  const { useRealBooks, serial, selected } = parseCliArgs(process.argv.slice(2));
  const catalog = buildFixtureCatalog(useRealBooks);

  let lanes;
  if (serial || selected.length === 1 || !selected.includes('sync')) {
    lanes = [{ name: 'main', scenarios: selected }];
  } else {
    const fastScenarios = selected.filter((s) => s !== 'sync');
    lanes = [
      { name: 'sync', scenarios: ['sync'] },
      { name: 'core', scenarios: fastScenarios }
    ];
  }

  const laneOutputs = await Promise.all(
    lanes.map((lane) => runLane(lane.name, lane.scenarios, catalog))
  );

  const merged = {};
  const timingsMs = {};
  for (const out of laneOutputs) {
    Object.assign(merged, out.results);
    Object.assign(timingsMs, out.timingsMs);
  }

  const output = {
    ok: true,
    mode: catalog.hasLocalNine ? 'real-books' : 'fixtures',
    scenarios: selected,
    parallelLanes: lanes.length,
    elapsedMs: Date.now() - tStart,
    timingsMs
  };
  if (merged.shelf) {
    output.homeCards = merged.shelf.homeCheck.totalCards;
    output.popupCount = merged.shelf.popupCheck.count;
  }
  if (merged.layout) {
    output.warmSnapCheck = merged.layout.warmSnapCheck;
    output.imageViewerCheck = merged.layout.imageViewerCheck;
    output.spreadAndBackCheck = merged.layout.spreadAndBackCheck;
    output.hlFlow = merged.layout.hlFlow;
    output.scrolledCheck = merged.layout.scrolledCheck;
    output.reflowBefore = merged.layout.reflowBefore;
    output.reflowAfter = merged.layout.reflowAfter;
  }
  if (merged.workflow) {
    output.workflowRes = merged.workflow;
  }
  if (merged.advanced) {
    output.quoteHealingCheck = merged.advanced.quoteHealingCheck;
    output.dualTabRaceCheck = merged.advanced.dualTabRaceCheck;
    output.verticalInteractionCheck = merged.advanced.verticalInteractionCheck;
  }
  if (merged.sync) {
    output.seymourHits = merged.sync.seymourHits;
    output.reloadCheck = merged.sync.reloadCheck;
    output.timerCheck = merged.sync.timerCheck;
    output.multiTabCheck = merged.sync.multiTabCheck;
    output.closeReplayCheck = merged.sync.closeReplayCheck;
    output.v7Verify = merged.sync.v7Verify;
  }

  console.log(JSON.stringify(output, null, 2));
}

run().catch((err) => {
  console.error('[RunE2E] FAILED:', err);
  process.exitCode = 1;
});
