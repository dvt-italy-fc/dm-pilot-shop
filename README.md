# dm-pilot-shop

The application of the Deploy Management pilot: a small web API that keeps items in PostgreSQL.

- `app.mjs`: the application (`server`, `worker`, `migrate`), with a smoke credential on `/api`.
- `start.mjs`: entry point; the environment setting `PILOT_READY=no` makes every request answer
  503, to try a failed update and its rollback.
- `deploy.yaml`: what DM deploys (web process, PostgreSQL, migration, smoke test, settings).
- `.github/workflows/release.yml`: builds, checks, signs and reports a release to DM (manual).
