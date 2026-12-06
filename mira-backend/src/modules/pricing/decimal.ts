function gcd(left: bigint, right: bigint): bigint {
  while (right !== 0n) [left, right] = [right, left % right];
  return left < 0n ? -left : left;
}

// Keep the exact value through rate multiplication, stacked adjustments and tax extraction.
export class Exact {
  private constructor(private readonly numerator: bigint, private readonly denominator: bigint) {}

  static of(text: string) {
    const [whole, fraction = ''] = text.split('.');
    return Exact.ratio(BigInt(whole! + fraction), 10n ** BigInt(fraction.length));
  }

  private static ratio(numerator: bigint, denominator: bigint) {
    const divisor = gcd(numerator, denominator);
    return new Exact(numerator / divisor, denominator / divisor);
  }

  plus(other: Exact) {
    return Exact.ratio(this.numerator * other.denominator + other.numerator * this.denominator,
      this.denominator * other.denominator);
  }

  minus(other: Exact) {
    return this.plus(new Exact(-other.numerator, other.denominator));
  }

  times(other: Exact) {
    return Exact.ratio(this.numerator * other.numerator, this.denominator * other.denominator);
  }

  dividedBy(other: Exact) {
    return Exact.ratio(this.numerator * other.denominator, this.denominator * other.numerator);
  }

  compare(other: Exact) {
    const difference = this.numerator * other.denominator - other.numerator * this.denominator;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  minorUnits(scale: number) {
    const absolute = this.numerator < 0n ? -this.numerator : this.numerator;
    const shifted = absolute * 10n ** BigInt(scale);
    const rounded = shifted / this.denominator + (2n * (shifted % this.denominator) >= this.denominator ? 1n : 0n);
    return this.numerator < 0n ? -rounded : rounded;
  }

  auditValue() {
    return { numerator: this.numerator.toString(), denominator: this.denominator.toString() };
  }
}

export function formatMinorUnits(value: bigint, scale: number) {
  const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0');
  const sign = value < 0n ? '-' : '';
  return sign + (scale === 0 ? digits : digits.slice(0, -scale) + '.' + digits.slice(-scale));
}

export function currencyScale(currency: string) {
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits!;
}
