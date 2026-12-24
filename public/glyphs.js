// Everything drawn on the map, as vector shapes: sharp on any screen and at any zoom.

export const VINE = '#12372A';
export const VINE_DEEP = '#0B281E';
export const TOMATO = '#D42F22';
export const PLATE = '#F7C52D';
export const LEAF = '#2F9A5F';
export const PAPER = '#FFFFFF';

const DISPLAY = 'Khand, "Arial Narrow", sans-serif';
const BODY = 'Mukta, system-ui, sans-serif';

function box(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function paint(ctx, fill, stroke, width) {
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.stroke();
  }
}

export function label(ctx, x, y, value, { size = 13, display = false, color = VINE, halo = PAPER } = {}) {
  ctx.font = `600 ${size}px ${display ? DISPLAY : BODY}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (halo) {
    ctx.strokeStyle = halo;
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.strokeText(value, x, y);
  }
  ctx.fillStyle = color;
  ctx.fillText(value, x, y);
}

/** A name on a small dark tag, for whatever the pointer is on. */
export function tag(ctx, x, y, value) {
  ctx.font = `500 13px ${BODY}`;
  const width = ctx.measureText(value).width + 16;
  box(ctx, x - width / 2, y - 12, width, 24, 4);
  paint(ctx, VINE_DEEP);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = PAPER;
  ctx.fillText(value, x, y + 1);
}

export function dot(ctx, x, y, radius, fill, stroke, width = 1.5) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  paint(ctx, fill, stroke, width);
}

export const route = (ctx, a, b, look) => trail(ctx, [a, b], look);

/** A line through all these points. */
export function trail(ctx, points, { color = VINE, width = 2, dash = [], offset = 0, halo = true } = {}) {
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.setLineDash(dash);
  ctx.lineDashOffset = offset;
  ctx.beginPath();
  for (const p of points) ctx.lineTo(p.x, p.y);
  if (halo) paint(ctx, null, 'rgb(255 255 255 / 0.8)', width + 2.5);
  paint(ctx, null, color, width);
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0;
}

/** A delivery scooter from above. The yellow box appears with the first order and shows how many. */
export function scooter(ctx, x, y, angle, load, scale = 1) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  ctx.save();
  ctx.translate(1, 2.5); // the light comes from the same side for everybody
  ctx.rotate(angle);
  box(ctx, -13, -5, 27, 10, 5);
  paint(ctx, 'rgb(11 40 30 / 0.2)');
  ctx.restore();

  ctx.save();
  ctx.rotate(angle);
  box(ctx, -14, -2, 7, 4, 2);
  paint(ctx, VINE_DEEP, PAPER, 1);
  box(ctx, 8, -2, 7, 4, 2);
  paint(ctx, VINE_DEEP, PAPER, 1);
  box(ctx, -10, -4, 20, 8, 4);
  paint(ctx, VINE, PAPER, 1.4);
  ctx.beginPath(); // handlebar
  ctx.moveTo(7, -6.5);
  ctx.lineTo(7, 6.5);
  ctx.lineCap = 'round';
  paint(ctx, null, VINE_DEEP, 2.2);
  ctx.beginPath(); // shoulders, then helmet
  ctx.ellipse(0, 0, 3.4, 5.6, 0, 0, Math.PI * 2);
  paint(ctx, '#CFE0D6', VINE_DEEP, 1.3);
  dot(ctx, 1, 0, 3.4, PAPER, VINE_DEEP, 1.3);
  if (load) {
    box(ctx, -16, -6.5, 13, 13, 2.5);
    paint(ctx, PLATE, VINE_DEEP, 1.6);
  }
  ctx.restore();

  // The number stays upright, whichever way the scooter points.
  if (load) label(ctx, -9.5 * Math.cos(angle), -9.5 * Math.sin(angle) + 1, String(load), { size: 13, display: true, color: VINE_DEEP, halo: null });
  ctx.restore();
}

/** A kitchen: a cooking pot, or how many orders wait for a rider. */
export function kitchen(ctx, x, y, waiting, name, scale = 1) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.translate(-x, -y);
  box(ctx, x - 13, y - 11.5, 26, 26, 7);
  paint(ctx, 'rgb(11 40 30 / 0.18)');
  box(ctx, x - 13, y - 13, 26, 26, 7);
  paint(ctx, waiting ? TOMATO : VINE, PAPER, 2);
  if (waiting) label(ctx, x, y + 1.5, String(waiting), { size: 19, display: true, color: PAPER, halo: null });
  else {
    ctx.save();
    ctx.translate(x, y);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath(); // pot
    ctx.moveTo(-5.5, -0.5);
    ctx.lineTo(5.5, -0.5);
    ctx.lineTo(5.5, 2);
    ctx.arcTo(5.5, 6.5, 1, 6.5, 4.5);
    ctx.lineTo(-1, 6.5);
    ctx.arcTo(-5.5, 6.5, -5.5, 2, 4.5);
    ctx.closePath();
    paint(ctx, PAPER);
    ctx.beginPath(); // handles, lid, knob
    ctx.moveTo(-8, 1.2);
    ctx.lineTo(-5.5, 1.2);
    ctx.moveTo(5.5, 1.2);
    ctx.lineTo(8, 1.2);
    ctx.moveTo(-6.5, -3.2);
    ctx.lineTo(6.5, -3.2);
    paint(ctx, null, PAPER, 1.7);
    dot(ctx, 0, -6, 1.4, PAPER);
    ctx.restore();
  }
  if (name) label(ctx, x, y + 25, name);
  ctx.restore();
}

/** Where an order goes. */
export function house(ctx, x, y, fill = PLATE, scale = 1) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(0, -7.5);
  ctx.lineTo(7.5, -0.8);
  ctx.lineTo(5.2, -0.8);
  ctx.lineTo(5.2, 6);
  ctx.lineTo(-5.2, 6);
  ctx.lineTo(-5.2, -0.8);
  ctx.lineTo(-7.5, -0.8);
  ctx.closePath();
  paint(ctx, null, PAPER, 4);
  paint(ctx, fill, VINE_DEEP, 1.6);
  box(ctx, -1.5, 1.6, 3, 4.4, 0.6);
  paint(ctx, VINE_DEEP);
  ctx.restore();
}

/** Places around a kitchen where scooters park, facing it. The south side stays free for the name. */
export const PARKING = [{ radius: 34, places: 7 }, { radius: 62, places: 12 }].flatMap(({ radius, places }, ring) => {
  const gap = ((ring ? 74 : 118) * Math.PI) / 180;
  return Array.from({ length: places }, (_, i) => {
    const a = Math.PI / 2 + gap / 2 + ((2 * Math.PI - gap) * i) / (places - 1);
    return { ring, x: Math.cos(a) * radius, y: Math.sin(a) * radius, angle: a + Math.PI };
  });
});
