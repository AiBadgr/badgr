/** Exact-enough maths without eval: a small expression parser and a unit table. Works offline, never touches files or the network. */

export class CalcError extends Error {}

const FUNCS = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc, sign: Math.sign,
  ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2, exp: Math.exp,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
  min: Math.min, max: Math.max, pow: Math.pow, mod: (a, b) => a % b, hypot: Math.hypot,
  deg: (r) => (r * 180) / Math.PI, rad: (d) => (d * Math.PI) / 180,
  fact: (n) => { if (!Number.isInteger(n) || n < 0 || n > 170) throw new CalcError('fact needs a whole number from 0 to 170.'); let r = 1; for (let i = 2; i <= n; i += 1) r *= i; return r; },
};
const CONSTS = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI };
const MAX_LEN = 500;
const MAX_DEPTH = 40;

function tokenize(src) {
  const out = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i += 1; continue; }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(src.slice(i));
    if (id) { out.push({ t: 'id', v: id[0].toLowerCase() }); i += id[0].length; continue; }
    if (src.startsWith('**', i)) { out.push({ t: 'op', v: '^' }); i += 2; continue; }
    if ('+-*/%^(),×÷'.includes(c)) { out.push({ t: 'op', v: c === '×' ? '*' : c === '÷' ? '/' : c }); i += 1; continue; }
    throw new CalcError(`Unexpected character "${c}".`);
  }
  return out;
}

export function evaluate(src) {
  if (typeof src !== 'string' || !src.trim()) throw new CalcError('Give an expression, for example "(12.5 * 4) / 3".');
  if (src.length > MAX_LEN) throw new CalcError('The expression is too long.');
  // Money and wording a small model copies from a question: "$65 * 8", "AU$1,200", "3 x 65", a Unicode minus. Only the symbol is removed; the digits are untouched.
  src = src.replace(/(?:\b(?:AU|US|NZ|CA|A|C))?[$\u20ac\u00a3\u00a5]\s*/g, '').replace(/[\u2212\u2013]/g, '-').replace(/(\d)\s*[xX]\s*(?=[\d(.])/g, '$1*');
  const toks = tokenize(/[a-z_]\s*\(/i.test(src) ? src : src.replace(/,(?=\d{3}(\D|$))/g, ''));   // 1,000 -> 1000, unless a function call could be using the comma
  let p = 0; let depth = 0;
  const peek = () => toks[p];
  const eat = (v) => { if (peek()?.t === 'op' && peek().v === v) { p += 1; return true; } return false; };
  const expect = (v) => { if (!eat(v)) throw new CalcError(`Expected "${v}".`); };
  function expr() {
    let l = term();
    for (;;) { if (eat('+')) l += term(); else if (eat('-')) l -= term(); else return l; }
  }
  function term() {
    let l = unary();
    for (;;) {
      if (eat('*')) l *= unary();
      else if (eat('/')) { const r = unary(); if (r === 0) throw new CalcError('Division by zero.'); l /= r; }
      else if (eat('%')) { const r = unary(); if (r === 0) throw new CalcError('Division by zero.'); l %= r; }
      else return l;
    }
  }
  function unary() { if (eat('-')) return -unary(); if (eat('+')) return unary(); return power(); }
  function power() { const b = atom(); if (eat('^')) return b ** unary(); return b; }
  function atom() {
    if (++depth > MAX_DEPTH) throw new CalcError('The expression is nested too deeply.');
    const t = toks[p++];
    let v;
    if (!t) throw new CalcError('The expression ends too early.');
    if (t.t === 'num') v = t.v;
    else if (t.t === 'op' && t.v === '(') { v = expr(); expect(')'); }
    else if (t.t === 'id') {
      if (peek()?.t === 'op' && peek().v === '(') {
        const fn = FUNCS[t.v]; if (!fn) throw new CalcError(`Unknown function ${t.v}.`);
        p += 1; const args = [];
        if (!eat(')')) { do args.push(expr()); while (eat(',')); expect(')'); }
        v = fn(...args);
      } else if (t.v in CONSTS) v = CONSTS[t.v];
      else throw new CalcError(`Unknown name ${t.v}.`);
    } else throw new CalcError(`Unexpected "${t.v}".`);
    depth -= 1;
    if (peek()?.t === 'op' && peek().v === '%' && !(toks[p + 1] && (toks[p + 1].t === 'num' || toks[p + 1].t === 'id' || (toks[p + 1].t === 'op' && toks[p + 1].v === '(')))) { p += 1; v /= 100; }   // "20%" is 0.2; "7 % 3" is a remainder
    return v;
  }
  const v = expr();
  if (p < toks.length) throw new CalcError(`Unexpected "${toks[p].v}".`);
  if (!Number.isFinite(v)) throw new CalcError('The result is not a finite number.');
  return v;
}

export function format(n) {
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return String(n);
  return String(Number(n.toPrecision(12)));
}

// factor = how many base units in one of this unit
const U = (base, table) => Object.fromEntries(Object.entries(table).flatMap(([names, f]) => names.split('|').map((n) => [n, { base, f }])));
const UNITS = {
  ...U('length', { 'm|meter|meters|metre|metres': 1, 'km|kilometer|kilometers|kilometre|kilometres': 1000, 'cm|centimeter|centimeters': 0.01, 'mm|millimeter|millimeters': 0.001, 'um|micrometer|micron': 1e-6, 'nm|nanometer|nanometers': 1e-9,
    'mi|mile|miles': 1609.344, 'yd|yard|yards': 0.9144, 'ft|foot|feet': 0.3048, 'in|inch|inches': 0.0254, 'nmi|nauticalmile|nauticalmiles': 1852 }),
  ...U('mass', { 'kg|kilogram|kilograms|kilo|kilos': 1, 'g|gram|grams': 0.001, 'mg|milligram|milligrams': 1e-6, 't|tonne|tonnes|metricton': 1000, 'lb|lbs|pound|pounds': 0.45359237, 'oz|ounce|ounces': 0.028349523125, 'st|stone': 6.35029318 }),
  ...U('volume', { 'l|liter|liters|litre|litres': 1, 'ml|milliliter|milliliters|millilitre': 0.001, 'm3|cubicmeter': 1000, 'gal|gallon|gallons|usgal': 3.785411784, 'qt|quart|quarts': 0.946352946, 'pt|pint|pints': 0.473176473, 'cup|cups': 0.2365882365, 'floz|fluidounce|fluidounces': 0.0295735295625, 'tbsp|tablespoon|tablespoons': 0.0147867647813, 'tsp|teaspoon|teaspoons': 0.00492892159375, 'impgal': 4.54609 }),
  ...U('time', { 's|sec|secs|second|seconds': 1, 'ms|millisecond|milliseconds': 0.001, 'min|mins|minute|minutes': 60, 'h|hr|hrs|hour|hours': 3600, 'd|day|days': 86400, 'wk|week|weeks': 604800, 'yr|year|years': 31557600 }),
  ...U('data', { 'b|byte|bytes': 1, 'kb|kilobyte|kilobytes': 1e3, 'mb|megabyte|megabytes': 1e6, 'gb|gigabyte|gigabytes': 1e9, 'tb|terabyte|terabytes': 1e12, 'kib|kibibyte': 1024, 'mib|mebibyte': 1048576, 'gib|gibibyte': 1073741824, 'tib|tebibyte': 1099511627776, 'bit|bits': 0.125 }),
  ...U('speed', { 'm/s|mps': 1, 'km/h|kph|kmh': 1 / 3.6, 'mph|mi/h': 0.44704, 'kn|knot|knots': 0.514444444, 'ft/s|fps': 0.3048 }),
  ...U('area', { 'm2|sqm|squaremeter|squaremeters': 1, 'km2|sqkm': 1e6, 'cm2|sqcm': 1e-4, 'ha|hectare|hectares': 1e4, 'acre|acres': 4046.8564224, 'ft2|sqft|squarefoot|squarefeet': 0.09290304, 'in2|sqin': 0.00064516, 'mi2|sqmi': 2589988.110336 }),
  ...U('energy', { 'j|joule|joules': 1, 'kj|kilojoule|kilojoules': 1000, 'cal|calorie|calories': 4.184, 'kcal|kilocalorie|kilocalories': 4184, 'wh|watthour': 3600, 'kwh|kilowatthour': 3.6e6, 'btu': 1055.05585262 }),
  ...U('pressure', { 'pa|pascal|pascals': 1, 'kpa|kilopascal': 1000, 'bar|bars': 1e5, 'mbar|millibar': 100, 'atm|atmosphere|atmospheres': 101325, 'psi': 6894.757293168, 'mmhg|torr': 133.322387415 }),
  ...U('power', { 'w|watt|watts': 1, 'kw|kilowatt|kilowatts': 1000, 'mw|megawatt': 1e6, 'hp|horsepower': 745.69987158 }),
};
const TEMPS = { c: 'c', celsius: 'c', degc: 'c', '°c': 'c', f: 'f', fahrenheit: 'f', degf: 'f', '°f': 'f', k: 'k', kelvin: 'k' };
const key = (s) => String(s).trim().toLowerCase().replace(/\s+/g, '').replace(/\u00b2/g, '2').replace(/\u00b3/g, '3').replace(/^degrees?/, '');

export function convert(value, from, to) {
  if (!Number.isFinite(value)) throw new CalcError('Give the number to convert.');
  const a = key(from); const b = key(to);
  if (a in TEMPS && b in TEMPS) {
    const c = TEMPS[a] === 'c' ? value : TEMPS[a] === 'f' ? ((value - 32) * 5) / 9 : value - 273.15;
    return TEMPS[b] === 'c' ? c : TEMPS[b] === 'f' ? (c * 9) / 5 + 32 : c + 273.15;
  }
  const x = UNITS[a]; const y = UNITS[b];
  if (!x) throw new CalcError(`I do not know the unit "${String(from).slice(0, 30)}".`);
  if (!y) throw new CalcError(`I do not know the unit "${String(to).slice(0, 30)}".`);
  if (x.base !== y.base) throw new CalcError(`${from} is a unit of ${x.base} and ${to} is a unit of ${y.base}, so they cannot be converted.`);
  return (value * x.f) / y.f;
}
