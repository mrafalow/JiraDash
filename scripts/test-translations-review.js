'use strict';

const store = {};
global.localStorage = {
  getItem(k){ return store[k] != null ? store[k] : null; },
  setItem(k, v){ store[k] = String(v); },
  removeItem(k){ delete store[k]; }
};

const tr = require('../translations-review.js');

function ticket(overrides){
  return Object.assign({
    key: 'WDW-1',
    assigneeIsCurrentUser: true,
    subtasks: [
      { type: 'PRODVAL', status: 'Closed', summary: 'PROD VALIDATION | x' }
    ]
  }, overrides || {});
}

function assert(cond, msg){
  if(!cond) throw new Error(msg || 'assert failed');
}

function run(){
  store[tr.STORAGE_KEY] = JSON.stringify({});

  const closedProd = ticket();
  assert(tr.closedTranslationsState(closedProd).state === 'review', 'prod val closed → review');

  tr.saveChoice('WDW-1', 'needed');
  assert(tr.closedTranslationsState(closedProd).state === 'not-started', 'needed no subtask → not-started');

  const withTrOpen = ticket({
    subtasks: [
      { type: 'PRODVAL', status: 'Closed', summary: 'PROD VALIDATION' },
      { type: 'TRANSLATIONS', status: 'Not Started', summary: 'TRANSLATIONS | es-US' }
    ]
  });
  assert(tr.closedTranslationsState(withTrOpen).state === 'not-started', 'WDW open TR Not Started → not-started');

  const inFlight = ticket({
    subtasks: [
      { type: 'PRODVAL', status: 'Closed', summary: 'PROD VALIDATION' },
      { type: 'TRANSLATIONS', status: 'In Progress', summary: 'TRANSLATIONS | es-US' }
    ]
  });
  assert(tr.closedTranslationsState(inFlight).state === 'pending', 'WDW TR in progress → pending');

  tr.saveChoice('WDW-1', 'not-needed');
  const marked = tr.closedTranslationsState(inFlight);
  assert(marked.state === 'all-closed', 'not-needed → all-closed');
  assert(marked.reason === 'marked-not-needed', 'not-needed reason');

  tr.saveChoice('WDW-1', 'clear');
  assert(tr.closedTranslationsState(inFlight).state === 'pending', 'clear choice → re-scan pending');

  const msTicket = ticket({
    key: 'CONTENT-99',
    managedServices: true,
    subtasks: [
      { type: 'PRODVAL', status: 'In Progress', summary: 'PROD VALIDATION' }
    ]
  });
  assert(
    tr.closedTranslationsState(msTicket).state === 'review',
    'MS badge without PRODVAL closed → decide translations'
  );
  tr.saveChoice('CONTENT-99', 'needed');
  assert(tr.closedTranslationsState(msTicket).state === 'not-started', 'MS needed no TR → not-started');

  const msWithTr = ticket({
    key: 'CONTENT-100',
    managedServices: true,
    subtasks: [
      { type: 'PRODVAL', status: 'Open', summary: 'PROD VALIDATION' },
      { type: 'TRANSLATIONS', status: 'Not Started', summary: 'TRANSLATIONS | es-US' }
    ]
  });
  assert(tr.closedTranslationsState(msWithTr).state === 'waiting', 'MS open TR → waiting');
  assert(!tr.needsTranslationAction(msWithTr), 'MS waiting → not in action lane');

  tr.saveChoice('CONTENT-100', 'not-needed');
  assert(
    tr.closedTranslationsState(msWithTr).state === 'waiting',
    'MS open TR overrides stored not-needed'
  );

  const msBySummary = ticket({
    key: 'CONTENT-101',
    managedServices: true,
    subtasks: [
      { type: 'PRODVAL', status: 'Open', summary: 'PROD VALIDATION' },
      { summary: 'TRANSLATIONS | fr-CA', status: 'In Progress' }
    ]
  });
  assert(tr.closedTranslationsState(msBySummary).state === 'waiting', 'MS TR detected from summary');

  const roseCrown = ticket({
    key: 'CONTENT-151054',
    managedServices: true,
    subtasks: [
      {
        summary: 'Translations | Confidential | WDW | Dine | EPCOT | Rose and Crown Dining Room |  Content Updates',
        status: 'Closed',
        key: 'CONTENT-155518'
      }
    ]
  });
  tr.saveChoice('CONTENT-151054', 'needed');
  const rc = tr.closedTranslationsState(roseCrown);
  assert(rc.state === 'all-closed' && rc.reason === 'subtask-closed', 'CONTENT-151054 closed TR → all-closed');

  const closedTr = ticket({
    key: 'WDW-3',
    subtasks: [
      { type: 'PRODVAL', status: 'Closed', summary: 'PROD VALIDATION' },
      { type: 'TRANSLATIONS', status: 'Closed', summary: 'TRANSLATIONS | es-US' }
    ]
  });
  const jiraClosed = tr.closedTranslationsState(closedTr);
  assert(jiraClosed.state === 'all-closed' && jiraClosed.reason === 'subtask-closed', 'Jira closed → subtask-closed');

  console.log('test-translations-review: ok');
}

run();
