import type { OrderFacts } from './tools.ts';

function describe(f: OrderFacts): string {
  switch (f.status) {
    case 'PLACED':
      return f.payment_status === 'PAID' ? 'we have your order' : 'we have your order but not yet your payment';
    case 'ACCEPTED':
      return 'the restaurant is preparing your food';
    case 'READY':
      return f.rider_assigned
        ? 'your food is ready and your rider is going to the restaurant for it'
        : 'your food is ready and we are looking for a rider';
    case 'PICKED_UP':
      return 'your rider has picked up the food and is on the way to you';
    case 'DELIVERED':
      return 'your order has been delivered';
    case 'CANCELLED':
      return 'your order was cancelled';
  }
}

const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`;

/** The answer built from database facts alone. The question only decides whether it is on topic. */
export function templateAnswer(question: string, f: OrderFacts): string {
  const onTopic = /where|status|track|\beta\b|when|arriv|late|delay|long|slow|wait|order|food|rider|deliver/i.test(question);
  const parts = [`Your order is ${f.status}: ${describe(f)}.`];
  const { delay } = f;
  if (f.status === 'CANCELLED') {
    parts.push('There is no arrival time to give.');
  } else if (f.status === 'DELIVERED') {
    parts.push(delay.is_late ? `It arrived about ${minutes(delay.minutes_late)} late. ${delay.explanation}` : 'It was not late.');
  } else {
    if (f.eta_minutes !== null) parts.push(`It should reach you in about ${minutes(f.eta_minutes)}.`);
    if (delay.is_late) parts.push(`It is running about ${minutes(delay.minutes_late)} late. ${delay.explanation}`);
    else if (delay.reason === 'ON_TIME') parts.push('It is not running late.');
    else parts.push(`It is not late against the promised time, but note: ${delay.explanation}`);
  }
  if (!onTopic) parts.unshift('I can help with where your order is and why it is late.');
  return parts.join(' ');
}
