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
if (typeof module !== 'undefined') module.exports = {parseSubject, chooseThread, activeHour};
