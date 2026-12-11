import express from "express";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import contactRoutes from "./routes/contact.js";
import authRoutes from "./routes/auth.js";
import leadsRoutes from "./routes/leads.js";
import analyticsRoutes from "./routes/analytics.js";
import searchConsoleRoutes from "./routes/searchConsole.js";
import blogRoutes from "./routes/blog.js";
import financeRoutes, { financeSync } from "./routes/finance.js";
import Stripe from "stripe";
import { createCompletePressRouter } from "./routes/completePress.js";
import { startCompletePressReconciler } from "./utils/completePress.js";
import authMiddleware from "./middleware/auth.js";
import { trustProxySetting } from "./config/trustProxy.js";
import { createHealthHandler } from "./routes/health.js";
import pool from "./config/db.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5100;

// Behind Caddy on the Dell, TRUST_PROXY (gateway IP or 1) makes req.ip the real visitor for
// the contact/login rate limits. Unset on Vercel = unchanged. See config/trustProxy.js
const trustProxy = trustProxySetting();
if (trustProxy !== null) app.set('trust proxy', trustProxy);

// ── CORS ─────────────────────────────────────────────────────────────────────
// Only our own frontends are allowed to call this API from a browser.
const ALLOWED_ORIGINS = [
  'https://pluggpress.com',
  'https://www.pluggpress.com',
  'https://pluggpress.vercel.app',
  // Allow localhost in dev
  'http://localhost:5173',
  'http://localhost:5174', // PluggPress `npm run dev` (the submit pages)
  'http://localhost:3000',
  'http://localhost:4173',
];

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    // DELETE: the admin panel removes leads with DELETE /api/leads/:id (was blocked by the browser)
    // PUT: the blog editor saves posts with PUT /api/blog/admin/posts/:id
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.setHeader('Cache-Control', 'no-store');
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  next();
});

// Contact form: 5 submissions per hour per IP
const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many submissions, please try again later.' },
});

// Admin login: 10 attempts per 15 minutes per IP, to slow down brute-forcing.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many login attempts, please try again later.' },
});

// Read-only health check (container healthcheck / cutover probes), own per-IP limit.
const healthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests.' },
});
app.get('/api/health', healthLimiter, createHealthHandler({ db: pool }));

// 256kb = the edge's client_max_body_size; long blog posts need more than the 100kb default.
app.use(express.json({ limit: "256kb" }));

app.get("/", (req, res) => {
  res.send("ServerPress is running 🚀");
});

app.use("/api/contact", contactLimiter, contactRoutes);
app.use("/api/auth/login", loginLimiter);
// /me and /registration-status need the admin to already be verified;
// /register and /login must stay public (there's no token to check yet).
app.use("/api/auth", (req, res, next) => {
  if (req.path === '/me') {
    return authMiddleware(req, res, next);
  }
  next();
}, authRoutes);
app.use("/api/leads", leadsRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/search-console", searchConsoleRoutes);
app.use("/api/blog", blogRoutes);
app.use("/api/finance", financeRoutes);
// Complete Press Bundle (routes/completePress.js). STRIPE_SECRET_KEY = the shared
// Stripe account's key (read-only use here: retrieve/list sessions + fees).
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
app.use("/api/complete-press", createCompletePressRouter({ db: pool, stripe }));

app.listen(PORT, () => {
  console.log(`✅ ServerPress listening on port ${PORT}`);
  // Copies linked finance hubs (Cry808) into the PluggPress hub; no-op unless configured.
  financeSync.start();
  // Verifies Complete Press payments of customers who closed the tab; no-op without Stripe.
  startCompletePressReconciler({ db: pool, stripe });
});
