/** The store runs on Lagos time, wherever the server is. */
export const TIME_ZONE = "Africa/Lagos";
/** Today in Lagos, as YYYY-MM-DD. */
export const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date());
export const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);
export const daysFromNow = (days: number) => minutesFromNow(days * 1440);
