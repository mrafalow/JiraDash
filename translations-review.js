/* Recently Closed — translations decision + display (localStorage + server sync) */
(function(global){
  'use strict';

  const STORAGE_KEY = 'studio-titan-translations-choice-v1';
  let choicesSynced = false;

  function readLocalChoices(){
    try{
      const raw = localStorage.getItem(STORAGE_KEY);
      if(!raw) return {};
      const o = JSON.parse(raw);
      return o && typeof o === 'object' ? o : {};
    } catch(_){
      return {};
    }
  }

  function writeLocalChoices(choices){
    try{
      localStorage.setItem(STORAGE_KEY, JSON.stringify(choices || {}));
    } catch(_){ /* ignore quota */ }
  }

  function loadChoices(){
    return readLocalChoices();
  }

  function choicesEqual(a, b){
    const x = a && typeof a === 'object' ? a : {};
    const y = b && typeof b === 'object' ? b : {};
    const keys = new Set(Object.keys(x).concat(Object.keys(y)));
    for(const k of keys){
      if(x[k] !== y[k]) return false;
    }
    return true;
  }

  async function persistChoicePatch(ticketKey, choice){
    try{
      await fetch('/api/translations/choices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketKey: ticketKey, choice: choice })
      });
    } catch(_){
      /* offline or no server */
    }
  }

  async function persistChoicesReplace(choices){
    try{
      await fetch('/api/translations/choices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'replace', choices: choices || {} })
      });
    } catch(_){
      /* offline or no server */
    }
  }

  async function ensureChoicesSynced(){
    if(choicesSynced) return loadChoices();
    const local = readLocalChoices();
    let server = {};
    try{
      const res = await fetch('/api/translations/choices');
      if(res.ok){
        const data = await res.json();
        if(data && typeof data === 'object') server = data;
      }
    } catch(_){
      /* use local only */
    }
    const merged = Object.assign({}, server, local);
    writeLocalChoices(merged);
    if(!choicesEqual(merged, server)){
      await persistChoicesReplace(merged);
    }
    choicesSynced = true;
    return merged;
  }

  function saveChoice(ticketKey, choice){
    if(!ticketKey) return;
    const choices = loadChoices();
    if(choice === 'needed' || choice === 'not-needed'){
      choices[ticketKey] = choice;
    } else {
      delete choices[ticketKey];
    }
    writeLocalChoices(choices);
    persistChoicePatch(ticketKey, choice);
  }

  function getChoice(ticketKey){
    const c = loadChoices()[ticketKey];
    return c === 'needed' || c === 'not-needed' ? c : null;
  }

  function subtaskByType(ticket, type){
    return (ticket && ticket.subtasks || []).find(st => st && st.type === type) || null;
  }

  function prodValClosed(ticket){
    const st = subtaskByType(ticket, 'PRODVAL');
    return !!(st && st.status === 'Closed');
  }

  function summaryIndicatesTranslations(summary){
    if(!summary) return false;
    const head = String(summary).trim().split('|')[0].trim();
    return /^TRANSLATION/i.test(head);
  }

  function isSubtaskDone(status){
    const s = String(status || '').trim().toLowerCase();
    if(!s) return false;
    if(s === 'closed' || s === 'done' || s === 'complete' || s === 'completed') return true;
    if(s.indexOf('closed') >= 0 || s.indexOf('complete') >= 0) return true;
    return false;
  }

  function translationsSubtask(ticket){
    const subs = (ticket && ticket.subtasks) || [];
    const byType = subs.find(st => st && st.type === 'TRANSLATIONS');
    if(byType) return byType;
    return subs.find(st => st && summaryIndicatesTranslations(st.summary)) || null;
  }

  /** Jira workflow bucket for an open Translations subtask. */
  function translationsSubtaskPhase(tr){
    if(!tr) return 'none';
    const s = String(tr.status || '').trim().toLowerCase();
    if(!s || s === 'closed') return 'closed';
    if(
      s === 'not started' ||
      s === 'open' ||
      s === 'to do' ||
      s === 'todo' ||
      s === 'backlog' ||
      s === 'new'
    ){
      return 'not-started';
    }
    if(
      s === 'in progress' ||
      s === 'in evaluation' ||
      s === 'in review' ||
      s.indexOf('progress') >= 0
    ){
      return 'in-flight';
    }
    return 'not-started';
  }

  /** Same cohort as the **MS** badge on Recently Closed (CONTENT / managedServices). */
  function isMsRecentlyClosedTicket(ticket){
    if(!ticket) return false;
    const key = String(ticket.key || '').toUpperCase();
    if(key.startsWith('CONTENT-')) return true;
    return !!(ticket.managedServices || ticket.scoringProfile === 'ms');
  }

  /** @deprecated alias — use isMsRecentlyClosedTicket */
  function isMsTranslationsHandoff(ticket){
    return isMsRecentlyClosedTicket(ticket);
  }

  /**
   * Display state for Recently Closed translations column.
   * WDW (yours): prod val must close first; in-flight → pending.
   * MS badge: prod val may stay open; Needed/Not needed + Waiting when TR exists.
   */
  function closedTranslationsState(ticket){
    const ms = isMsRecentlyClosedTicket(ticket);
    if(!prodValClosed(ticket) && !ms) return { state: 'awaiting-prodval' };

    const tr = translationsSubtask(ticket);
    const choice = getChoice(ticket.key);

    /** MS: Jira Translations subtask drives status; decide Needed/Not needed only when none exists. */
    if(ms && tr){
      if(isSubtaskDone(tr.status)){
        return { state: 'all-closed', reason: 'subtask-closed' };
      }
      return { state: 'waiting', reason: 'subtask-open' };
    }

    if(choice === 'not-needed'){
      return { state: 'all-closed', reason: 'marked-not-needed' };
    }

    if(tr && isSubtaskDone(tr.status)){
      return { state: 'all-closed', reason: 'subtask-closed' };
    }

    if(tr && !isSubtaskDone(tr.status)){
      const phase = translationsSubtaskPhase(tr);
      if(phase === 'in-flight'){
        return { state: 'pending', reason: 'in-flight' };
      }
      return { state: 'not-started', reason: 'subtask-not-started' };
    }

    if(choice === 'needed'){
      return {
        state: 'not-started',
        reason: ms ? 'needed-no-subtask' : 'needed-yours'
      };
    }

    if(ms){
      return { state: 'review', reason: 'undecided-no-subtask' };
    }

    return { state: 'review', reason: 'undecided' };
  }

  function needsTranslationAction(ticket){
    const s = closedTranslationsState(ticket).state;
    if(isMsRecentlyClosedTicket(ticket)){
      return s === 'review' || s === 'not-started';
    }
    return s === 'review' || s === 'not-started' || s === 'waiting' || s === 'pending';
  }

  function statusLabel(info){
    switch(info.state){
      case 'awaiting-prodval': return 'Awaiting Prod Val';
      case 'review': return 'Decide translations';
      case 'all-closed': return 'All closed';
      case 'not-started': return 'Not started';
      case 'pending': return 'In progress';
      case 'waiting': return 'Waiting';
      default: return '—';
    }
  }

  const api = {
    STORAGE_KEY,
    loadChoices,
    saveChoice,
    getChoice,
    ensureChoicesSynced,
    prodValClosed,
    closedTranslationsState,
    needsTranslationAction,
    statusLabel,
    isMsRecentlyClosedTicket,
    isMsTranslationsHandoff,
    translationsSubtaskPhase
  };

  global.TranslationsReview = api;
  if(typeof module !== 'undefined' && module.exports){
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
