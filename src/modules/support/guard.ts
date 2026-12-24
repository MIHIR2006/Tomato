import { ORDER_STATUSES, type OrderStatus } from '../../db/schema.ts';

type Claim = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'IN_TRANSIT' | 'DELIVERED' | 'CANCELLED';

const CLAIMS: Record<Claim, RegExp> = {
  PLACED: /\bplaced\b|\b(awaiting|pending|waiting for)( your)? payment\b/g,
  ACCEPTED: /\b(accepted|confirmed|preparing|cooking)\b|\bbeing (prepared|cooked|made)\b/g,
  READY: /\bready\b|\b(finished (cooking|preparing)|(been|is|was) (cooked|prepared))\b/g,
  PICKED_UP: /\bpicked[\s_-]*(it |your (order|food) )?up\b|\bcollected\b|\bleft the restaurant\b/g,
  IN_TRANSIT:
    /\bon (its|the|his|her|their) way\b(?! to (the restaurant|pick|collect))|\bout for delivery\b|\ben[\s-]route\b(?! to the restaurant)|\bin transit\b|\b(heading|coming|headed|travelling|traveling) (to(wards)? you|your way|over)\b|\bbringing\b|\bon the move\b|\bbeing delivered\b/g,
  DELIVERED:
    /(?<!being )\bdelivered\b|\barrived\b|\breached you\b|\bdropped (it )?off\b|\bhanded (over|to you)\b|\bat your (door|doorstep)\b|\bwith you now\b|\breceived (your|the) (order|food)\b|\benjoy your (meal|food)\b|\bcomplet(e|ed)\b/g,
  CANCELLED: /\bcancel(l?ed|lation)\b|\brefund(ed)?\b/g,
};

// What may be said truthfully in each status: the status itself and the history behind it.
const TRUE_IN: Record<OrderStatus, Claim[]> = {
  PLACED: ['PLACED'],
  ACCEPTED: ['PLACED', 'ACCEPTED'],
  READY: ['PLACED', 'ACCEPTED', 'READY'],
  PICKED_UP: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'IN_TRANSIT'],
  DELIVERED: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'],
  CANCELLED: ['PLACED', 'CANCELLED'],
};

// A negation or a future within the few words before the phrase, in the same clause.
const NOT_A_CLAIM = /(\b(not|never|yet|will(?! have)|should(?! have)|once|until|before|to be|going to|expected to|no rider has)\b|n['’]t\b|['’]ll\b)/;

function claimed(text: string, pattern: RegExp): boolean {
  for (const match of text.matchAll(pattern)) {
    const clause = text.slice(0, match.index).split(/[.!?;:,\n—]|\bbut\b|\band\b/).pop() ?? '';
    const lead = clause.trim().split(/\s+/).slice(-4).join(' ');
    if (!NOT_A_CLAIM.test(lead)) return true;
  }
  return false;
}

/** True only when the answer states the real status and claims nothing else. In doubt: false. */
export function guardAnswer(answer: string, status: OrderStatus, isLate = false): boolean {
  if (!new RegExp(`\\b${status}\\b`).test(answer)) return false;
  if (ORDER_STATUSES.some((s) => s !== status && new RegExp(`\\b${s}\\b`).test(answer))) return false;
  const text = answer.toLowerCase();
  if (isLate && /\b(on time|on schedule|not (running )?(late|delayed)|no delays?)\b/.test(text)) return false;
  return (Object.keys(CLAIMS) as Claim[]).every((c) => TRUE_IN[status].includes(c) || !claimed(text, CLAIMS[c]));
}
