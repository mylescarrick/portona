import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"

export default defineConfig({
  // Where the site is served; change it when the site moves to its own domain.
  site: "https://portona-docs.portona.workers.dev",
  integrations: [
    starlight({
      title: "Portona",
      description:
        "An OIDC secrets broker on Cloudflare Workers: short-lived workload tokens in, secrets out.",
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/mylescarrick/portona" },
      ],
      editLink: { baseUrl: "https://github.com/mylescarrick/portona/edit/main/site/" },
      customCss: [
        "@fontsource-variable/geist",
        "@fontsource-variable/geist-mono",
        "./src/styles/portona.css",
        "./src/styles/diagram.css",
      ],
      sidebar: [
        {
          label: "Start here",
          items: ["index", "deploying", "using-a-bundle"],
        },
        {
          label: "Operating",
          items: [
            "admin-pages",
            "backups-and-recovery",
            "rotating-the-master-key",
            "wrapping-key-escrow",
          ],
        },
        {
          label: "Reference",
          items: ["architecture-and-security", "policies"],
        },
        { label: "Changelog", link: "/changelog/" },
      ],
    }),
  ],
})
