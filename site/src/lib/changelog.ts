import { getCollection } from "astro:content"

const parts = (version: string) => version.slice(1).split(".").map(Number)

// Newest release first.
export async function releases() {
  const entries = await getCollection("changelog")
  return entries.sort((a, b) => {
    const [x, y] = [parts(a.data.version), parts(b.data.version)]
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]
  })
}

export const formatDate = (date: Date) =>
  date.toLocaleDateString("en-AU", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Australia/Sydney",
  })
