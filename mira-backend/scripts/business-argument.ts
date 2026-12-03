export function businessArgument(): string {
  const index = process.argv.indexOf('--business');
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value || value.startsWith('--') || value.length > 128) throw new Error('Supply --business <business-id>.');
  return value;
}
