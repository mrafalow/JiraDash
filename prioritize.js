/* ============================================================
   prioritize.js — ranking / “what to do next” (deterministic)
   ============================================================ */
const JIRA_BROWSE_BASE = 'https://disneyexperiences.atlassian.net/browse/';
function jiraLink(key){
  return (key && /^[A-Z][A-Z0-9]*-\d+$/.test(key)) ? JIRA_BROWSE_BASE + encodeURIComponent(key) : null;
}

const DEFAULT_BIZ = {
  RA_CREATE_BY: 2,
  RA_CLOSE_BY: 7,
  COND_CLOSE_BY: 8,
  PR_TURNAROUND: 2,
  TRANSLATIONS_WINDOW: 7
};
const BIZ = Object.assign({}, DEFAULT_BIZ);
/** Business days before earliest craft due when RA close becomes expected (not in Settings). */
const RA_CRAFT_BUFFER = 2;
const PRIORITY_MULT = {
  '1 - Critical': 1.4,
  '2 - High': 1.15,
  '3 - Medium': 1.0,
  '4 - Low': 0.8
};
const URGENCY = { MAX_MULT: 3.0, MIN_MULT: 0.3, DECAY_PER_DAY: 0.12 };
const SCORE_SCALE = 15;

const STAGE_LABELS = {
  RA: 'RA', COPY: 'Copy', MEDIA: 'Media', ALTTEXT: 'Alt Text', PR: 'PR',
  WF: 'WF', PRODVAL: 'PROD Val', TRANSLATIONS: 'Translations'
};

function atMidnight(d){
  if(typeof d === 'string'){
    const m = d.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if(m) return new Date(Number(m[1]), Number(m[2])-1, Number(m[3]));
  }
  const x = new Date(d); x.setHours(0,0,0,0); return x;
}
function isWeekend(d){ const w = d.getDay(); return w === 0 || w === 6; }
function addBusinessDays(date, n){
  let d = atMidnight(date), count = 0, step = n >= 0 ? 1 : -1;
  n = Math.abs(n);
  while(count < n){ d.setDate(d.getDate()+step); if(!isWeekend(d)) count++; }
  return d;
}
function businessDaysBetween(start, end){
  const a = atMidnight(start), b = atMidnight(end);
  const sign = b >= a ? 1 : -1;
  let lo = new Date(Math.min(a,b)), hi = new Date(Math.max(a,b)), count = 0;
  let d = new Date(lo);
  while(d < hi){ d.setDate(d.getDate()+1); if(!isWeekend(d)) count++; }
  return sign*count;
}
function todayMid(){ return atMidnight(new Date()); }
function fmtDate(d){
  if(!d) return '—';
  const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if(m) return new Date(Number(m[1]), Number(m[2])-1, Number(m[3])).toLocaleDateString('en-US',{month:'short',day:'numeric'});
  return new Date(d).toLocaleDateString('en-US',{month:'short',day:'numeric'});
}

function parseChecklist(raDescription){
  if(!raDescription) return {found:false, altText:false, copy:false, media:false};
  const text = raDescription.replace(/\\(\[|\])/g, '$1');
  const result = {altText:false, copy:false, media:false};
  let found = false;

  const matches = [...text.matchAll(/\[([ xX])\]/g)];
  for(let i = 0; i < matches.length; i++){
    const checked = matches[i][1].toLowerCase() === 'x';
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i+1].index : text.length;
    const segment = text.slice(start, end).toLowerCase();
    if(segment.includes('alt text') && segment.includes('needed')){ found = true; result.altText = checked; }
    else if(segment.includes('copy needed')){ found = true; result.copy = checked; }
    else if(segment.includes('media needed')){ found = true; result.media = checked; }
  }
  return {found, ...result};
}

/** True when ticket uses Managed Services truncated Solo pipeline (no craft stages). */
function isManagedServicesTicket(ticket){
  return !!(ticket && (ticket.managedServices || ticket.scoringProfile === 'ms'));
}

/** DLR shop pushes — CONTENT parents you assist (not MS portfolio / not Solo day-to-day). */
function isDlrWebAppShopsAssistTicket(ticket){
  if(!ticket || ticket.summary == null) return false;
  return String(ticket.summary).indexOf('DLR | WEB/App | Shops') >= 0;
}

function neededCraftSubtaskExists(needed, get){
  return ['COPY', 'MEDIA', 'ALTTEXT'].some(type => needed[type] && !!get(type));
}

function earliestCraftDue(needed, get){
  let earliest = null;
  ['COPY', 'MEDIA', 'ALTTEXT'].forEach(type => {
    if(!needed[type]) return;
    const st = get(type);
    if(!st || !st.dueDate) return;
    const d = atMidnight(st.dueDate);
    if(!earliest || d < earliest) earliest = d;
  });
  return earliest;
}

function expectedByForCraftSubtask(st, day0){
  if(st && st.dueDate) return atMidnight(st.dueDate);
  return addBusinessDays(day0, BIZ.COND_CLOSE_BY);
}

function expectedByForRaClose(ra, day0, needed, get){
  if(!ra) return addBusinessDays(day0, BIZ.RA_CLOSE_BY);
  if(!neededCraftSubtaskExists(needed, get)){
    return addBusinessDays(day0, BIZ.RA_CLOSE_BY);
  }
  const earliest = earliestCraftDue(needed, get);
  if(earliest) return addBusinessDays(earliest, -RA_CRAFT_BUFFER);
  return addBusinessDays(day0, BIZ.COND_CLOSE_BY);
}

/**
 * Stage model for scoring / next-action.
 * WDW (default): RA → Copy/Media/Alt (when needed) → PR → WF → Prod Val → Translations.
 * MS Solo: RA → PR → WF → Prod Val → Translations (skips Copy/Media/Alt/SEO craft).
 */
function buildStageModel(ticket){
  const day0 = atMidnight(ticket.createdDate);
  const due = atMidnight(ticket.dueDate);
  const today = todayMid();
  const isMs = isManagedServicesTicket(ticket);

  const subtasksByType = {};
  (ticket.subtasks || []).forEach(st => {
    if(!subtasksByType[st.type]) subtasksByType[st.type] = [];
    subtasksByType[st.type].push(st);
  });
  const get = (type) => pickSubtaskForStage(subtasksByType[type]);
  const listOf = (type) => subtasksByType[type] || [];

  let needed = { COPY:false, MEDIA:false, ALTTEXT:false };
  const ra = get('RA');
  if(!isMs){
    const checklist = ra ? parseChecklist(ra.description) : {found:false};
    if(checklist.found){
      needed = { COPY: checklist.copy, MEDIA: checklist.media, ALTTEXT: checklist.altText };
    } else {
      needed = { COPY: !!get('COPY'), MEDIA: !!get('MEDIA'), ALTTEXT: !!get('ALTTEXT') };
    }
  }

  const checkpoints = [];

  const raCloseExpectedBy = expectedByForRaClose(ra, day0, needed, get);
  const craftDueEarliest = !isMs ? earliestCraftDue(needed, get) : null;

  checkpoints.push({ key:'RA created', expectedBy: addBusinessDays(day0, BIZ.RA_CREATE_BY), actualTrue: !!ra });
  checkpoints.push({ key:'RA closed', expectedBy: raCloseExpectedBy, actualTrue: !!ra && ra.status === 'Closed' });

  if(!isMs){
    ['COPY','MEDIA','ALTTEXT'].forEach(type => {
      if(needed[type]){
        const st = get(type);
        checkpoints.push({
          key: STAGE_LABELS[type]+' closed',
          expectedBy: expectedByForCraftSubtask(st, day0),
          actualTrue: !!st && st.status === 'Closed'
        });
      }
    });
  }

  let gateOpen = new Date(raCloseExpectedBy);
  if(!isMs){
    ['COPY','MEDIA','ALTTEXT'].forEach(type => {
      if(needed[type]){
        const st = get(type);
        gateOpen = new Date(Math.max(gateOpen, expectedByForCraftSubtask(st, day0)));
      }
    });
  }
  const prList = listOf('PR');
  const pr = get('PR');
  checkpoints.push({
    key:'PR closed',
    expectedBy: addBusinessDays(gateOpen, BIZ.PR_TURNAROUND),
    actualTrue: stageListFullyClosed(prList)
  });

  const wf = get('WF');
  checkpoints.push({ key:'WF closed', expectedBy: due, actualTrue: !!wf && wf.status === 'Closed' });

  const prodval = get('PRODVAL');
  checkpoints.push({ key:'PROD Val closed', expectedBy: due, actualTrue: !!prodval && prodval.status === 'Closed' });

  const actualPublishAnchor = (prodval && prodval.closedDate) ? atMidnight(prodval.closedDate) : due;
  const translations = get('TRANSLATIONS');
  checkpoints.push({ key:'Translations closed', expectedBy: addBusinessDays(actualPublishAnchor, BIZ.TRANSLATIONS_WINDOW), actualTrue: !!translations && translations.status === 'Closed' });

  const expectedIndex = checkpoints.filter(c => c.expectedBy <= today).length;
  const actualIndex = checkpoints.filter(c => c.actualTrue).length;
  const stageGap = Math.max(0, expectedIndex - actualIndex);

  const feasibleByDate = addBusinessDays(gateOpen, BIZ.PR_TURNAROUND);
  const timelineTight = feasibleByDate > due;

  const pipelineOrder = isMs
    ? ['RA','PR','WF','PRODVAL','TRANSLATIONS']
    : ['RA','COPY','MEDIA','ALTTEXT','PR','WF','PRODVAL','TRANSLATIONS'];
  function checkpointKeyForStageType(type){
    if(type === 'RA') return 'RA closed';
    if(type === 'PRODVAL') return 'PROD Val closed';
    return (STAGE_LABELS[type] || type) + ' closed';
  }

  let currentOpen = null;
  for(const type of pipelineOrder){
    if(type !== 'RA' && type !== 'PR' && type !== 'WF' && type !== 'PRODVAL' && type !== 'TRANSLATIONS' && !needed[type]) continue;
    const stageList = listOf(type);
    if(!stageList.length){ currentOpen = { type, missing:true }; break; }
    if(!stageListFullyClosed(stageList)){
      const st = get(type);
      const cpKey = checkpointKeyForStageType(type);
      const cp = checkpoints.find(c => c.key === cpKey);
      currentOpen = {
        type,
        subtask: st,
        missing: false,
        expectedBy: cp ? cp.expectedBy : null
      };
      break;
    }
  }

  return {
    checkpoints, expectedIndex, actualIndex, stageGap, needed, currentOpen,
    totalStages: checkpoints.length, dueDate: due, day0, timelineTight,
    scoringProfile: isMs ? 'ms' : 'wdw',
    earliestCraftDueDate: craftDueEarliest
  };
}

/**
 * Due-urgency floor from parent due (business days).
 * Moderate package: ramp 14d→15 … 7d→35 (see branch feature/moderate-prioritize-package).
 * Near-term (≤2d) unchanged for Attention band tuning.
 */
const DUE_URGENCY_BY_DAYS = {
  14: 15, 13: 17, 12: 22, 11: 22, 10: 25, 9: 28, 8: 30, 7: 35, 6: 38, 5: 38,
  4: 40, 3: 42, 2: 45, 1: 50, 0: 75
};

function dueUrgencyScore(daysUntilDue){
  if(typeof daysUntilDue !== 'number' || !Number.isFinite(daysUntilDue)) return 0;
  if(daysUntilDue <= -3) return 100;
  if(daysUntilDue === -2) return 95;
  if(daysUntilDue === -1) return 90;
  if(daysUntilDue > 14) return 0;
  return DUE_URGENCY_BY_DAYS[daysUntilDue] != null ? DUE_URGENCY_BY_DAYS[daysUntilDue] : 0;
}

/** +bump when parent due ≤10bd and craft still open (any assignee) — publish path not clear. */
const PUBLISH_CRAFT_RISK_BUMP = 20;
const PUBLISH_CRAFT_RISK_WITHIN_BD = 10;
const CRAFT_STAGE_TYPES = ['COPY', 'MEDIA', 'ALTTEXT'];

function hasOpenNeededCraft(ticket, model){
  if(!ticket || !model || model.scoringProfile === 'ms') return false;
  const needed = model.needed || {};
  const subs = ticket.subtasks || [];
  return CRAFT_STAGE_TYPES.some(type => {
    if(!needed[type]) return false;
    const st = subs.find(s => s && s.type === type);
    return !!(st && st.status !== 'Closed');
  });
}

function publishCraftRiskBump(ticket, model, daysUntilDue){
  if(typeof daysUntilDue !== 'number' || daysUntilDue > PUBLISH_CRAFT_RISK_WITHIN_BD) return 0;
  if(!hasOpenNeededCraft(ticket, model)) return 0;
  return PUBLISH_CRAFT_RISK_BUMP;
}

/** In Focus sort: score high→low, then sooner parent due, then key. */
function compareScoredSoloItems(a, b){
  const sa = (a.scoring && a.scoring.score) || 0;
  const sb = (b.scoring && b.scoring.score) || 0;
  if(sb !== sa) return sb - sa;
  const da = (a.scoring && typeof a.scoring.daysUntilDue === 'number') ? a.scoring.daysUntilDue : 9999;
  const db = (b.scoring && typeof b.scoring.daysUntilDue === 'number') ? b.scoring.daysUntilDue : 9999;
  if(da !== db) return da - db;
  return String((a.t && a.t.key) || '').localeCompare(String((b.t && b.t.key) || ''));
}

function bandForScore(score){
  if(score >= 75) return 'red';
  if(score >= 50) return 'orange';
  if(score >= 25) return 'gold';
  return 'blue';
}

function computeScore(ticket, model){
  const today = todayMid();
  const daysUntilDue = businessDaysBetween(today, model.dueDate);
  const dueUrg = dueUrgencyScore(daysUntilDue);

  const nothingStartedAndDueNow = model.actualIndex === 0 && daysUntilDue <= 0;
  if(nothingStartedAndDueNow){
    const score = Math.max(100, dueUrg);
    return { score, band: bandForScore(score), daysUntilDue };
  }

  const urgencyMult = Math.max(URGENCY.MIN_MULT, Math.min(URGENCY.MAX_MULT, URGENCY.MAX_MULT - daysUntilDue * URGENCY.DECAY_PER_DAY));
  const priorityMult = PRIORITY_MULT[ticket.priority] || 1.0;
  const raw = model.stageGap * urgencyMult * SCORE_SCALE * priorityMult;
  const pipelineScore = Math.max(0, Math.min(100, Math.round(raw)));
  const craftBump = publishCraftRiskBump(ticket, model, daysUntilDue);
  const score = Math.min(100, Math.max(pipelineScore, dueUrg) + craftBump);

  return {
    score,
    band: bandForScore(score),
    daysUntilDue,
    pipelineScore,
    dueUrgency: dueUrg,
    publishCraftBump: craftBump
  };
}

const BAND_COLOR = { red:'var(--band-red)', orange:'var(--band-orange)', gold:'var(--band-gold)', blue:'var(--band-blue)' };
const BAND_BG = { red:'var(--band-red-bg)', orange:'var(--band-orange-bg)', gold:'var(--band-gold-bg)', blue:'var(--band-blue-bg)' };

function buildTag(ticket, model, scoring){
  const today = todayMid();
  if(model.actualIndex === 0 && scoring.daysUntilDue <= 0){
    return 'Nothing started · due ' + (scoring.daysUntilDue === 0 ? 'today' : 'overdue') + ' → Start RA now';
  }
  const co = model.currentOpen;
  if(!co){
    return 'All pipeline stages closed → Confirm publish &amp; wrap up';
  }
  const label = STAGE_LABELS[co.type] || co.type;
  if(co.missing){
    return label + ' not created · day ' + businessDaysBetween(model.day0, today) + ' → Create ' + label + ' subtask';
  }
  const st = co.subtask;
  const isMine = st.assigneeIsCurrentUser;
  const dayCount = businessDaysBetween(model.day0, today);
  const openDays = businessDaysBetween(st.createdDate, today);
  let craftHint = '';
  if(co.type === 'RA' && model.earliestCraftDueDate){
    const bdToCraft = businessDaysBetween(today, model.earliestCraftDueDate);
    if(bdToCraft > 5) craftHint = ' · Craft due ' + fmtDate(model.earliestCraftDueDate);
  }
  if(!isMine){
    return label + ' with ' + (st.assigneeName || 'assignee') + ' · open ' + openDays + 'd → Follow up with ' + (st.assigneeName || 'owner') + craftHint;
  }
  return label + ' open · day ' + dayCount + ' of pipeline → Move ' + label + ' forward' + craftHint;
}

/** Alt Text / captions review — beat a misleading leading "PR |" in Jira summaries. */
function summaryIndicatesAltText(summary){
  if(!summary) return false;
  const prefix = summary.split('|')[0].trim().toUpperCase();
  if(prefix === 'RA' || prefix === 'COPY' || prefix === 'MEDIA' || prefix === 'WF') return false;
  const t = String(summary).toLowerCase();
  if(/\balt[\s-]*text\b/i.test(t)) return true;
  if(/\balt[\s-]*text\s+and\s+captions\b/i.test(t)) return true;
  if(/\bcaptions?\b/i.test(t) && /\balt[\s-]*text\b/i.test(t)) return true;
  if(/\bcaptions?\b/i.test(t) && (/\breview\b/i.test(t) || /\bapprov/i.test(t))) return true;
  return false;
}

function altTextLeadingPrefix(prefix){
  const norm = String(prefix || '').toUpperCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  return norm.indexOf('ALT TEXT') === 0 || norm.indexOf('ALT TEXT AND CAPTION') === 0;
}

/**
 * First pipe segment with optional round suffix: PR-2, PR - 2, PR 2, COPY-3, etc.
 */
function parseLeadingSubtaskSegment(summary){
  let seg = String(summary || '').split('|')[0].trim();
  if(!seg) return { stem: '', round: null };
  let round = null;
  const glued = seg.match(/^(.+?)[-–—](\d+)$/);
  if(glued){
    const stemCandidate = glued[1].trim();
    if(!/^alt\s*text/i.test(stemCandidate) && !/^prod\s+validation/i.test(stemCandidate)){
      seg = stemCandidate;
      round = parseInt(glued[2], 10);
    }
  }
  if(round == null){
    const dashed = seg.match(/^(.+?)\s+[-–—]\s*(\d+)\s*$/);
    if(dashed){
      seg = dashed[1].trim();
      round = parseInt(dashed[2], 10);
    }
  }
  if(round == null){
    const spaced = seg.match(/^(PR|RA|COPY|MEDIA|WF|PROD(?:\s+VALIDATION)?|TRANSLATION\w*)\s+(\d+)$/i);
    if(spaced){
      seg = spaced[1].trim();
      round = parseInt(spaced[2], 10);
    }
  }
  return { stem: seg, round: Number.isFinite(round) ? round : null };
}

function subtaskStageRound(st){
  if(st && st.stageRound != null && st.stageRound > 0) return st.stageRound;
  const parsed = parseLeadingSubtaskSegment(st && st.summary);
  return parsed.round;
}

function subtaskDisplayLabel(st){
  if(!st) return 'Subtask';
  const type = st.type;
  let label = (type && STAGE_LABELS[type]) || type;
  if(!label){
    const stem = parseLeadingSubtaskSegment(st.summary).stem;
    label = stem || 'Subtask';
  }
  const round = subtaskStageRound(st);
  if(round != null && round > 1) return label + '-' + round;
  if(round === 1) return label;
  return label;
}

/** Prefer open subtask; tie-break higher round then newer. */
function pickSubtaskForStage(list){
  if(!list || !list.length) return null;
  const rank = (st) => {
    const open = st.status !== 'Closed' ? 1 : 0;
    const round = subtaskStageRound(st) || 0;
    const created = st.createdDate ? atMidnight(st.createdDate).getTime() : 0;
    return { open, round, created };
  };
  return list.slice().sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if(rb.open !== ra.open) return rb.open - ra.open;
    if(rb.round !== ra.round) return rb.round - ra.round;
    return rb.created - ra.created;
  })[0];
}

function stageListFullyClosed(list){
  return !!(list && list.length && list.every(st => st && st.status === 'Closed'));
}

function classifySubtaskType(summary){
  if(!summary) return null;
  if(summaryIndicatesAltText(summary)) return 'ALTTEXT';
  const { stem } = parseLeadingSubtaskSegment(summary);
  const prefix = stem.toUpperCase();
  if(altTextLeadingPrefix(prefix)) return 'ALTTEXT';
  if(prefix === 'RA') return 'RA';
  if(prefix === 'PR') return 'PR';
  if(prefix === 'WF') return 'WF';
  if(prefix.indexOf('PROD VALIDATION') === 0) return 'PRODVAL';
  if(prefix === 'PROD') return 'PRODVAL';
  if(prefix.indexOf('TRANSLATION') === 0) return 'TRANSLATIONS';
  if(prefix === 'COPY') return 'COPY';
  if(prefix === 'MEDIA') return 'MEDIA';
  return null;
}

function normalizeFetchedData(data){
  const fixTicket = (t) => {
    (t.subtasks || []).forEach(st => {
      const classified = classifySubtaskType(st.summary);
      const parsed = parseLeadingSubtaskSegment(st.summary);
      st.type = classified || (st.type ? String(st.type).toUpperCase() : null);
      if(parsed.round != null) st.stageRound = parsed.round;
    });
    return t;
  };
  (data.activeTickets || []).forEach(fixTicket);
  (data.recentlyClosedTickets || []).forEach(t => {
    fixTicket(t);
    if(t && t.key && String(t.key).toUpperCase().startsWith('CONTENT-') && !isDlrWebAppShopsAssistTicket(t)){
      t.managedServices = true;
      t.scoringProfile = 'ms';
    }
  });
  (data.contentTickets || []).forEach(fixTicket);
  // CONTENT delivery portfolio (Owned by Managed Services) — light due-date order only.
  if(!Array.isArray(data.contentTickets)) data.contentTickets = [];
  data.contentTickets = data.contentTickets.slice().sort((a, b) => {
    const da = a.dueDate ? atMidnight(a.dueDate).getTime() : Number.POSITIVE_INFINITY;
    const db = b.dueDate ? atMidnight(b.dueDate).getTime() : Number.POSITIVE_INFINITY;
    if(da !== db) return da - db;
    return String(a.key || '').localeCompare(String(b.key || ''));
  });
  data.contentTickets.forEach(t => {
    if(t && t.key && String(t.key).toUpperCase().startsWith('CONTENT-') && !isDlrWebAppShopsAssistTicket(t)){
      t.managedServices = true;
      t.scoringProfile = 'ms';
    }
  });
  // MS Solo inject: CONTENT assigned to current user with RA present — scored separately.
  if(!Array.isArray(data.msSoloTickets)) data.msSoloTickets = [];
  data.msSoloTickets = data.msSoloTickets.filter(t => {
    if(!t || !t.key || !String(t.key).toUpperCase().startsWith('CONTENT-')) return false;
    const hasRa = (t.subtasks || []).some(st => st && st.type === 'RA');
    return !!(t.assigneeIsCurrentUser && hasRa);
  });
  data.msSoloTickets.forEach(t => {
    t.managedServices = true;
    t.scoringProfile = 'ms';
    fixTicket(t);
  });
  // PR review inject: parents with open PR assigned to me, not already in active/msSolo.
  if(!Array.isArray(data.prReviewTickets)) data.prReviewTickets = [];
  const soloKeys = new Set();
  (data.activeTickets || []).forEach(t => { if(t && t.key) soloKeys.add(t.key); });
  (data.msSoloTickets || []).forEach(t => { if(t && t.key) soloKeys.add(t.key); });
  data.prReviewTickets = data.prReviewTickets.filter(t => t && t.key && !soloKeys.has(t.key));
  data.prReviewTickets.forEach(t => {
    fixTicket(t);
    if(String(t.key || '').toUpperCase().startsWith('CONTENT-')){
      t.managedServices = true;
      t.scoringProfile = 'ms';
    }
  });
  // Force “mine” on review subtasks found via assignee = currentUser() search
  // (covers scoped-token accountId gaps on parents already on the board).
  const reviewKeys = new Set((data.prSubtaskKeys || []).filter(Boolean));
  if(reviewKeys.size){
    const markMine = (t) => {
      (t.subtasks || []).forEach(st => {
        if(st && reviewKeys.has(st.key)) st.assigneeIsCurrentUser = true;
      });
    };
    (data.activeTickets || []).forEach(markMine);
    (data.msSoloTickets || []).forEach(markMine);
    (data.contentTickets || []).forEach(markMine);
    (data.prReviewTickets || []).forEach(markMine);
  }
  return data;
}

function doNotPublishEarlyFromText(text){
  if(!text) return false;
  const t = text.toLowerCase();
  return t.includes('do not publish early') || t.includes('publish on or after') || t.includes('hold until');
}

/**
 * In Focus lanes — urgency drives Needs Attention; Waiting never blocks it.
 * Dual lists: Attention+Waiting OK; Waiting+Action only when not Needs Attention.
 * PR reviews lane sits between Attention and Action; omitted when empty.
 */
const SOLO_LANES = [
  { id: 'attention', title: 'Needs Attention', hint: 'Due soon or high urgency' },
  {
    id: 'pr-reviews',
    title: 'Quick reviews (1-day)',
    hint: 'Subtasks where you block others (PR, RA, Copy, …) — not WF / Prod Val / Translations — 1 business day',
    omitIfEmpty: true
  },
  { id: 'action', title: 'My Action Items', hint: 'Yours to work — waiting items stay here unless urgent' },
  { id: 'waiting', title: 'Waiting on Others', hint: 'PR: Jira subtask due today or overdue. Other stages: overdue or due soon. Partner/images: while craft is open and comments still block.' }
];
const DUE_SOON_DAYS = 2;
/** Subtask Jira due within this many business days → Waiting nudge (non-PR stages). */
const SUBTASK_DUE_SOON_DAYS = 2;
const ATTENTION_SCORE_MIN = 50;
/**
 * Assigned-to-me PR review SLA (business days).
 * Config PR_TURNAROUND covers pipeline timing; this lane uses a fixed 1-day reviewer SLA.
 */
const PR_REVIEW_TURNAROUND_DAYS = 1;

/**
 * Soft red-flag: still with MS, no progress action, this many calendar days
 * after MS handoff (prefer WDW→CONTENT key-change; else CONTENT created).
 */
const MS_CHECKIN_CALENDAR_DAYS = 3;
/** Default MS publish watch window (business days); overridden by Settings → MS publishing light. */
const MS_STALL_DUE_WITHIN_DAYS = 3;

function msPublishWatchDays(){
  const ui = typeof globalThis !== 'undefined' && globalThis.STUDIO_TITAN_UI_CONFIG;
  if(ui && typeof ui.MS_PUBLISH_ALERT_DAYS === 'number' && ui.MS_PUBLISH_ALERT_DAYS >= 0){
    return Math.min(14, Math.floor(ui.MS_PUBLISH_ALERT_DAYS));
  }
  return MS_STALL_DUE_WITHIN_DAYS;
}

/** Calendar (not business) day delta from start → end at midnight. */
function calendarDaysBetween(start, end){
  const a = atMidnight(start), b = atMidnight(end);
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function msSoloKeySet(data){
  const set = new Set();
  ((data && data.msSoloTickets) || []).forEach(t => {
    if(t && t.key) set.add(t.key);
  });
  return set;
}

function ticketHasRa(ticket){
  if(!ticket) return false;
  if(ticket.hasRa === true) return true;
  if(ticket.hasRa === false) return false;
  return (ticket.subtasks || []).some(st => st && st.type === 'RA');
}

/** MS portfolio — Prod Validation subtask (typed PRODVAL or summary contains "prod"). */
function subtaskSummaryIndicatesProd(summary){
  if(!summary) return false;
  return /prod/i.test(String(summary));
}

function ticketHasProdValSubtask(ticket){
  if(!ticket) return false;
  return (ticket.subtasks || []).some(st => {
    if(!st) return false;
    if(st.type === 'PRODVAL') return true;
    return subtaskSummaryIndicatesProd(st.summary);
  });
}

/**
 * Parent statuses still on the starting line (CONTENT / MS portfolio).
 * Matches historical Studio Titan naming: Not Started, Open, To Do, Backlog.
 */
const CONTENT_START_STATUSES = ['Not Started', 'Open', 'To Do', 'Backlog'];

function normalizeStatusName(status){
  return String(status || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isContentStartStatus(status){
  const n = normalizeStatusName(status);
  return CONTENT_START_STATUSES.some(s => normalizeStatusName(s) === n);
}

function ticketHasAnySubtask(ticket){
  if(!ticket) return false;
  if(ticket.hasSubtasks === true) return true;
  if(ticket.hasSubtasks === false) return false;
  return (ticket.subtasks || []).length > 0;
}

/**
 * CONTENT portfolio progress chips (Owned by Managed Services only).
 * Independent lights — each met stage lights green (not mutually exclusive):
 *   Status  — parent left start statuses (Not Started / Open / To Do / Backlog)
 *   Subtask — any subtask exists
 *   RA      — RA subtask exists
 *   Prod    — Prod Validation subtask (summary contains "prod" or PRODVAL type)
 * Portfolio stays unscored — chips only.
 */
function contentMotionState(ticket){
  const statusMoved = !isContentStartStatus(ticket && ticket.status);
  const hasSub = ticketHasAnySubtask(ticket);
  const hasRa = ticketHasRa(ticket);
  const hasProdVal = ticketHasProdValSubtask(ticket);
  const reasons = [];
  if(statusMoved) reasons.push('Status moved');
  if(hasSub) reasons.push('Subtask created');
  if(hasRa) reasons.push('RA created');
  if(hasProdVal) reasons.push('Prod Validation subtask');
  const litCount = (statusMoved ? 1 : 0) + (hasSub ? 1 : 0) + (hasRa ? 1 : 0) + (hasProdVal ? 1 : 0);
  // Legacy highest-wins position kept for callers that still read it.
  let position = 0;
  if(hasProdVal) position = 4;
  else if(hasRa) position = 3;
  else if(hasSub) position = 2;
  else if(statusMoved) position = 1;
  return {
    position,
    litCount,
    reasons,
    statusMoved,
    hasSub,
    hasRa,
    hasProdVal,
    stages: { status: statusMoved, subtask: hasSub, ra: hasRa, prodVal: hasProdVal },
    inMotion: litCount > 0
  };
}

/** Any progress stage lit (≥1) counts as MS action — clears soft red flag. */
function hasMsProgressAction(ticket){
  const motion = contentMotionState(ticket);
  return !!(motion && motion.inMotion);
}

/**
 * Resolve MS handoff clock start.
 * Prefer changelog Key change WDW-* → CONTENT-*; else CONTENT created date.
 */
function resolveMsHandoff(ticket){
  if(!ticket) return null;
  if(ticket.handoffDate){
    return {
      date: ticket.handoffDate,
      source: ticket.handoffSource || 'key-change'
    };
  }
  if(ticket.createdDate){
    return {
      date: ticket.createdDate,
      source: 'created-fallback'
    };
  }
  return null;
}

/** CONTENT still with Managed Services — not yet MS Solo (assignee=you + RA). */
function isStillWithManagedServices(ticket, msSoloKeys){
  if(!ticket || !ticket.key || !String(ticket.key).toUpperCase().startsWith('CONTENT-')) return false;
  if(msSoloKeys && msSoloKeys.has(ticket.key)) return false;
  return true;
}

/**
 * Soft red flag: 3 calendar days after MS handoff, still with MS, no progress action.
 * Light signal only — never Needs Attention.
 */
function isMsCheckinSoft(ticket, msSoloKeys){
  if(!isStillWithManagedServices(ticket, msSoloKeys)) return false;
  if(hasMsProgressAction(ticket)) return false;
  const handoff = resolveMsHandoff(ticket);
  if(!handoff || !handoff.date) return false;
  const ageCal = calendarDaysBetween(atMidnight(handoff.date), todayMid());
  return ageCal >= MS_CHECKIN_CALENDAR_DAYS;
}

function msStallBusinessDaysUntilDue(ticket){
  if(!ticket || !ticket.dueDate) return null;
  return businessDaysBetween(todayMid(), atMidnight(ticket.dueDate));
}

/**
 * Hard MS publish watch: parent due ≤3 business days away (or overdue), still with MS.
 * Inject into Needs Attention — no Solo pipeline scoring.
 */
function isMsStallHard(ticket, msSoloKeys){
  if(!isStillWithManagedServices(ticket, msSoloKeys)) return false;
  if(!ticket.dueDate) return false;
  const daysUntilDue = msStallBusinessDaysUntilDue(ticket);
  if(typeof daysUntilDue !== 'number' || !Number.isFinite(daysUntilDue)) return false;
  return daysUntilDue <= msPublishWatchDays();
}

function msStallReason(ticket){
  if(!ticket || !ticket.dueDate) return 'MS stall';
  const days = msStallBusinessDaysUntilDue(ticket);
  const within = msPublishWatchDays();
  if(typeof days !== 'number') return 'MS stall';
  if(days < 0) return 'Past due — still with MS';
  if(days <= within) return 'Due soon — still with MS';
  return 'MS stall';
}

function msStallCalendarDueLabel(ticket){
  if(!ticket || !ticket.dueDate) return '—';
  const days = msStallBusinessDaysUntilDue(ticket);
  if(typeof days !== 'number') return '—';
  if(days === 0) return 'Today';
  if(days < 0) return Math.abs(days) + 'bd overdue';
  return 'In ' + days + 'bd';
}

function collectMsCheckinTickets(data){
  const msSoloKeys = msSoloKeySet(data);
  return ((data && data.contentTickets) || []).filter(t =>
    !isDlrWebAppShopsAssistTicket(t) && isMsCheckinSoft(t, msSoloKeys));
}

/** Hard stalls from CONTENT portfolio minus MS Solo — sorted by business days until due. */
function collectMsStallTickets(data){
  const msSoloKeys = msSoloKeySet(data);
  return ((data && data.contentTickets) || [])
    .filter(t => !isDlrWebAppShopsAssistTicket(t) && isMsStallHard(t, msSoloKeys))
    .slice()
    .sort((a, b) => {
      const da = msStallBusinessDaysUntilDue(a);
      const db = msStallBusinessDaysUntilDue(b);
      const na = typeof da === 'number' ? da : Number.POSITIVE_INFINITY;
      const nb = typeof db === 'number' ? db : Number.POSITIVE_INFINITY;
      if(na !== nb) return na - nb;
      return String(a.key || '').localeCompare(String(b.key || ''));
    });
}

function isCurrentOpenSubtask(st, model){
  if(!st || !model || !model.currentOpen || model.currentOpen.missing) return false;
  const cos = model.currentOpen.subtask;
  return !!(cos && st.key === cos.key);
}

/** Subtasks that can wait — never quick-review (you are not blocking others). */
const QUICK_REVIEW_EXCLUDED_TYPES = ['TRANSLATIONS', 'PRODVAL', 'WF'];

/**
 * Quick-review lane: open subtasks assigned to you where your delay blocks others.
 * Excludes Translations. PR always qualifies. On Solo pool, skip current pipeline stage (Action).
 */
function qualifiesQuickReviewSubtask(st, model, inSoloPool){
  if(!st || st.status === 'Closed' || st.assigneeIsCurrentUser !== true) return false;
  if(st.type && QUICK_REVIEW_EXCLUDED_TYPES.indexOf(st.type) >= 0) return false;
  if(st.type === 'PR') return true;
  if(inSoloPool && isCurrentOpenSubtask(st, model)) return false;
  return true;
}

function soloPoolKeySet(data){
  const set = new Set();
  ((data && data.activeTickets) || []).forEach(t => { if(t && t.key) set.add(t.key); });
  ((data && data.msSoloTickets) || []).forEach(t => { if(t && t.key) set.add(t.key); });
  return set;
}

/** Open quick-review subtask assigned to the current user (peer / bounce-back). */
function findOpenQuickReviewAssignedToMe(ticket, model, inSoloPool){
  if(!ticket) return null;
  const open = (ticket.subtasks || []).filter(st =>
    qualifiesQuickReviewSubtask(st, model, inSoloPool)
  );
  if(!open.length) return null;
  return open.slice().sort((a, b) => {
    const ta = a.createdDate ? atMidnight(a.createdDate).getTime() : Number.POSITIVE_INFINITY;
    const tb = b.createdDate ? atMidnight(b.createdDate).getTime() : Number.POSITIVE_INFINITY;
    if(ta !== tb) return ta - tb;
    return String(a.key || '').localeCompare(String(b.key || ''));
  })[0];
}

function prReviewExpectedBy(prSubtask){
  if(!prSubtask || !prSubtask.createdDate) return null;
  return addBusinessDays(atMidnight(prSubtask.createdDate), PR_REVIEW_TURNAROUND_DAYS);
}

/** Business days until (or past) the 1-day PR review SLA. */
function prReviewDaysUntilDue(prSubtask){
  const expected = prReviewExpectedBy(prSubtask);
  if(!expected) return null;
  return businessDaysBetween(todayMid(), expected);
}

function quickReviewStageLabel(st){
  return (st && st.type && (STAGE_LABELS[st.type] || st.type)) || 'Review';
}

function prReviewReason(reviewSubtask){
  const stage = quickReviewStageLabel(reviewSubtask);
  const days = prReviewDaysUntilDue(reviewSubtask);
  if(days == null) return stage + ' assigned to you — review (1-day SLA)';
  if(days < 0) return stage + ' review overdue · ' + Math.abs(days) + 'd past 1-day SLA';
  if(days === 0) return stage + ' review due today · 1-day turnaround';
  return stage + ' review due in ' + days + 'd · 1-day turnaround';
}

function prReviewDueLabel(prSubtask){
  const days = prReviewDaysUntilDue(prSubtask);
  if(days == null) return '—';
  if(days === 0) return 'Today';
  if(days < 0) return Math.abs(days) + 'd overdue';
  return 'In ' + days + 'd';
}

/**
 * Parents with an open quick-review subtask assigned to current user.
 * Source: active + msSolo + CONTENT portfolio + prReviewTickets inject.
 * Sorted by review SLA urgency (most overdue / soonest first).
 */
function collectPrReviewTickets(tickets, data){
  const soloKeys = soloPoolKeySet(data);
  const seen = new Set();
  const list = [];
  (tickets || []).forEach(t => {
    if(!t || !t.key || seen.has(t.key)) return;
    const model = buildStageModel(t);
    const inSoloPool = soloKeys.has(t.key);
    const review = findOpenQuickReviewAssignedToMe(t, model, inSoloPool);
    if(!review) return;
    seen.add(t.key);
    list.push({ t, pr: review, daysUntilReviewDue: prReviewDaysUntilDue(review) });
  });
  return list.sort((a, b) => {
    const da = typeof a.daysUntilReviewDue === 'number' ? a.daysUntilReviewDue : Number.POSITIVE_INFINITY;
    const db = typeof b.daysUntilReviewDue === 'number' ? b.daysUntilReviewDue : Number.POSITIVE_INFINITY;
    if(da !== db) return da - db;
    const ta = a.pr.createdDate ? atMidnight(a.pr.createdDate).getTime() : Number.POSITIVE_INFINITY;
    const tb = b.pr.createdDate ? atMidnight(b.pr.createdDate).getTime() : Number.POSITIVE_INFINITY;
    if(ta !== tb) return ta - tb;
    return String(a.t.key || '').localeCompare(String(b.t.key || ''));
  });
}

function isLaunchProgramTicket(t){
  return !!(t && (t.isLaunchEpic || t.isLaunchMilestone));
}

/** In Focus ticket pool for quick-review lane (incl. CONTENT parents not yet MS Solo). */
function prReviewSourceTickets(data){
  const out = [];
  const seen = new Set();
  function add(list){
    (list || []).forEach(t => {
      if(!t || !t.key || seen.has(t.key)) return;
      if(isLaunchProgramTicket(t)) return;
      seen.add(t.key);
      out.push(t);
    });
  }
  add((data && data.activeTickets) || []);
  add((data && data.msSoloTickets) || []);
  add((data && data.prReviewTickets) || []);
  add((data && data.contentTickets) || []);
  return out;
}

/** Blocker “why” labels for Waiting nudge cards (standup rule 5). */
const BLOCKER_WHY = {
  RA: 'RA approval sitting with someone else',
  COPY: 'Copy needed from assignee',
  MEDIA: 'Media / assets needed from assignee',
  ALTTEXT: 'Alt text waiting on assignee',
  PR: 'Peer review pending',
  WF: 'Workflow unlock pending',
  PRODVAL: 'Prod validation pending',
  TRANSLATIONS: 'In progress'
};

function isOpenStageWithOtherAssignee(model){
  return !!(model.currentOpen && !model.currentOpen.missing &&
    model.currentOpen.subtask && model.currentOpen.subtask.assigneeIsCurrentUser === false);
}

/**
 * Subtask waiting counts for nudges only on Jira due (never Config expected-by).
 * PR: due today or overdue (daysUntilDue <= 0). Other stages: overdue or due soon.
 * Config expectedBy stays in scoring/checkpoints only — not Waiting eligibility or nudge copy.
 */
function subtaskWaitNudgeReasons(model){
  if(!isOpenStageWithOtherAssignee(model)) return null;
  const co = model.currentOpen;
  const st = co.subtask;
  const today = todayMid();
  const reasons = [];

  if(st.dueDate){
    const daysUntilSubDue = businessDaysBetween(today, atMidnight(st.dueDate));
    if(daysUntilSubDue < 0) reasons.push('subtask_overdue');
    else if(co.type === 'PR' && daysUntilSubDue === 0) reasons.push('subtask_due_today');
    else if(co.type !== 'PR' && daysUntilSubDue <= SUBTASK_DUE_SOON_DAYS){
      reasons.push('subtask_due_soon');
    }
  }

  if(!reasons.length) return null;
  return { type: co.type, reasons };
}

function isNudgeWorthySubtaskWait(model){
  return subtaskWaitNudgeReasons(model) != null;
}

function formatSubtaskWaitWhy(model, reasons){
  const st = model.currentOpen && model.currentOpen.subtask;
  const parts = [];
  if(reasons.indexOf('subtask_overdue') >= 0 && st && st.dueDate){
    parts.push('subtask due ' + fmtDate(st.dueDate) + ' (overdue)');
  } else if(reasons.indexOf('subtask_due_today') >= 0 && st && st.dueDate){
    parts.push('subtask due ' + fmtDate(st.dueDate) + ' (today)');
  } else if(reasons.indexOf('subtask_due_soon') >= 0 && st && st.dueDate){
    parts.push('subtask due ' + fmtDate(st.dueDate) + ' (soon)');
  }
  return parts.join(' · ') || 'Pending with someone else';
}

function commentSignalsOf(ticket){
  return (ticket && ticket.commentSignals) || null;
}

/** Partner / image comment nudges only while craft stages are still open (not PR/WF and beyond). */
function imagesCommentStillRelevant(model){
  const co = model && model.currentOpen;
  if(!co) return false;
  const preMediaTypes = ['RA', 'COPY', 'MEDIA', 'ALTTEXT'];
  if(preMediaTypes.indexOf(co.type) >= 0) return true;
  if(co.missing && preMediaTypes.indexOf(co.type) >= 0) return true;
  return false;
}

/** True when recent comments say we're blocked / waiting on someone else. */
function isWaitingOnComments(model, ticket){
  const sig = commentSignalsOf(ticket);
  if(!sig || !sig.waitingOnOthers) return false;
  if(sig.waitingOnImages || sig.waitingOnPartnerAssets){
    return imagesCommentStillRelevant(model);
  }
  return true;
}

/**
 * Partner owes images/assets before Media handoff — Partner field set + comment signal.
 */
function isWaitingOnPartnerAssets(ticket, model){
  const sig = commentSignalsOf(ticket);
  if(!(ticket && ticket.partner && sig && sig.waitingOnPartnerAssets)) return false;
  return imagesCommentStillRelevant(model);
}

function isWaitingOnOthers(model, ticket){
  return isNudgeWorthySubtaskWait(model) || isWaitingOnComments(model, ticket);
}

/** True when scoring / pipeline timing says this ticket Needs Attention. */
function meetsNeedsAttention(scoring){
  if(!scoring) return false;
  const dueSoon = typeof scoring.daysUntilDue === 'number' && scoring.daysUntilDue <= DUE_SOON_DAYS;
  const highScore = typeof scoring.score === 'number' && scoring.score >= ATTENTION_SCORE_MIN;
  return dueSoon || highScore;
}

/**
 * Primary Solo lane — urgency (Needs Attention) wins over Waiting; Waiting wins over Action.
 * Membership for dual-list rendering uses soloLanesForTicket.
 */
function classifySoloLane(ticket, model, scoring){
  if(meetsNeedsAttention(scoring)) return 'attention';
  if(isWaitingOnOthers(model, ticket)) return 'waiting';
  return 'action';
}

/**
 * All Solo sections a ticket should appear in.
 * - Needs Attention + Waiting: dual list (urgency + nudge)
 * - Waiting only (not urgent): dual list into Action
 * - Needs Attention alone: Attention only (not duplicated into Action)
 */
function soloLanesForTicket(ticket, model, scoring){
  const attention = meetsNeedsAttention(scoring);
  const waiting = isWaitingOnOthers(model, ticket);
  if(attention && waiting) return ['attention', 'waiting'];
  if(attention) return ['attention'];
  if(waiting) return ['waiting', 'action'];
  return ['action'];
}

function firstNameFromDisplay(name){
  if(!name) return 'there';
  const part = String(name).trim().split(/\s+/)[0];
  return part || 'there';
}

function dueLabelFromScoring(scoring){
  let dueLabel = '—';
  if(scoring && typeof scoring.daysUntilDue === 'number'){
    if(scoring.daysUntilDue === 0) dueLabel = 'Today';
    else if(scoring.daysUntilDue < 0) dueLabel = Math.abs(scoring.daysUntilDue) + 'd overdue';
    else dueLabel = 'In ' + scoring.daysUntilDue + 'd';
  }
  return dueLabel;
}

/** Pipe summaries: Confidential | WDW | Dine | {park} | {location} | Content Updates */
const NUDGE_PRODUCT_LINE = /^(dine|entertainment|eec|destinations|content)$/i;
const NUDGE_WORK_TYPE_TAIL = /^(content updates?|content changes?|launch updates?|updates?)$/i;
const NUDGE_PARK_HINT = /park|magic kingdom|epcot|hollywood|animal kingdom|disney springs|boardwalk|resort/i;

function formatParkShort(park){
  return String(park || '').replace(/\s+Park\s*$/i, '').trim();
}

function locationFromSummary(summary){
  const raw = String(summary || '').trim();
  if(!raw) return { location: 'this location', parkShort: '' };
  if(raw.indexOf('|') < 0) return { location: raw, parkShort: '' };

  let parts = raw.split('|').map(s => s.trim()).filter(Boolean);
  parts = parts.filter(p => !/^confidential$/i.test(p) && !/^wdw$/i.test(p) && !/^dlr$/i.test(p));
  parts = parts.filter(p => !NUDGE_PRODUCT_LINE.test(p));

  let location = '';
  let parkShort = '';
  if(parts.length >= 2 && NUDGE_WORK_TYPE_TAIL.test(parts[parts.length - 1])){
    location = parts[parts.length - 2];
    if(parts.length >= 3 && NUDGE_PARK_HINT.test(parts[parts.length - 3])){
      parkShort = formatParkShort(parts[parts.length - 3]);
    }
  } else if(parts.length){
    location = parts[parts.length - 1];
    if(parts.length >= 2 && NUDGE_PARK_HINT.test(parts[parts.length - 2])){
      parkShort = formatParkShort(parts[parts.length - 2]);
    }
  }
  if(!location) location = raw;
  return { location, parkShort };
}

function locationPhraseFromSummary(summary){
  const loc = locationFromSummary(summary);
  if(loc.parkShort) return loc.location + ' (' + loc.parkShort + ')';
  return loc.location;
}

function askForStage(type){
  const map = {
    RA: 'approve the RA',
    COPY: 'finish copy',
    MEDIA: 'provide media/assets',
    ALTTEXT: 'complete alt text',
    PR: 'complete peer review',
    WF: 'unlock workflow',
    PRODVAL: 'complete prod validation',
    TRANSLATIONS: 'complete translations'
  };
  return map[type] || 'take the next step on this ticket';
}

function nudgeDeadlinePhrase(subDueDate, reasons){
  if(!subDueDate) return null;
  const today = todayMid();
  const fmt = fmtDate(subDueDate);
  const days = businessDaysBetween(today, atMidnight(subDueDate));
  if(reasons && reasons.indexOf('subtask_overdue') >= 0){
    return { text: 'was due ' + fmt, overdue: true };
  }
  if(days === 0) return { text: 'by end of day today (' + fmt + ')', overdue: false };
  if(days === 1) return { text: 'by tomorrow (' + fmt + ')', overdue: false };
  return { text: 'by ' + fmt, overdue: false };
}

function nudgeParentTrackPhrase(parentDueFmt){
  if(!parentDueFmt || parentDueFmt === '—') return '';
  return ' That keeps us on track for the ' + parentDueFmt + ' parent due date.';
}

function nudgeKeySuffix(ticketKey){
  return ticketKey ? ' ' + ticketKey + '. Thank you.' : ' Thank you.';
}

function buildSubtaskNudgeText(opts){
  const first = opts.first;
  const ask = askForStage(opts.stageType);
  const loc = opts.locPhrase;
  const key = nudgeKeySuffix(opts.ticketKey);
  const parentTrack = nudgeParentTrackPhrase(opts.parentDueFmt);
  const dl = nudgeDeadlinePhrase(opts.subDueDate, opts.reasons);
  const sig = opts.sig;

  if(sig && sig.waitingOnImages){
    const when = dl && !dl.overdue ? ' ' + dl.text : ' as soon as you can';
    return 'Hi ' + first + ', for ' + loc + ', we still need images/assets before Media can finish. Could you also ' +
      ask + when + '?' + parentTrack + key;
  }
  if(sig && sig.dateAdjusted){
    return 'Hi ' + first + ', for ' + loc + ', the due date was adjusted. Could you ' + ask +
      (opts.parentDueFmt && opts.parentDueFmt !== '—' ? ' so we stay on track for the ' + opts.parentDueFmt + ' parent due date' : '') +
      '?' + key;
  }
  if(dl && dl.overdue){
    let msg = 'Hi ' + first + ', ' + ask + ' for ' + loc + ' ' + dl.text + ' and we\'re still blocked. Could you take a look as soon as you can?';
    if(opts.parentDueFmt && opts.parentDueFmt !== '—') msg += ' Parent is due ' + opts.parentDueFmt + '.';
    return msg + key;
  }
  const when = dl ? ' ' + dl.text : '';
  return 'Hi ' + first + ', could you ' + ask + ' for ' + loc + when + '?' + parentTrack + key;
}

function buildPartnerAssetsNudgeText(first, locPhrase, ticketKey, parentDueFmt, sig){
  const dl = parentDueFmt && parentDueFmt !== '—' ? ' by ' + parentDueFmt : '';
  let msg = 'Hi ' + first + ', could you share images/assets for ' + locPhrase + dl + ' so we can move to Media?';
  if(sig && sig.dateAdjusted) msg = 'Hi ' + first + ', the due date was adjusted. Could you share images/assets for ' + locPhrase + dl + ' so we can move to Media?';
  return msg + nudgeKeySuffix(ticketKey);
}

function buildCommentWaitNudgeText(first, locPhrase, focus, ticketKey, parentDueFmt){
  const due = parentDueFmt && parentDueFmt !== '—' ? ' by ' + parentDueFmt : '';
  return 'Hi ' + first + ', for ' + locPhrase + ', we\'re still waiting on ' + focus + due +
    '. Could you share an ETA?' + nudgeKeySuffix(ticketKey);
}

/**
 * Ready-to-send Waiting nudge payload for a ticket already in the waiting lane.
 * Returns null when the ticket is not blocked on someone else.
 * Partner + waiting-on-images comments → nudge aimed at Partner (not Media yet).
 */
function buildWaitingNudge(ticket, model, scoring){
  if(!isWaitingOnOthers(model, ticket)) return null;

  const dueLabel = dueLabelFromScoring(scoring);
  const dueFmt = fmtDate(ticket.dueDate);
  const summary = (ticket.summary || '').trim() || ticket.key;
  const locPhrase = locationPhraseFromSummary(summary);
  const sig = commentSignalsOf(ticket);

  // Partner owes assets — prefer Partner-oriented nudge over Media subtask assignee.
  if(isWaitingOnPartnerAssets(ticket, model)){
    const partnerName = ticket.partner;
    const first = firstNameFromDisplay(partnerName);
    let why = 'Waiting on images/assets from Partner before Media handoff';
    if(sig && sig.dateAdjusted) why += ' · due date adjusted';
    const nudgeText = buildPartnerAssetsNudgeText(first, locPhrase, ticket.key, dueFmt, sig);
    return {
      blockerType: 'Partner assets',
      blockerWhy: why,
      assigneeName: partnerName,
      dueLabel,
      dueFmt,
      openDays: null,
      nudgeText,
      subtaskKey: null,
      stageType: 'PARTNER'
    };
  }

  const subtaskWait = subtaskWaitNudgeReasons(model);
  if(subtaskWait){
    const co = model.currentOpen;
    const st = co.subtask;
    const type = subtaskWait.type;
    const reasons = subtaskWait.reasons;
    const blockerType = STAGE_LABELS[type] || type || 'Blocker';
    let blockerWhy = BLOCKER_WHY[type] || (blockerType + ' pending with someone else');
    blockerWhy += ' · ' + formatSubtaskWaitWhy(model, reasons);
    if(sig && sig.waitingOnImages) blockerWhy += ' · comments mention waiting on images/assets';
    else if(sig && sig.dateAdjusted) blockerWhy += ' · comments mention due date adjusted';
    const assigneeName = st.assigneeName || 'Unassigned';
    const today = todayMid();
    const openDays = st.createdDate != null ? businessDaysBetween(atMidnight(st.createdDate), today) : null;
    const first = firstNameFromDisplay(st.assigneeName);
    const nudgeText = buildSubtaskNudgeText({
      first,
      stageType: type,
      locPhrase,
      ticketKey: ticket.key,
      subDueDate: st.dueDate || null,
      reasons,
      parentDueFmt: dueFmt,
      sig
    });
    return {
      blockerType,
      blockerWhy,
      assigneeName,
      dueLabel,
      dueFmt,
      openDays,
      nudgeText,
      subtaskKey: st.key || null,
      stageType: type
    };
  }

  // Comment-only waiting (no subtask assignee blocker).
  let blockerType = 'Waiting';
  let blockerWhy = 'Blocked per recent comment';
  let nudgeFocus = 'this item';
  if(sig && sig.waitingOnImages){
    blockerType = 'Images / assets';
    blockerWhy = 'Waiting on images/assets (from comments)';
    nudgeFocus = 'images/assets';
  } else if(sig && sig.dateAdjusted){
    blockerType = 'Date change';
    blockerWhy = 'Due date adjusted (from comments)';
    nudgeFocus = 'the adjusted due date';
  }
  if(sig && sig.matchSnippet){
    blockerWhy += ' — "' + sig.matchSnippet.slice(0, 80) + (sig.matchSnippet.length > 80 ? '…' : '') + '"';
  }
  const who = ticket.partner || 'there';
  const first = firstNameFromDisplay(who);
  const nudgeText = buildCommentWaitNudgeText(first, locPhrase, nudgeFocus, ticket.key, dueFmt);

  return {
    blockerType,
    blockerWhy,
    assigneeName: ticket.partner || 'Someone else',
    dueLabel,
    dueFmt,
    openDays: null,
    nudgeText,
    subtaskKey: null,
    stageType: 'COMMENT'
  };
}

function isoDate(d){
  const x = atMidnight(d);
  const y = x.getFullYear();
  const m = String(x.getMonth() + 1).padStart(2, '0');
  const day = String(x.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function openSubtask(type, dueDate){
  return { type, status: 'Open', dueDate: dueDate ? isoDate(dueDate) : null, createdDate: isoDate(addBusinessDays(todayMid(), -10)), assigneeIsCurrentUser: true };
}

/** Synthetic tickets — asserts plan-aware scoring invariants. */
function runPrioritizeFixtures(){
  const today = todayMid();
  const fail = msg => { throw new Error('prioritize fixture: ' + msg); };

  const parentDueFar = addBusinessDays(today, 11);
  const day0Old = addBusinessDays(today, -15);
  const craftDueFar = parentDueFar;

  const scheduledFar = {
    key: 'FIX-1',
    priority: '1 - Critical',
    createdDate: isoDate(day0Old),
    dueDate: isoDate(parentDueFar),
    subtasks: [
      { type: 'RA', status: 'Open', description: '[x] Copy needed\n[x] Media needed', createdDate: isoDate(day0Old), assigneeIsCurrentUser: true },
      openSubtask('COPY', craftDueFar),
      openSubtask('MEDIA', craftDueFar)
    ]
  };
  const m1 = buildStageModel(scheduledFar);
  const s1 = computeScore(scheduledFar, m1);
  if(m1.stageGap > 1) fail('scheduled craft far out: stageGap expected ≤1, got ' + m1.stageGap);
  if(s1.score >= 75) fail('scheduled craft far out: score expected <75, got ' + s1.score);

  const overlooked = {
    key: 'FIX-2',
    priority: '3 - Medium',
    createdDate: isoDate(day0Old),
    dueDate: isoDate(parentDueFar),
    subtasks: [
      { type: 'RA', status: 'Open', description: '[x] Copy needed\n[x] Media needed', createdDate: isoDate(day0Old), assigneeIsCurrentUser: true }
    ]
  };
  const m2 = buildStageModel(overlooked);
  if(m2.stageGap < 2) fail('no craft scheduled: stageGap expected ≥2, got ' + m2.stageGap);

  const craftDuePast = addBusinessDays(today, -1);
  const overdueCraft = {
    key: 'FIX-3',
    priority: '3 - Medium',
    createdDate: isoDate(day0Old),
    dueDate: isoDate(parentDueFar),
    subtasks: [
      { type: 'RA', status: 'Open', description: '[x] Copy needed', createdDate: isoDate(day0Old), assigneeIsCurrentUser: true },
      openSubtask('COPY', craftDuePast)
    ]
  };
  const m3 = buildStageModel(overdueCraft);
  if(m3.stageGap < 2) fail('craft overdue: stageGap expected ≥2, got ' + m3.stageGap);

  const msSolo = {
    key: 'FIX-4',
    scoringProfile: 'ms',
    createdDate: isoDate(day0Old),
    dueDate: isoDate(parentDueFar),
    subtasks: [
      { type: 'RA', status: 'Open', createdDate: isoDate(day0Old), assigneeIsCurrentUser: true }
    ]
  };
  const m4 = buildStageModel(msSolo);
  const raCloseCp = m4.checkpoints.find(c => c.key === 'RA closed');
  const expectedRaMs = addBusinessDays(day0Old, BIZ.RA_CLOSE_BY).getTime();
  if(!raCloseCp || raCloseCp.expectedBy.getTime() !== expectedRaMs){
    fail('MS solo: RA close expectedBy should remain day0+RA_CLOSE_BY');
  }

  const loc = locationFromSummary(
    'Confidential | WDW | Dine | Magic Kingdom Park | Columbia Harbour House | Content Updates'
  );
  if(loc.location !== 'Columbia Harbour House' || loc.parkShort !== 'Magic Kingdom'){
    fail('locationFromSummary: expected Columbia Harbour House / Magic Kingdom, got ' + JSON.stringify(loc));
  }

  const craftBlockedNearDue = {
    key: 'FIX-5',
    priority: '3 - Medium',
    createdDate: isoDate(day0Old),
    dueDate: isoDate(addBusinessDays(today, 9)),
    subtasks: [
      { type: 'RA', status: 'Open', description: '[x] Copy needed\n[x] Media needed\n[x] Alt text needed', createdDate: isoDate(day0Old), assigneeIsCurrentUser: true },
      { type: 'COPY', status: 'Closed', createdDate: isoDate(day0Old), assigneeIsCurrentUser: true },
      { type: 'MEDIA', status: 'In Progress', createdDate: isoDate(day0Old), assigneeIsCurrentUser: false },
      { type: 'ALTTEXT', status: 'Open', createdDate: isoDate(day0Old), assigneeIsCurrentUser: false }
    ]
  };
  const m5 = buildStageModel(craftBlockedNearDue);
  const s5 = computeScore(craftBlockedNearDue, m5);
  if(s5.publishCraftBump !== PUBLISH_CRAFT_RISK_BUMP) fail('craft bump expected ' + PUBLISH_CRAFT_RISK_BUMP);
  if(s5.dueUrgency !== DUE_URGENCY_BY_DAYS[9]) fail('9bd due urgency expected ' + DUE_URGENCY_BY_DAYS[9]);
  if(s5.score < 45) fail('craft blocked @9bd: score expected ≥45, got ' + s5.score);

  return { ok: true, cases: 6 };
}

if(typeof module === 'object' && module.exports){
  module.exports = {
    buildStageModel,
    computeScore,
    runPrioritizeFixtures,
    buildWaitingNudge,
    locationFromSummary,
    locationPhraseFromSummary,
    classifySubtaskType,
    isDlrWebAppShopsAssistTicket,
    summaryIndicatesAltText,
    parseLeadingSubtaskSegment,
    subtaskDisplayLabel,
    compareScoredSoloItems,
    dueUrgencyScore,
    publishCraftRiskBump,
    BIZ,
    DEFAULT_BIZ,
    RA_CRAFT_BUFFER
  };
}
