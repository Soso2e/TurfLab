/** Research-only job journal. One server process owns the directory. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseStudioPlan, expandStudioPlan, type StudioPlan } from "../packages/shared/src/boatrace-research-studio";

export type JobState = "queued" | "running" | "completed" | "failed" | "cancelled";
export interface Job {
  id: string; actor: string; requestId: string; hypothesis: string; plan: StudioPlan;
  state: JobState; createdAt: string; updatedAt: string; reason?: string;
}
export const JOB_LIMIT = 200;
const now = () => new Date().toISOString();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid request");
  return input as Record<string, unknown>;
}
export function parseSubmission(input: unknown) {
  const r = object(input);
  if (Object.keys(r).some((k) => !["requestId", "hypothesis", "plan"].includes(k)) ||
      typeof r.requestId !== "string" || !/^[A-Za-z0-9_.-]{1,80}$/.test(r.requestId) ||
      typeof r.hypothesis !== "string" || !r.hypothesis.trim() || r.hypothesis.length > 2000)
    throw new Error("Invalid submission");
  const plan = parseStudioPlan(r.plan);
  if (Date.parse(plan.to) - Date.parse(plan.from) > 366 * 86_400_000) throw new Error("Period exceeds 367 days");
  return { requestId: r.requestId, hypothesis: r.hypothesis.trim(), plan };
}
export class JobJournal {
  private readonly jobs = new Map<string, Job>();
  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true });
    for (const filename of readdirSync(root).filter((f) => /^[a-f0-9]{64}\.json$/.test(f))) {
      const job = JSON.parse(readFileSync(join(root, filename), "utf8")) as Job;
      if (filename !== job.id + ".json" || !["queued", "running", "completed", "failed", "cancelled"].includes(job.state))
        throw new Error("Invalid journal record");
      this.jobs.set(job.id, job);
      if (job.state === "running") this.change(job.id, "failed", "Interrupted; submit a new request after operator inspection");
    }
  }
  private persist(job: Job) {
    const tmp = join(this.root, randomUUID() + ".tmp");
    writeFileSync(tmp, JSON.stringify(job, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, join(this.root, job.id + ".json"));
    this.jobs.set(job.id, job);
    return job;
  }
  submit(actor: string, input: unknown) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(actor)) throw new Error("Invalid actor");
    const parsed = parseSubmission(input);
    const id = hash(JSON.stringify([actor, parsed.requestId]));
    const previous = this.jobs.get(id);
    if (previous) {
      if (JSON.stringify([previous.hypothesis, previous.plan]) !== JSON.stringify([parsed.hypothesis, parsed.plan]))
        throw new Error("Idempotency key already used with different input");
      return previous;
    }
    if (this.jobs.size >= JOB_LIMIT) throw new Error("Journal capacity reached; operator archive required");
    const active = [...this.jobs.values()].filter((j) => j.state === "queued" || j.state === "running");
    if (active.length >= 16 || active.filter((j) => j.actor === actor).length >= 4)
      throw new Error("Queue limit reached");
    const cases = expandStudioPlan(parsed.plan).length;
    if (active.reduce((sum, j) => sum + expandStudioPlan(j.plan).length, cases) > 1024)
      throw new Error("Active case budget exceeded");
    return this.persist({ id, actor, ...parsed, state: "queued", createdAt: now(), updatedAt: now() });
  }
  list(actor: string, audit = false) {
    return [...this.jobs.values()].filter((j) => audit || j.actor === actor)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  get(id: string, actor: string, audit = false) {
    const job = this.jobs.get(id);
    return job && (audit || job.actor === actor) ? job : undefined;
  }
  next() { return [...this.jobs.values()].filter((j) => j.state === "queued").sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0]; }
  change(id: string, state: JobState, reason?: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("Unknown job");
    const allowed: Record<JobState, JobState[]> = {
      queued: ["running", "cancelled"], running: ["completed", "failed"], completed: [], failed: [], cancelled: [],
    };
    if (!allowed[job.state].includes(state)) throw new Error("Invalid job transition");
    return this.persist({ ...job, state, updatedAt: now(), ...(reason ? { reason } : {}) });
  }
  cancel(id: string, actor: string) {
    if (!this.get(id, actor)) throw new Error("Unknown job");
    return this.change(id, "cancelled");
  }
}
