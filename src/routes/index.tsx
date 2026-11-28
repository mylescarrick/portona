import { createFileRoute } from "@tanstack/react-router"

export const Route = createFileRoute("/")({ component: Home })

function Home() {
  return (
    <main>
      <h1>Portona</h1>
      <p>Trade a short-lived workload identity token for a bundle of secrets.</p>
    </main>
  )
}
