type Cell = string | number | null | undefined

export const table = (headings: string[], rows: Cell[][]) =>
  [headings, headings.map(() => "---"), ...rows]
    .map((row) => `| ${row.map((cell) => String(cell ?? "").replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ")).join(" | ")} |`)
    .join("\n")

/** Document numbers, all of them: the record is the only place that lists them. */
export const numbers = (list: string[]) => list.join(", ") || "none"

export const amount = (value: { toFixed: (decimals: number) => string }) => value.toFixed(2).replace(/\B(?=(\d{3})+\.)/g, ",")

// Made once: making one takes longer than formatting a thousand days.
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" })

/** The day in Sri Lanka, where the old ERP was used. */
export const day = (date: Date | null | undefined) => (date ? DAY.format(date) : "never")
