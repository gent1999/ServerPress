// GET /api/health -- read-only status for the Dell's container healthcheck and cutover checks.
// Runs a single `SELECT 1` (with a timeout); never writes, never returns configuration values,
// hostnames, versions or error text.
export function createHealthHandler({ db, timeoutMs = 3000, now = () => Date.now(), emailMode = () => (process.env.EMAIL_DRY_RUN === "1" ? "dry-run" : "live") }) {
  const startedAt = now();
  return async function health(req, res) {
    res.setHeader("Cache-Control", "no-store");
    let database = "ok";
    if (!db) database = "not_configured";
    else {
      let timer;
      try {
        await Promise.race([
          db.query("SELECT 1"),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); }),
        ]);
      } catch {
        database = "unavailable";
      } finally {
        clearTimeout(timer);
      }
    }
    res.status(database === "ok" ? 200 : 503).json({
      status: database === "ok" ? "ok" : "degraded",
      database,
      email: emailMode(),
      uptimeSeconds: Math.floor((now() - startedAt) / 1000),
    });
  };
}
