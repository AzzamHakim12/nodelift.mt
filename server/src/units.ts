/**
 * Transfer speeds in megabits per second (decimal, as on switches and in iperf3), so they compare directly with link
 * speeds. Sizes stay in bytes (GB, GiB).
 */
export function fmtRate(bytesPerSec: number): string {
  if (!(bytesPerSec > 0)) return '';
  const mbit = (bytesPerSec * 8) / 1e6;
  return mbit >= 1000 ? `${(mbit / 1000).toFixed(1)} Gb/s` : `${mbit.toFixed(0)} Mb/s`;
}
