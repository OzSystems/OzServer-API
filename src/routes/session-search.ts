import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db.js";
import { DIVISIONS, facilityType } from "../sessions.js";
import { consoleAuth } from "./divisions.js";
import { ONLINE_SECONDS } from "./sessions.js";

// Every controller connection OzServer has recorded (sessions.ts), searched, for the console's
// Sessions tab: who was on a position, and when. It names people, so it needs the console's token.
// The live network only, as that is all the recorder follows.

const text = z.string().trim().min(1).max(64).optional();

const querySchema = z.object({
  // Connections on at any point between the two, not only those that began there.
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  position: text,
  who: text,
  region: z.enum(Object.keys(DIVISIONS) as [string, ...string[]]).optional(),
  type: z.enum(["DEL/GND/TWR", "APP/DEP", "ENR", "FMP"]).optional(),
  plugin: z.enum(["yes", "no"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0)
}).refine(query => !query.from || !query.to || query.from <= query.to);

// The callsign endings of each kind of position, as facilityType reads them.
const SUFFIXES: Record<string, string[]> = {
  "DEL/GND/TWR": ["DEL", "GND", "TWR", "RMP"], "APP/DEP": ["APP", "DEP"], ENR: ["CTR", "FSS"], FMP: ["FMP"]
};

// Any text holding this one, with LIKE's own characters meaning themselves: a callsign is full of _.
const containing = (value: string | undefined) => value === undefined ? null : `%${value.replace(/[\\%_]/g, "\\$&")}%`;

export async function adminSessionSearchRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async admin => {
    admin.addHook("preHandler", consoleAuth);

    admin.get("/admin/sessions", async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({ message: "from and to must be times, from no later than to; limit must be 1-200." });
      }
      const query = parsed.data;

      // A position is part of the callsign (GUN, ML-GUN_CTR, _APP) or a sector held during the
      // connection, by its name: GUN also finds whoever was extending over GUN.
      const where = `($1::timestamptz IS NULL OR s.last_seen_at >= $1)
        AND ($2::timestamptz IS NULL OR s.logon_at <= $2)
        AND ($3::text IS NULL OR s.callsign ILIKE $3 OR s.sectors ? $4)
        AND ($5::text IS NULL OR s.cid::text = $6 OR n.name ILIKE $5)
        AND ($7::text IS NULL OR s.division = $7)
        AND ($8::text[] IS NULL OR substring(s.callsign FROM '[^_]*$') = ANY($8))
        AND ($9::bool IS NULL OR s.plugin = $9)`;
      const values = [
        query.from ?? null, query.to ?? null,
        containing(query.position), query.position?.toUpperCase() ?? null,
        containing(query.who), query.who ?? null,
        query.region ? DIVISIONS[query.region] : null,
        query.type ? SUFFIXES[query.type] : null,
        query.plugin ? query.plugin === "yes" : null
      ];
      const from = "FROM controller_sessions s LEFT JOIN controller_names n ON n.cid=s.cid";
      const [totals, rows] = await Promise.all([
        pool.query<{ sessions: number; controllers: number; since: Date | null }>(
          `SELECT count(*)::int AS sessions, count(DISTINCT s.cid)::int AS controllers,
                  (SELECT min(logon_at) FROM controller_sessions) AS since
             ${from} WHERE ${where}`, values),
        pool.query(
          `SELECT s.id, s.cid, n.name, s.callsign, s.division, s.rating, s.logon_at, s.last_seen_at, s.plugin, s.sectors,
                  s.tags_controlled, s.peak_tags, s.handoffs_out, s.handoffs_in,
                  s.last_seen_at >= now() - make_interval(secs => $10) AS online
             ${from} WHERE ${where}
            ORDER BY s.logon_at DESC, s.id DESC LIMIT $11 OFFSET $12`,
          [...values, ONLINE_SECONDS, query.limit, query.offset])
      ]);

      return {
        total: totals.rows[0]!.sessions,
        controllers: totals.rows[0]!.controllers,
        // When recording began: there is nothing to find before it.
        since: totals.rows[0]!.since,
        sessions: rows.rows.map(row => ({
          ...row,
          id: Number(row.id),
          facility_type: facilityType(row.callsign),
          minutes: Math.max(0, Math.round((row.last_seen_at.getTime() - row.logon_at.getTime()) / 60_000))
        }))
      };
    });
  });
}
