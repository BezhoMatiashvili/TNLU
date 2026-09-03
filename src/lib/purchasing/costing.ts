/**
 * Landed-cost arithmetic for purchase orders. Pure and client-safe: the PO form runs
 * the same function for live totals that the server runs before writing, so the
 * numbers the user saw are exactly the numbers that land in the database.
 *
 * All money is integer tetri (1/100 GEL); landed unit cost is integer micro-GEL
 * (1/10000 GEL). Floats never enter a Decimal column — see tetriToGelString.
 */

export type CostingLineInput = {
  /** Caller's handle for the line (product id or a row id in the form). */
  key: string;
  quantity: number;
  unitCostTetri: number;
};

export type CostingInput = {
  lines: CostingLineInput[];
  shippingTetri: number;
  customsTetri: number;
  otherTetri: number;
};

export type CostingLine = CostingLineInput & {
  /** quantity × unitCostTetri */
  lineTotalTetri: number;
  /** This line's share of shipping + customs + other. */
  allocatedTetri: number;
  /** (lineTotal + allocated) / quantity, in 1/10000 GEL. */
  landedUnitCostMicro: number;
};

export type CostingResult = {
  lines: CostingLine[];
  goodsTotalTetri: number;
  extraTotalTetri: number;
  landedTotalTetri: number;
};

function sum(values: number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

/**
 * Split `total` across `weights` proportionally, in whole units, so the parts sum
 * to `total` exactly. Largest-remainder method: floor every share, then hand the
 * leftover units one at a time to the lines with the biggest fractional remainder
 * (ties broken by position, so the result is deterministic).
 *
 * BigInt for the product `total × weight`: 50,000 GEL of freight on a 200,000 GEL
 * order is 5e6 × 2e7 tetri, past 2^53 — a plain multiply would silently lose tetri.
 */
export function allocateProportionally(total: number, weights: number[]): number[] {
  const n = weights.length;
  const weightSum = sum(weights);
  if (n === 0 || total === 0 || weightSum <= 0) {
    return weights.map(() => 0);
  }

  const bigTotal = BigInt(total);
  const bigSum = BigInt(weightSum);
  const floors: number[] = new Array(n);
  const remainders: bigint[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const product = bigTotal * BigInt(weights[i]);
    floors[i] = Number(product / bigSum);
    remainders[i] = product % bigSum;
  }

  let leftover = total - sum(floors);
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    if (remainders[a] === remainders[b]) return a - b;
    return remainders[a] > remainders[b] ? -1 : 1;
  });
  for (const i of order) {
    if (leftover <= 0) break;
    floors[i] += 1;
    leftover -= 1;
  }
  return floors;
}

export function computeCosting(input: CostingInput): CostingResult {
  const lineTotals = input.lines.map((line) => line.quantity * line.unitCostTetri);
  const goodsTotalTetri = sum(lineTotals);
  const extraTotalTetri = input.shippingTetri + input.customsTetri + input.otherTetri;

  // Weight by value; if every line is free (samples) but freight was paid, weight
  // by units instead so the freight still lands on the goods that caused it.
  const weights = goodsTotalTetri > 0 ? lineTotals : input.lines.map((line) => line.quantity);
  const allocated = allocateProportionally(extraTotalTetri, weights);

  const lines: CostingLine[] = input.lines.map((line, i) => {
    const lineTotalTetri = lineTotals[i];
    const allocatedTetri = allocated[i];
    const landedUnitCostMicro =
      line.quantity > 0 ? Math.round(((lineTotalTetri + allocatedTetri) * 100) / line.quantity) : 0;
    return { ...line, lineTotalTetri, allocatedTetri, landedUnitCostMicro };
  });

  return {
    lines,
    goodsTotalTetri,
    extraTotalTetri,
    landedTotalTetri: goodsTotalTetri + extraTotalTetri,
  };
}

// --- money helpers ---------------------------------------------------------

/** "12.5" / 12.5 -> 1250. Rounds to the nearest tetri; NaN -> 0. */
export function gelToTetri(gel: number | string): number {
  const n = typeof gel === "string" ? Number(gel) : gel;
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function scaledToString(value: number, scale: number, digits: number): string {
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(value));
  const whole = Math.floor(abs / scale);
  const frac = abs % scale;
  return `${sign}${whole}.${String(frac).padStart(digits, "0")}`;
}

/** 123456 -> "1234.56"; -5 -> "-0.05". Integer arithmetic only, safe for Decimal columns. */
export function tetriToGelString(tetri: number): string {
  return scaledToString(tetri, 100, 2);
}

/** 1234567 -> "123.4567". */
export function microToGelString(micro: number): string {
  return scaledToString(micro, 10_000, 4);
}

/** For display and client props only — never for persistence. */
export function tetriToNumber(tetri: number): number {
  return tetri / 100;
}

export function microToNumber(micro: number): number {
  return micro / 10_000;
}
