/** 精确十进制分数与取整工具（避免二进制浮点舍入误差）。 */

export interface DecimalFraction {
  numerator: bigint;
  denominator: bigint;
}

/**
 * 把 JS 数字的最短十进制表示（含指数形式）拆成精确分数。
 * 解析失败返回 null，由调用方决定错误类型与文案。
 */
export function decimalFraction(value: number): DecimalFraction | null {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) return null;
  const whole = match[1] ?? '0';
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  const numerator = BigInt(`${whole}${fraction}`);
  const scale = fraction.length - exponent;
  if (scale <= 0) return { numerator: numerator * 10n ** BigInt(-scale), denominator: 1n };
  return { numerator, denominator: 10n ** BigInt(scale) };
}

/** 对精确分数按 Math.round 语义取整：四舍五入，恰好一半时向正无穷方向取整。 */
export function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const scaled = numerator * 2n + denominator;
  const divisor = denominator * 2n;
  let quotient = scaled / divisor;
  if (scaled < 0n && scaled % divisor !== 0n) quotient -= 1n;
  return quotient;
}
