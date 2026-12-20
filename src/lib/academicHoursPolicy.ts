/**
 * Academic Hours Policy
 * Restricts non-essential real-time Firestore listeners to academic hours (6:00 AM to 4:00 PM local time).
 */

export function isWithinAcademicHours(now: Date = new Date()): boolean {
  const hour = now.getHours();
  const minute = now.getMinutes();
  const totalMinutes = hour * 60 + minute;
  // 6:00 AM = 360 minutes, 4:00 PM = 960 minutes (local device time)
  return totalMinutes >= 360 && totalMinutes <= 960;
}
