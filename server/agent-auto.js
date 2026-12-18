import { checkPrivacy } from './agent-tools.js';

// Discretion is granted to built-in actions by the server. Names, descriptions
// and "read only" hints advertised by a connector are never permission.
const actions = new Set(['search','page','draft']);
const protectedLink = /(?:^|[/?#&=._-])(?:delete|unsubscribe|optout|reset|logout|signout|revoke|withdraw|purchase|checkout|payment|transfer|submit|accept|approve|activate|verify|confirm|invite|callback|oauth|authorize|magic[-_]?link)(?=$|[/?#&=._-])/i;
const privateInput = /@|(?:\+?\d[ .()-]*){10,}|\b(?:bearer|password|api[_-]?key|auth[_-]?token|session[_-]?id|access[_-]?token|signature|secret|jwt)\s*(?:[:=]|\s+\S)|[a-z0-9]{32,}={0,2}/i;
const fold = text=>text.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,' ').trim();

export function autoEligible(type,details,{business,sawPrivate=false}={}) {
  if (!actions.has(type)) return false;
  // These values stay in the local reader or on the disconnected cloud page.
  if (type==='draft') return true;
  // An untrusted page or a retrieved record cannot send book data onwards.
  // Search public sources first, before reading any private tools.
  if (sawPrivate) return false;
  let input=type==='page'?details.address:details.query;
  if (typeof input!=='string' || !input.trim()) return false;
  try {
    for (let i=0;i<3 && /%[0-9a-f]{2}/i.test(input);i++) input=decodeURIComponent(input);
    checkPrivacy(input);
  } catch { return false; }
  if (privateInput.test(input) || /%[0-9a-f]{2}/i.test(input)) return false;
  const name=fold(business?.name || '');
  if (name.length>=4 && fold(input).includes(name)) return false;
  if (type==='page') {
    const url=new URL(details.address);
    if (protectedLink.test(input) || url.hash.includes('=') || url.search.length>200) return false;
    if ([...url.searchParams.keys()].some(k=>!/^(?:q|s|query|search|page|lang|year|topic|ref|utm_\w+)$/i.test(k))) return false;
  }
  return true;
}

// A few models may still ask for duplicate permission because an older chat
// includes such questions. Retry the tool request at most once.
export function asksToResearch(text) {
  return typeof text==='string' && /(?:\b(?:may|can|should|shall|could)\s+I\b|would you like me to|do you want me to|(?:puedo|quieres que|deseas que|me permites))[^?!\n]{0,75}\b(?:search|browse|open|look up|check|research|visit|verify|consult|buscar|busque|abrir|abra|consultar|consulte|revisar|revise|verificar|verifique)\b[^?]{0,300}\?/i.test(text);
}
