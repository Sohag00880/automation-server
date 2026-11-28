export const SCHEDULE_TIMEZONE = "Asia/Dhaka";
const HOUR = 3600000;
const DAY = 24 * HOUR;
const DHAKA_OFFSET = 6 * HOUR;
// Bangladesh uses UTC+06:00. Slots are anchored to local midnight at :02,
// never measured from when the previous run finishes.
export function nextPeriodTime(after, hours) {
    const localDay = Math.floor((after.getTime() + DHAKA_OFFSET) / DAY) * DAY;
    for (let day = 0; day <= 1; day++) {
        for (let hour = 0; hour < 24; hour += hours) {
            const slot = localDay + day * DAY + hour * HOUR + 120000 - DHAKA_OFFSET;
            if (slot > after.getTime())
                return new Date(slot);
        }
    }
    throw new Error("Could not calculate the next scheduled time");
}
