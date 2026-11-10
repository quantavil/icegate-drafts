function parseSubject(subject) {
  subject = subject.replace(/\s+/g, ' ').trim();
  let m = /^Electronic\s+(Final LEO|eGatepass)\s+copy of SB for Shipping Bill No\s*(\d{7})\s*Dt\s*(\d{8})/i.exec(subject);
  if (m) return {kind:'SB',bill:m[2],date:m[3],type:/leo/i.test(m[1]) ? 'LEO' : 'Gatepass'};
  // Import (Bill of Entry) mail; "first copy" is accepted only here, SB first copy stays ignored.
  m = /^Electronic\s+(first|Final OOC|eGatepass)\s+copy of BoE for Bill of Entry No\s*(\d{7})\s*Dt\s*(\d{8})/i.exec(subject);
  return m ? {kind:'BoE',bill:m[2],date:m[3],type:/ooc/i.test(m[1]) ? 'OOC' : /first/i.test(m[1]) ? 'first' : 'Gatepass'} : null;
}
function chooseThread(threads) {
  return threads.slice().sort((a,b) => b.count-a.count || b.time-a.time || a.id.localeCompare(b.id))[0] || null;
}
function activeHour(hour) { return hour >= 11 && hour < 22; }

const ICEGATE_SENDER = 'noreply@icegate.gov.in';
const STATE_PREFIX = 'icegate-thread-';

// Call once to start processing new mail. Existing mail is not backfilled.
function installAutomation() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('icegate-start')) props.setProperty('icegate-start', String(Date.now()));
  for (const trigger of ScriptApp.getProjectTriggers()) {
    if (trigger.getHandlerFunction() === 'checkIcegate') ScriptApp.deleteTrigger(trigger);
  }
  ScriptApp.newTrigger('checkIcegate').timeBased().everyMinutes(1).create();
}
function stopAutomation() {
  for (const trigger of ScriptApp.getProjectTriggers()) {
    if (trigger.getHandlerFunction() === 'checkIcegate') ScriptApp.deleteTrigger(trigger);
  }
}
function checkIcegate() {
  if (!activeHour(Number(Utilities.formatDate(new Date(), 'Asia/Kolkata', 'H')))) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try { processNewIcegate_(); } finally { lock.releaseLock(); }
}
function processNewIcegate_() {
  const props = PropertiesService.getScriptProperties();
  const start = Number(props.getProperty('icegate-start'));
  if (!start) throw new Error('Run installAutomation first');
  const now = Date.now();
  const cursor = Math.max(start, Number(props.getProperty('icegate-cursor') || start));
  const query = 'from:' + ICEGATE_SENDER + ' {subject:LEO subject:eGatepass subject:BoE} after:' + (Math.floor(cursor / 1000) - 1) + ' has:attachment';
  const all = props.getProperties();
  const pending = JSON.parse(all['icegate-pending'] || '{}');
  const ids = new Set(Object.keys(pending).filter(id => pending[id] <= now));
  let pageToken;
  do {
    const path = 'messages?maxResults=100&q=' + encodeURIComponent(query) + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const page = api_('get', path);
    for (const msg of (page.messages || [])) {
      if (!all['done-' + msg.id] && (!pending[msg.id] || pending[msg.id] <= now)) ids.add(msg.id);
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  for (const id of ids) {
    const key = 'done-' + id;
    if (pending[id] && pending[id] > now) continue;
    if (all[key]) { delete pending[id]; continue; }
    let info;
    try {
      const msg = GmailApp.getMessageById(id);
      if (msg.getDate().getTime() < start || !/^\s*(?:[^<]*<)?noreply@icegate\.gov\.in>?\s*$/i.test(msg.getFrom())) { delete pending[id]; continue; }
      info = parseSubject(msg.getSubject());
      if (!info) { delete pending[id]; continue; }
      handleMessage_(msg, info, props);
      props.setProperty(key, String(now));
      delete pending[id];
    } catch (err) {
      // A permanently deleted message must not block other pending messages.
      let missing = false;
      if (!info) {
        try { missing = !api_('get', 'messages/' + encodeURIComponent(id) + '?format=minimal', null, true); } catch (_) {}
      }
      if (missing) { delete pending[id]; continue; }
      pending[id] = now + 15 * 60 * 1000;
      console.error('Could not prepare ' + (info ? info.type + ' for ' + label_(info) + info.bill : 'ICEGATE message ' + id) + ': ' + err.message);
    }
  }
  props.setProperty('icegate-pending', JSON.stringify(pending));
  props.setProperty('icegate-cursor', String(Math.max(start, now - 3600000)));
  if (now - Number(props.getProperty('icegate-cleaned') || 0) > 86400000) {
    for (const k of Object.keys(all)) {
      if (k.startsWith('done-') && now - Number(all[k]) > 3 * 86400000) props.deleteProperty(k);
      if (k.startsWith(STATE_PREFIX) || k.startsWith('bill-')) {
        try { const saved = JSON.parse(all[k]); if (saved.updatedAt && now - saved.updatedAt > 30 * 86400000 && props.getProperty(k) === all[k]) props.deleteProperty(k); } catch (err) { console.error('Invalid saved state: ' + k); }
      }
    }
    props.setProperty('icegate-cleaned', String(now));
  }
}
function label_(info) { return info.kind === 'BoE' ? 'BoE ' : 'SB '; }
function findCustomer_(bill) {
  const own = [Session.getEffectiveUser().getEmail()].concat(GmailApp.getAliases()).map(x => x.toLowerCase());
  const usableSender = message => {
    const address = (message.getFrom().match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [''])[0].toLowerCase();
    return address && address !== ICEGATE_SENDER && !/no-?reply/i.test(address);
  };
  const billPattern = new RegExp('(^|[^0-9])' + bill + '(?![0-9])');
  let offset = 0, batch; const candidates = [];
  do {
    batch = GmailApp.search('"' + bill + '" newer_than:3m -in:trash -in:spam', offset, 100); offset += batch.length;
    for (const thread of batch) {
      const msgs = thread.getMessages().filter(m => !m.isDraft());
      if (!msgs.some(m => usableSender(m) && billPattern.test(m.getSubject() + '\n' + m.getPlainBody()))) continue;
      const hasCustomer = msgs.some(m => {
        const address = usableSender(m);
        return address && !own.includes(address);
      });
      if (!hasCustomer) continue;
      candidates.push({id:thread.getId(),count:msgs.length,time:thread.getLastMessageDate().getTime()});
    }
  } while (batch.length === 100);
  if (candidates.length) return chooseThread(candidates);

  // Search individual messages so a match cannot come solely from an unrelated
  // ICEGATE message elsewhere in the conversation. Gmail does not expose which
  // part of a message matched; a filename may also be responsible for a hit.
  const query = '"' + bill + '" filename:pdf newer_than:3m -in:trash -in:spam -is:draft';
  const seen = new Set(); let pageToken;
  do {
    const path = 'messages?maxResults=100&q=' + encodeURIComponent(query) + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const page = api_('get', path);
    for (const result of (page.messages || [])) {
      const msg = GmailApp.getMessageById(result.id);
      if (msg.isDraft()) continue;
      if (!usableSender(msg)) continue;
      const thread = msg.getThread(), id = thread.getId();
      if (seen.has(id)) continue;
      seen.add(id);
      const msgs = thread.getMessages().filter(m => !m.isDraft());
      if (!msgs.some(m => {
        const from = usableSender(m);
        return from && !own.includes(from);
      })) continue;
      candidates.push({id, count:msgs.length, time:thread.getLastMessageDate().getTime()});
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return chooseThread(candidates);
}
function api_(method, path, data, allowMissing) {
  const res = UrlFetchApp.fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + path, {
    method, headers:{Authorization:'Bearer ' + ScriptApp.getOAuthToken()},
    contentType:'application/json', payload:data ? JSON.stringify(data) : undefined, muteHttpExceptions:true
  });
  const status = res.getResponseCode();
  if (allowMissing && status === 404) return null;
  if (status < 200 || status >= 300) throw new Error('Gmail API error ' + status + ': ' + res.getContentText().slice(0,300));
  return status === 204 ? null : JSON.parse(res.getContentText());
}
function rawDraft_(id) { return api_('get', 'drafts/' + encodeURIComponent(id) + '?format=raw', null, true); }
function hash_(str) { return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str)); }
function fileHash_(file) { return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, file.getBytes())); }
function attachments_(items) {
  const result = [];
  for (const item of items) {
    const msg = GmailApp.getMessageById(item.id);
    if (!msg) throw new Error('Source email no longer exists');
    const files = msg.getAttachments({includeInlineImages:false});
    const matches = files.filter(a => a.getName() === item.name);
    const file = item.index === undefined ? (matches.length === 1 ? matches[0] : null) : files[item.index];
    if (!file || file.getName() !== item.name || (item.hash && fileHash_(file) !== item.hash)) throw new Error('Source attachment missing, changed or ambiguous');
    result.push(file);
  }
  return result;
}
function newDraft_(threadId, items, files) {
  const thread = GmailApp.getThreadById(threadId);
  if (!thread) throw new Error('Customer conversation no longer exists');
  const messages = thread.getMessages().filter(message => !message.isDraft());
  const parent = messages[messages.length - 1];
  if (!parent) throw new Error('Customer conversation has no messages');
  const bills = [...new Set(items.map(x => x.bill))];
  const boe = items.some(x => x.kind === 'BoE');
  const labels = boe ? [['first','first'],['OOC','Final OOC'],['Gatepass','eGatepass']] : [['LEO','LEO'],['Gatepass','eGatepass']];
  const found = labels.filter(l => items.some(x => x.type === l[0])).map(l => l[1]);
  const types = found.length > 1 ? found.slice(0, -1).join(', ') + ' and ' + found[found.length - 1] : found[0];
  const body = 'Dear Sir,\n\nPlease find attached the ' + types + ' copy(s) for ' + (boe ? 'Bill of Entry no(s): ' : 'shipping bill(s): ') + bills.join(', ') + '.\n\nThanks.';
  const escapeHtml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const attribution = 'On ' + Utilities.formatDate(parent.getDate(), 'Asia/Kolkata', 'dd MMM yyyy, HH:mm') + ', ' + parent.getFrom() + ' wrote:';
  const quotedText = parent.getPlainBody().replace(/\r\n?/g, '\n').split('\n').map(line => '> ' + line).join('\n');
  const htmlBody = '<div>' + escapeHtml(body).replace(/\n/g, '<br>') + '</div><br><div class="gmail_quote"><div>' + escapeHtml(attribution) + '</div><blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">' + parent.getBody() + '</blockquote></div>';
  const safeHtml = htmlBody.replace(/[^\x00-\x7f]/gu, character => '&#' + character.codePointAt(0) + ';');
  const draftId = parent.createDraftReplyAll(body + '\n\n' + attribution + '\n' + quotedText, {htmlBody:safeHtml,attachments:files || attachments_(items)}).getId();
  // The draft exists now: a failure here must not make the caller retry and create another one.
  try { fixReplyRecipients_(draftId, parent); } catch (err) { console.error('Could not correct draft recipients: ' + err.message); }
  return draftId;
}
function addresses_(text) { return (text || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []; }
// Reply-all to a message we sent addresses the draft to ourselves and moves the customer to Cc.
// Rebuild the recipients from the parent: our sent mail keeps its To/Cc, customer mail goes to the sender.
function replyRecipients_(parent, own) {
  const uniq = list => [...new Set(list.map(x => x.toLowerCase()))].filter(x => !own.includes(x));
  const fromSelf = own.includes((addresses_(parent.getFrom())[0] || '').toLowerCase());
  const to = uniq(fromSelf ? addresses_(parent.getTo()) : addresses_(parent.getReplyTo() || parent.getFrom()));
  const cc = uniq(addresses_(parent.getCc()).concat(fromSelf ? [] : addresses_(parent.getTo()))).filter(x => !to.includes(x));
  return {to, cc};
}
function setRecipients_(header, to, cc) {
  const eol = header.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const rest = header.replace(/^(?:To|Cc):[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*(?:\r?\n|$)/gim, '').replace(/(?:\r?\n)+$/, '');
  return 'To: ' + to.join(', ') + eol + (cc.length ? 'Cc: ' + cc.join(', ') + eol : '') + rest;
}
function fixReplyRecipients_(draftId, parent) {
  const own = [Session.getEffectiveUser().getEmail()].concat(GmailApp.getAliases()).map(x => x.toLowerCase());
  const draft = rawDraft_(draftId);
  if (!draft) throw new Error('Draft no longer exists');
  const bytes = Utilities.base64DecodeWebSafe(draft.message.raw);
  let split = -1;
  for (let i = 0; i + 3 < bytes.length && split < 0; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) split = i;
  }
  if (split < 0) throw new Error('Draft has no header block');
  const header = Utilities.newBlob(bytes.slice(0, split)).getDataAsString();
  const current = /^To:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(header);
  if (!current || !addresses_(current[1]).some(x => own.includes(x.toLowerCase()))) return;
  const wanted = replyRecipients_(parent, own);
  if (!wanted.to.length) return;
  const raw = Utilities.newBlob(setRecipients_(header, wanted.to, wanted.cc)).getBytes().concat(bytes.slice(split));
  api_('put', 'drafts/' + encodeURIComponent(draftId), {message:{threadId:draft.message.threadId,raw:Utilities.base64EncodeWebSafe(raw)}});
}
function unsentFiles_(threadId, files) {
  const own = [Session.getEffectiveUser().getEmail()].concat(GmailApp.getAliases()).map(x => x.toLowerCase());
  const thread = GmailApp.getThreadById(threadId);
  if (!thread) throw new Error('Customer conversation no longer exists');
  const names = new Set(files.map(f => f.getName()));
  const sentNames = new Set();
  for (const message of thread.getMessages()) {
    if (message.isDraft()) continue;
    const address = (message.getFrom().match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [])[0];
    if (!address || !own.includes(address.toLowerCase())) continue;
    for (const sent of message.getAttachments({includeInlineImages:false})) {
      if (names.has(sent.getName())) sentNames.add(sent.getName());
    }
  }
  return files.map(file => !sentNames.has(file.getName()));
}
function markRead_(msg) {
  try { msg.markRead(); } catch (err) { console.error('Could not mark ICEGATE message as read: ' + err.message); }
}
function handleMessage_(msg, info, props, testIgnoreSent) {
  const pdfs = msg.getAttachments({includeInlineImages:false}).map((file,index) => ({file,index})).filter(x => /\.pdf$/i.test(x.file.getName()) && x.file.getName().startsWith(info.bill + info.date));
  if (!pdfs.length) throw new Error('No PDF matching bill and date');
  // BoE (import) records are namespaced so they never share state with SB (export); SB keys are unchanged.
  const ns = info.kind === 'BoE' ? 'boe-' : '';
  const mappingKey = 'bill-' + ns + info.bill + '-' + info.date;
  const found = JSON.parse(props.getProperty(mappingKey) || 'null') || findCustomer_(info.bill);
  if (!found) throw new Error('No matching customer conversation');
  const stateKey = STATE_PREFIX + ns + found.id;
  let state = JSON.parse(props.getProperty(stateKey) || 'null');
  let current = state && rawDraft_(state.draft);
  if (!current || hash_(current.message.raw) !== state.hash) state = null;
  const priorItems = state ? state.items : [];
  const priorFiles = state ? attachments_(priorItems) : [];
  const allFiles = priorFiles.concat(pdfs.map(x => x.file));
  const keep = testIgnoreSent ? allFiles.map(() => true) : unsentFiles_(found.id, allFiles);
  const incoming = pdfs.map((x,i) => ({file:x.file,keep:keep[priorFiles.length+i],item:{id:msg.getId(),name:x.file.getName(),index:x.index,hash:fileHash_(x.file),bill:info.bill,type:info.type,kind:info.kind}})).filter(x => x.keep)
    // The same filename is the same document: ICEGATE resends it a minute or two later.
    .filter((x,i,list) => list.findIndex(y => y.item.name === x.item.name) === i);
  if (!incoming.length && !state) {
    found.updatedAt = Date.now();
    props.setProperty(mappingKey, JSON.stringify(found));
    console.log('Already sent in customer conversation: ' + label_(info) + info.bill + ' ' + info.type);
    return;
  }
  if (state) {
    const keptPrior = priorItems.map((item,i) => ({item,file:priorFiles[i]})).filter((_,i) => keep[i]);
    const added = incoming.filter(x => !keptPrior.some(y => x.item.name === y.item.name));
    if (!added.length && keptPrior.length === priorItems.length) { markRead_(msg); return; }
    const items = keptPrior.map(x=>x.item).concat(added.map(x=>x.item));
    const files = keptPrior.map(x=>x.file).concat(added.map(x=>x.file));
    if (!items.length) {
      console.log('All files in the existing draft were sent separately; review the draft for ' + label_(info) + info.bill);
      return;
    }
    const tempId = newDraft_(found.id, items, files);
    try {
      const replacement = rawDraft_(tempId);
      const latest = rawDraft_(state.draft);
      if (!latest || hash_(latest.message.raw) !== state.hash) throw new Error('Draft was edited while preparing update; will retry');
      api_('put', 'drafts/' + encodeURIComponent(state.draft), {message:{threadId:found.id,raw:replacement.message.raw}});
      current = rawDraft_(state.draft);
      if (!current || current.message.threadId !== found.id) throw new Error('Updated draft is not in the expected thread');
      state.items = items; state.hash = hash_(current.message.raw);
    } finally { api_('delete', 'drafts/' + encodeURIComponent(tempId), null, true); }
  } else {
    const items = incoming.map(x=>x.item);
    const draftId = newDraft_(found.id, items, incoming.map(x=>x.file));
    current = rawDraft_(draftId);
    if (!current || current.message.threadId !== found.id) throw new Error('New draft is not in expected thread');
    state = {draft:draftId,items:items,hash:hash_(current.message.raw)};
  }
  state.updatedAt = Date.now();
  found.updatedAt = state.updatedAt;
  props.setProperty(stateKey, JSON.stringify(state));
  props.setProperty(mappingKey, JSON.stringify(found));
  markRead_(msg);
  console.log('Prepared ' + info.type + ' for ' + label_(info) + info.bill + ' in customer conversation');
}
function testPollReadOnly() {
  const started = Date.now();
  const q = 'from:noreply@icegate.gov.in {subject:LEO subject:eGatepass subject:BoE} after:' + Math.floor((Date.now()-7*86400000)/1000) + ' has:attachment';
  const page = api_('get','messages?maxResults=10&q='+encodeURIComponent(q));
  if (!(page.messages || []).length) throw new Error('Search did not find recent historical ICEGATE messages');
  const msg = GmailApp.getMessageById(page.messages[0].id);
  if (!/^\s*(?:[^<]*<)?noreply@icegate\.gov\.in>?\s*$/i.test(msg.getFrom())) throw new Error('Unexpected sender format');
  if (!parseSubject(msg.getSubject())) throw new Error('Unexpected subject format');
  console.log('PASS: poll query finds ICEGATE documents; read-only test took '+(Date.now()-started)+' ms');
}
// Read-only: checks that recent BoE mail is found, parsed, and has a matching PDF. Creates no drafts.
function testBoeReadOnly() {
  const q = 'from:' + ICEGATE_SENDER + ' subject:BoE after:' + Math.floor((Date.now() - 14 * 86400000) / 1000) + ' has:attachment';
  const page = api_('get', 'messages?maxResults=50&q=' + encodeURIComponent(q));
  const ids = (page.messages || []).map(m => m.id);
  if (!ids.length) throw new Error('No recent BoE mail found');
  const kinds = {}, names = {};
  for (const id of ids) {
    const msg = GmailApp.getMessageById(id), info = parseSubject(msg.getSubject());
    if (!info || info.kind !== 'BoE') throw new Error('BoE subject not parsed: ' + msg.getSubject());
    const pdfs = msg.getAttachments({includeInlineImages:false}).filter(f => /\.pdf$/i.test(f.getName()) && f.getName().startsWith(info.bill + info.date));
    if (!pdfs.length) throw new Error('No matching PDF for BoE ' + info.bill);
    kinds[info.type] = (kinds[info.type] || 0) + 1;
    for (const f of pdfs) names[f.getName()] = (names[f.getName()] || 0) + 1;
  }
  const dup = Object.keys(names).filter(n => names[n] > 1);
  console.log('PASS: ' + ids.length + ' BoE messages parsed ' + JSON.stringify(kinds) + '; ' + dup.length + ' filenames arrive more than once (would be attached once)');
}
