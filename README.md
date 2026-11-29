# Portona

Portona trades a short-lived OIDC token from an automated workload for a bundle of secrets, so no
long-lived credential has to be stored where the workload runs. It runs on Cloudflare Workers, with
secrets encrypted in D1.

- [`portona/`](portona/): the engine. Its [README](portona/README.md) covers development, deploying
  your own, and operating it.
- [`site/`](site/): the docs and changelog site.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT)
at your option.
