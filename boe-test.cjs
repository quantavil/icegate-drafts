const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
// BoE draft wording; SB wording is covered by draft-body-test.cjs.
{
  let body;
  const ctx={Utilities:{formatDate:()=> 'x'},GmailApp:{getThreadById:()=>({getMessages:()=>[{isDraft:()=>false,getFrom:()=> 'c@example.com',getDate:()=>new Date(),getPlainBody:()=> 'p',getBody:()=> 'p',createDraftReplyAll:t=>{body=t;return {getId:()=> 'd'};}}]})}};
  vm.createContext(ctx);vm.runInContext(fs.readFileSync(__dirname+'/Code.gs','utf8'),ctx);ctx.fixReplyRecipients_=()=>{};
  const draft=types=>{ctx.newDraft_('t',types.map(type=>({bill:'4764070',type,kind:'BoE'})),[]);return body;};
  assert.match(draft(['OOC','Gatepass']),/attached the Final OOC and eGatepass copy\(s\) for Bill of Entry no\(s\): 4764070\./);
  assert.match(draft(['first']),/attached the first copy\(s\) for Bill of Entry no\(s\): 4764070\./);
  assert.match(draft(['Gatepass','first','OOC']),/attached the first, Final OOC and eGatepass copy\(s\)/);
}
// A resend (same filename, later message) is not attached twice; BoE uses namespaced keys.
{
  const name='469065127102026INHDD6BE30061120261713.pdf', file={getName:()=>name};
  const saved={}, props={getProperty:k=>saved[k]||null,setProperty:(k,v)=>{saved[k]=v}};
  const ctx={console}; vm.createContext(ctx);vm.runInContext(fs.readFileSync(__dirname+'/Code.gs','utf8'),ctx);
  let drafts=0, items, found=0, updates=0, current='r0';
  ctx.findCustomer_=()=>{found++;return {id:'thread'};};
  ctx.unsentFiles_=(_,f)=>f.map(()=>true);
  ctx.fileHash_=()=> 'h'; ctx.hash_=v=>v; ctx.attachments_=its=>its.map(()=>file);
  ctx.rawDraft_=()=>({message:{threadId:'thread',raw:current}});
  ctx.newDraft_=(_,its)=>{items=its;drafts++;return 'draft';};
  ctx.api_=m=>{if(m==='put')updates++;};
  const info={kind:'BoE',bill:'4690651',date:'27102026',type:'Gatepass'};
  const msg=id=>({getId:()=>id,getAttachments:()=>[file,file],markRead:()=>{}});
  ctx.handleMessage_(msg('m1'),info,props);
  assert.equal(drafts,1); assert.equal(items.length,1,'same filename twice in one message');
  assert.ok(saved['bill-boe-4690651-27102026']); assert.ok(saved['icegate-thread-boe-thread']);
  assert.ok(!saved['bill-4690651-27102026'] && !saved['icegate-thread-thread']);
  ctx.handleMessage_(msg('m2'),info,props); // resend 2 minutes later
  assert.equal(found,1,'customer lookup is cached'); assert.equal(drafts,1); assert.equal(updates,0);
  assert.equal(JSON.parse(saved['icegate-thread-boe-thread']).items.length,1);
}
console.log('BoE wording, namespaced state and resend suppression passed');
